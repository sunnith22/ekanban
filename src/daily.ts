import { parse } from "csv-parse/sync";
import { asIST, fileStart, plantNames, Plan, Line, Card, compare } from "./model";

export interface Scan {
  token: string;
  at: string;
  source: string;
}
export interface Assigned extends Scan {
  stamp: string | null;
  duplicate: boolean;
}
export const dayOf = (v: Date | string) => asIST(v).slice(0, 10);
export function bounds(day: string) {
  const start = fileStart(day.replace(/-/g, "") + "000000");
  const end = new Date(+start + 86400000);
  return { start, end, next: dayOf(end) };
}

function scanDate(date: string, time: string) {
  const d = /^(\d{1,4})[-/](\d{1,2})[-/](\d{1,4})$/.exec(date.trim());
  const t = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?\s*(AM|PM)?$/i.exec(time.trim());
  if (!d || !t) throw Error("Invalid DATE or TIME");
  const [year, month, day] = d[1].length === 4 ? [d[1], d[2], d[3]] : [d[3], d[2], d[1]];
  if (year.length !== 4 || day.length > 2) throw Error("Invalid scan date");
  let h = Number(t[1]);
  if (t[5]) {
    if (h < 1 || h > 12) throw Error("Invalid scan hour");
    h = (h % 12) + (t[5].toUpperCase() === "PM" ? 12 : 0);
  }
  const stamp =
    year +
    month.padStart(2, "0") +
    day.padStart(2, "0") +
    String(h).padStart(2, "0") +
    t[2] +
    (t[3] ?? "00");
  const dt = fileStart(stamp);
  dt.setUTCMilliseconds(Number((t[4] ?? "0").padEnd(3, "0")));
  return dt.toISOString();
}
export interface ScanParseOptions {
  skipInvalidRows?: boolean;
  onSkip?: (warning: string) => void;
}
export function parseScans(
  text: string,
  plant: number,
  filename: string,
  options: ScanParseOptions = {},
): Scan[] {
  const records: string[][] = parse(text, {
    bom: true,
    trim: true,
    skip_empty_lines: true,
    relax_column_count: true,
    delimiter: [",", ";", "\t"],
  });
  const headers = records.shift()?.map((s) => s.trim().toUpperCase()) ?? [];
  const [seq, date, time] = ["SEQUENCE DATA", "DATE", "TIME"].map((k) => headers.indexOf(k));
  if (Math.min(seq, date, time) < 0) throw Error("Missing SEQUENCE DATA, DATE or TIME");
  const scans: Scan[] = [];
  const fail = (msg: string) => {
    if (options.skipInvalidRows) {
      options.onSkip?.(filename + ": " + msg + " (skipped)");
      return;
    }
    throw Error(msg);
  };
  for (const [i, r] of records.entries()) {
    const rowNo = i + 2;
    if (r.every((cell) => !String(cell ?? "").trim())) continue;
    const rawSeq = r[seq];
    if (typeof rawSeq !== "string" || !rawSeq.trim()) {
      fail("Missing SEQUENCE DATA at row " + rowNo);
      continue;
    }
    const token = rawSeq.trim();
    const m = /^\d{7}(GD|TNGA)\d{12}$/.exec(token);
    if (!m) {
      fail("Invalid full sequence at row " + rowNo);
      continue;
    }
    if (m[1] !== plantNames[plant]) continue;
    const rawDate = r[date];
    const rawTime = r[time];
    if (typeof rawDate !== "string" || typeof rawTime !== "string" || !rawDate.trim() || !rawTime.trim()) {
      fail("Missing DATE or TIME at row " + rowNo);
      continue;
    }
    try {
      scans.push({ token, at: scanDate(rawDate, rawTime), source: filename });
    } catch {
      fail("Invalid scan date/time at row " + rowNo);
    }
  }
  return scans;
}

// Use the original master snapshot for each scanned engine. Pool demand for the
// same assignment across multiple PSA files, rounding only after aggregation.
export function dailyTotals(events: Assigned[], plans: Map<string, Plan>, cards: Card[]) {
  const matched = events.filter((s): s is Assigned & { stamp: string } => !!s.stamp && !s.duplicate);
  const { plan, iteration, warnings } = demandFor(matched, plans);
  return {
    plan,
    audit: compare(plan, cards),
    matched,
    iteration,
    warnings,
    exceptions: events.filter((s) => s.duplicate || !s.stamp),
  };
}

// Both confirmed production and the pending handover use the same frozen rates.
// Sort PSA stamps chronologically so if master data changes between snapshots,
// the latest metadata and bin size win deterministically and emit an audit warning.
export function demandFor(matched: Pending[], plans: Map<string, Plan>) {
  const engines: Plan["engines"] = [];
  const mix: Plan["mix"] = {};
  const grouped = new Map<string, Map<string, number>>();
  for (const e of matched) {
    const variant = e.token.match(/(?:GD|TNGA)(\d{3})/)![1];
    engines.push({ token: e.token, variant });
    mix[variant] = (mix[variant] ?? 0) + 1;
    const byVariant = grouped.get(e.stamp) ?? new Map<string, number>();
    byVariant.set(variant, (byVariant.get(variant) ?? 0) + 1);
    grouped.set(e.stamp, byVariant);
  }
  const assigned = new Map<number, Line>();
  const warnings: string[] = [];
  const seenWarnings = new Set<string>();
  const warn = (msg: string) => {
    if (!seenWarnings.has(msg)) {
      seenWarnings.add(msg);
      warnings.push(msg);
    }
  };
  const iteration: {
    stamp: string;
    variant: string;
    engines: number;
    assignment: number;
    station: string;
    code: string;
    consumption: number;
    units: number;
  }[] = [];
  const orderedStamps = [...grouped.keys()].sort((a, b) => a.localeCompare(b));
  for (const stamp of orderedStamps) {
    const counts = grouped.get(stamp)!;
    const plan = plans.get(stamp);
    if (!plan) throw Error("Missing frozen plan " + stamp);
    for (const original of plan.lines) {
      for (const [v, count] of counts) {
        if (!original.byVariant[v]) continue;
        let row = assigned.get(original.assignment);
        if (!row) {
          row = {
            ...original,
            units: 0,
            bins: 0,
            byVariant: {},
          };
          assigned.set(original.assignment, row);
        } else {
          const diffs: string[] = [];
          const compareField = <K extends "binSize" | "partKey" | "stationId" | "process" | "prep" | "supply" | "code" | "station" | "part">(
            target: Line,
            source: Line,
            field: K,
          ) => {
            if (target[field] !== source[field]) {
              diffs.push(`${field}: ${target[field]} -> ${source[field]}`);
              target[field] = source[field];
            }
          };
          compareField(row, original, "binSize");
          compareField(row, original, "partKey");
          compareField(row, original, "stationId");
          compareField(row, original, "process");
          compareField(row, original, "prep");
          compareField(row, original, "supply");
          compareField(row, original, "code");
          compareField(row, original, "station");
          compareField(row, original, "part");
          if (diffs.length) {
            warn(
              `Master version changed for station part ${row.assignment} (PSA ${stamp}): ${diffs.join(", ")}. Latest snapshot applied.`,
            );
          }
        }
        const units = original.consumption * count;
        row.units += units;
        row.bins = Math.ceil(row.units / row.binSize);
        row.byVariant[v] = (row.byVariant[v] ?? 0) + units;
        iteration.push({
          stamp,
          variant: v,
          engines: count,
          assignment: row.assignment,
          station: row.station,
          code: row.code,
          consumption: original.consumption,
          units,
        });
      }
    }
  }
  const lines = [...assigned.values()].sort(
    (a, b) =>
      a.process.localeCompare(b.process) || a.prep.localeCompare(b.prep) || a.code.localeCompare(b.code),
  );
  const plan: Plan = {
    engines,
    mix,
    lines,
    totalUnits: lines.reduce((s, l) => s + l.units, 0),
    totalBins: lines.reduce((s, l) => s + l.bins, 0),
  };
  return { plan, iteration, warnings };
}
export type DayData = ReturnType<typeof dailyTotals>;
export type Pending = { token: string; stamp: string };
