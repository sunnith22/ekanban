import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Local, Inputs } from "./local";
import { Store, CarryForwardMode } from "./store";
import { KanbanReader } from "./ekanban";
import { sequenceFile, fileStart, readSequence, plantNames, Snapshot } from "./model";
import { dayOf, bounds, parseScans, dailyTotals, Scan } from "./daily";
import { planBook, productionBook, openingBook, auditBook } from "./excel";

export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
export function nextTick(now: Date) {
  const offset = 330 * 60000,
    hour = 3600000;
  return new Date((Math.floor((+now + offset) / hour) + 1) * hour - offset);
}
export const paths = {
  original: (tag: string, stamp: string) => "Originals/" + tag + "/" + stamp + "_Plan.xlsx",
  working: (tag: string, day: string, stamp: string) =>
    "Preparation/" + tag + "/" + day + "/" + tag + "_" + stamp + "_Preparation.xlsx",
  daily: (tag: string, day: string) => "Daily/" + tag + "/" + day + "_Preparation.xlsx",
  audit: (tag: string, day: string) => "Audit/" + tag + "/" + day + "_Audit.xlsx",
  carry: (tag: string, next: string) => "CarryForward/" + tag + "/" + next + "_Opening.xlsx",
};

type Candidate = { name: string; file: string; signature: string; stamp?: string };
async function signature(file: string) {
  const s = await fs.lstat(file, { bigint: true });
  if (!s.isFile() || s.size > 67108864n) throw Error("Expected a regular CSV of at most 64 MiB");
  return [s.size, s.mtimeNs, s.ctimeNs].join("/");
}
async function stableRead(c: Candidate) {
  if ((await signature(c.file)) !== c.signature) throw Error("Still being written. Will retry.");
  const raw = await fs.readFile(c.file);
  if ((await signature(c.file)) !== c.signature) throw Error("Changed during read. Will retry.");
  return raw;
}

export interface CycleOptions {
  skipInvalidScanRows?: boolean;
  carryForwardMode?: CarryForwardMode;
}

export async function runCycle(
  input: Inputs,
  db: Store,
  local: Local,
  reader: KanbanReader,
  now: Date,
  settleMs = 3000,
  forceDay?: string,
  options: CycleOptions = {},
) {
  const { plant, psa, scans, from } = input;
  const tag = plantNames[plant],
    today = dayOf(now);
  const min = from ? fileStart(from).toISOString() : "";
  const result = {
    plant: tag,
    newPlans: 0,
    newScans: 0,
    closed: [] as { day: string; produced: number; pending: number; cards: number; exceptions: number }[],
    warnings: [] as string[],
    issues: [] as string[],
  };
  const warn = (msg: string) => {
    if (result.warnings.length < 50) result.warnings.push(msg);
    else if (result.warnings.length === 50) result.warnings.push("Further warnings suppressed for this check.");
  };
  const issue = (file: string, e: unknown) => {
    if (result.issues.length < 50) result.issues.push(file + " — " + message(e));
    else if (result.issues.length === 50) result.issues.push("Further errors suppressed for this check.");
  };
  local.checkInputs();
  // If PSA_<TAG>_FROM was lowered (or cleared) since the last run, invalidate cached
  // input file signatures so previously filtered historical scan rows are re-ingested.
  const prevMin = db.getMeta(plant, "min_scan_at");
  if (prevMin !== undefined && min < prevMin) {
    db.clearInputFiles(plant);
    warn("Start timestamp moved earlier (" + prevMin + " -> " + (min || "all") + "); re-scanning input files.");
  }
  if (prevMin !== min) db.setMeta(plant, "min_scan_at", min);
  const previous = db.files(plant);
  const plans: Candidate[] = [],
    actuals: Candidate[] = [];
  let canClose = true;
  // Sample new PSA files together, and confirm stability in the same poll.
  // Publish them before walking the potentially much larger scan archive.
  try {
    const entries = await fs.readdir(psa, { withFileTypes: true });
    const seen = new Set<string>();
    if (!entries.some((e) => sequenceFile.test(e.name)))
      throw Error("No PSA files found. Check the mount before closing.");
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const name = entry.name,
        stamp = sequenceFile.exec(name)?.[1];
      if (!stamp || (from && stamp < from)) continue;
      try {
        if (fileStart(stamp) > now) continue;
        if (seen.has(stamp)) throw Error("Another file has this timestamp. Use a unique PSA timestamp.");
        seen.add(stamp);
        const file = path.join(psa, name);
        const sig = await signature(file);
        if (!db.known(plant, stamp) || previous.get(file) !== sig)
          plans.push({ name, file, signature: sig, stamp });
      } catch (e) {
        issue(name, e);
      }
    }
  } catch (e) {
    canClose = false;
    issue(psa, e);
  }
  if (plans.length && settleMs) await delay(settleMs);
  for (const c of plans) {
    const stamp = c.stamp!;
    try {
      const raw = await stableRead(c);
      const fingerprint = createHash("sha256").update(raw).digest("hex");
      const known = db.known(plant, stamp);
      if (known && known !== fingerprint)
        throw Error("Accepted PSA changed. Original retained. Use a new timestamp for a new plan.");
      if (!known) {
        const engines = readSequence(raw.toString("utf8"), plant);
        const plan = await reader.master(plant, engines);
        const snapshot: Snapshot = {
          plant,
          stamp,
          filename: c.name,
          fingerprint,
          start: fileStart(stamp).toISOString(),
          imported: now.toISOString(),
          plan,
        };
        db.savePlan(snapshot);
        result.newPlans++;
      }
      db.saveFiles(plant, [{ scans: [], file: c.file, signature: c.signature }]);
    } catch (e) {
      issue(c.name, e);
    }
  }
  // Recover if the process exited after saving the snapshot but before the file rename.
  for (const { stamp, day } of db.listPlans(plant)) {
    try {
      const original = paths.original(tag, stamp),
        working = paths.working(tag, day, stamp);
      const missingOriginal = !local.exists(original),
        missingWork = !local.exists(working);
      if (!missingOriginal && !missingWork) continue;
      const bytes = missingOriginal
        ? await planBook(db.snapshot(plant, stamp))
        : await fs.readFile(local.file(original));
      if (missingOriginal) local.write(original, bytes);
      if (missingWork) {
        if (db.isClosed(plant, day)) db.requeue(plant, day);
        else local.write(working, bytes);
      }
    } catch (e) {
      issue(stamp, e);
      canClose = false;
    }
  }
  try {
    const names = (await fs.readdir(scans)).filter((n) => /^[^.].*\.csv$/i.test(n)).sort();
    if (!names.length) throw Error("No scan CSVs found. Day close deferred until the source is available.");
    // The E-Kanban share can contain many small files. Bound the concurrent
    // metadata requests and avoid opening or parsing unchanged scan files.
    for (let i = 0; i < names.length; i += 24) {
      await Promise.all(
        names.slice(i, i + 24).map(async (name) => {
          try {
            const file = path.join(scans, name);
            const sig = await signature(file);
            if (previous.get(file) !== sig) actuals.push({ name, file, signature: sig });
          } catch (e) {
            canClose = false;
            issue(name, e);
          }
        }),
      );
    }
  } catch (e) {
    canClose = false;
    issue(scans, e);
  }
  if (actuals.length && settleMs) await delay(settleMs);
  const batch: { scans: Scan[]; file: string; signature: string }[] = [];
  let rowCount = 0;
  const commit = () => {
    result.newScans += db.saveFiles(plant, batch);
    batch.length = 0;
    rowCount = 0;
  };
  const readScan = async (c: Candidate) => {
    try {
      const raw = await stableRead(c);
      const rows = parseScans(raw.toString("utf8"), plant, c.name, {
        skipInvalidRows: options.skipInvalidScanRows,
        onSkip: warn,
      }).filter((s) => s.at >= min);
      batch.push({ scans: rows, file: c.file, signature: c.signature });
      rowCount += rows.length;
    } catch (e) {
      canClose = false;
      issue(c.name, e);
    }
  };
  // Keep large CSVs sequential. Batch small ones to limit round trips and disk syncs.
  actuals.sort((a, b) => a.name.localeCompare(b.name));
  for (let i = 0; i < actuals.length; ) {
    const group = actuals.slice(i, i + 12);
    const count = group.some((c) => Number(c.signature.split("/")[0]) > 65536) ? 1 : group.length;
    await Promise.all(group.slice(0, count).map(readScan));
    if (batch.length >= 250 || rowCount >= 5000) commit();
    i += count;
  }
  commit();
  const first = db.firstDay(plant);
  if (!first) return result;
  if (forceDay) {
    if (forceDay < first || forceDay >= today)
      throw Error("Choose a past IST date on or after the first PSA.");
    db.requeue(plant, forceDay);
  }
  const yesterday = dayOf(new Date(+bounds(today).start - 1));
  if (yesterday >= first) {
    // Requeue any missing/unclosed calendar day between first PSA and yesterday,
    // including quiet/stopped days with zero PSAs and zero scans during downtime.
    for (let cursor = first; cursor <= yesterday; cursor = bounds(cursor).next) {
      if (!db.isClosed(plant, cursor)) db.requeue(plant, cursor);
    }
  }
  if (!canClose) return result;
  for (const day of db.daysToClose(plant, today)) {
    try {
      const { start, end } = bounds(day);
      const cards = await reader.cards(plant, start, end);
      const report = db.summarize(plant, day, cards, options.carryForwardMode ?? "previous_day");
      for (const w of report.warnings ?? []) warn(day + " — " + w);
      // Compare real cards once at day level. They do not identify individual engines.
      const daily = await productionBook(report);
      const audit = await auditBook(report);
      const opening = await openingBook(report);
      for (const w of opening.warnings) warn(day + " opening — " + w);
      for (const stamp of report.stamps) {
        const matches = report.data.matched.filter((e) => e.stamp === stamp);
        const data = dailyTotals(matches, report.plans, []);
        const bytes = await productionBook({ ...report, data }, db.snapshot(plant, stamp));
        local.write(paths.working(tag, day, stamp), bytes);
      }
      local.write(paths.daily(tag, day), daily);
      local.write(paths.audit(tag, day), audit);
      local.write(paths.carry(tag, report.next), opening.bytes);
      db.finished(report, now);
      result.closed.push({
        day,
        produced: report.data.matched.length,
        pending: report.pending.length,
        cards: cards.length,
        exceptions: report.data.exceptions.length,
      });
    } catch (e) {
      issue(day, e);
    }
  }
  return result;
}
