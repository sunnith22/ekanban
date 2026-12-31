import path from "node:path";
import { readdirSync, readFileSync, lstatSync } from "node:fs";
import { config } from "dotenv";
import { PostgresReader } from "./ekanban";
import { configuration, Local } from "./local";
import { Store } from "./store";
import { asIST, fileStart, sequenceFile, readSequence } from "./model";
import { bounds, dayOf, parseScans } from "./daily";
import { message, nextTick, runCycle } from "./service";

const app = path.resolve(__dirname, "..");
const usage = "node dist/main.js [--check | --once | --reconcile YYYY-MM-DD | --help]";
function required(key: string) {
  const value = process.env[key];
  if (!value?.trim()) throw Error("Set " + key + " in the application .env file.");
  return value;
}
async function main() {
  const [mode, day, ...extra] = process.argv.slice(2);
  if (mode === "--help") {
    console.log(usage);
    return;
  }
  if (
    extra.length ||
    (day && mode !== "--reconcile") ||
    (mode && !["--once", "--check", "--reconcile"].includes(mode))
  )
    throw Error(usage);
  if (
    mode === "--reconcile" &&
    (!day || !/^\d{4}-\d\d-\d\d$/.test(day) || dayOf(bounds(day).start) !== day || day >= dayOf(new Date()))
  )
    throw Error("Specify a past IST date. " + usage);
  config({ path: path.join(app, ".env") });
  const inputs = configuration(process.env);
  for (const i of inputs) if (i.from) fileStart(i.from);
  const port = Number(process.env.DB_PORT || 5432);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid DB_PORT");
  if (!["false", "true"].includes(process.env.DB_SSL || "false"))
    throw Error("Set DB_SSL to true or false");
  if (!["false", "true"].includes(process.env.DB_PGBOUNCER || "false"))
    throw Error("Set DB_PGBOUNCER to true or false");
  if (!["false", "true"].includes(process.env.SCAN_SKIP_INVALID_ROWS || "false"))
    throw Error("Set SCAN_SKIP_INVALID_ROWS to true or false");
  const carryForwardMode = process.env.CARRY_FORWARD_MODE || "previous_day";
  if (carryForwardMode !== "previous_day" && carryForwardMode !== "all_open")
    throw Error("Set CARRY_FORWARD_MODE to previous_day or all_open");
  const skipInvalidScanRows = process.env.SCAN_SKIP_INVALID_ROWS === "true";
  const reader = new PostgresReader(
    {
      host: required("DB_HOST"),
      database: required("DB_NAME"),
      user: required("DB_USER"),
      password: process.env.DB_PASSWORD,
      port,
      ssl: process.env.DB_SSL === "true" ? { rejectUnauthorized: true } : false,
    },
    { pgBouncer: process.env.DB_PGBOUNCER === "true" },
  );
  const local = new Local(app, inputs);
  let stop = false,
    wake: (() => void) | undefined;
  function shutdown() {
    stop = true;
    wake?.();
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  let db: Store | undefined;
  try {
    if (mode === "--check") {
      await reader.check(inputs[0].plant);
      const sample = (folder: string, name: string) => {
        const file = path.join(folder, name);
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.size > 67108864) throw Error("Invalid sample CSV " + file);
        return readFileSync(file, "utf8");
      };
      const checkNow = new Date();
      for (const i of inputs) {
        const psas = readdirSync(i.psa)
          .filter((n) => sequenceFile.test(n))
          .sort();
        const scans = readdirSync(i.scans)
          .filter((n) => /^[^.].*\.csv$/i.test(n))
          .sort();
        console.log(i.psa, psas.length, "PSA files,", i.scans, scans.length, "scan files");
        if (!psas.length || !scans.length)
          throw Error("An input directory has no matching files. Verify the mount and file names.");
        const eligiblePsas = psas.filter((n) => {
          const stamp = sequenceFile.exec(n)![1];
          if (i.from && stamp < i.from) return false;
          try {
            return fileStart(stamp) <= checkNow;
          } catch {
            return false;
          }
        });
        const psaName = (eligiblePsas.length ? eligiblePsas : psas).at(-1)!,
          scanName = scans.at(-1)!;
        fileStart(sequenceFile.exec(psaName)![1]);
        const engines = readSequence(sample(i.psa, psaName), i.plant);
        const plan = await reader.master(i.plant, engines);
        const events = parseScans(sample(i.scans, scanName), i.plant, scanName, {
          skipInvalidRows: skipInvalidScanRows,
          onSkip: (w) => console.warn("WARN", w),
        });
        console.log(
          "Sample check",
          psaName,
          engines.length,
          "engines,",
          plan.lines.length,
          "station parts,",
          plan.rankParts?.length ?? 0,
          "rank parts.",
          scanName,
          events.length,
          "scan rows.",
        );
      }
      local.write(
        "connection-check.json",
        JSON.stringify({ checkedIST: asIST(new Date()), readOnly: true }),
      );
      console.log("Input directories, local write and read-only database checks passed.");
      return;
    }
    db = new Store(local);
    console.log("Local output", local.root);
    do {
      const now = new Date(),
        next = nextTick(now);
      const results = [];
      let failed = false;
      for (const input of inputs) {
        try {
          const r = await runCycle(input, db, local, reader, now, 3000, day, {
            skipInvalidScanRows,
            carryForwardMode,
          });
          results.push(r);
          if (r.issues.length) failed = true;
        } catch (e) {
          failed = true;
          results.push({ plant: input.plant, error: message(e) });
        }
      }
      const status = {
        startedIST: asIST(now),
        finishedIST: asIST(new Date()),
        nextIST: mode ? null : asIST(next),
        results,
      };
      console.log(JSON.stringify(status));
      try {
        local.write("status.json", JSON.stringify(status, null, 2) + "\n");
      } catch (e) {
        failed = true;
        console.error("Status file", message(e));
      }
      if (mode) {
        if (failed) process.exitCode = 1;
        break;
      }
      if (stop) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(0, +next - Date.now()));
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = undefined;
    } while (!stop);
  } finally {
    db?.close();
    await reader.close();
  }
}
main().catch((e) => {
  console.error(message(e));
  process.exitCode = 1;
});
