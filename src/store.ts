import { DatabaseSync } from "node:sqlite";
import { Local } from "./local";
import { Snapshot, Plan, Card } from "./model";
import { Assigned, bounds, dayOf, dailyTotals, DayData, Pending, Scan } from "./daily";

export type CarryForwardMode = "previous_day" | "all_open";
export type DailySnapshot = {
  plant: number;
  day: string;
  closed: boolean;
  cutoff: Date;
  next: string;
  data: DayData;
  pending: Pending[];
  warnings?: string[];
};
export type DayResult = DailySnapshot & { plans: Map<string, Plan>; stamps: string[] };
export class Store {
  private readonly db: DatabaseSync;
  private readonly lock: DatabaseSync;
  constructor(local: Local) {
    // An OS-level SQLite lock is released on exit, including after a crash.
    this.lock = new DatabaseSync(local.file(".state/worker-lock.sqlite"));
    try {
      this.lock.exec("BEGIN EXCLUSIVE");
    } catch {
      this.lock.close();
      throw Error("A PSA worker is already running in this folder.");
    }
    this.db = new DatabaseSync(local.file(".state/history.sqlite"));
    this.db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS plans (
      plant INTEGER NOT NULL, stamp TEXT NOT NULL, start TEXT NOT NULL, day TEXT NOT NULL,
      fingerprint TEXT NOT NULL, snapshot TEXT NOT NULL,
      PRIMARY KEY(plant,stamp));
    CREATE TABLE IF NOT EXISTS engines(
      plant INTEGER NOT NULL,stamp TEXT NOT NULL,token TEXT NOT NULL,start TEXT NOT NULL,
      PRIMARY KEY(plant,token,stamp), FOREIGN KEY(plant,stamp) REFERENCES plans(plant,stamp));
    CREATE INDEX IF NOT EXISTS by_plan_day ON plans(plant,day);
    CREATE INDEX IF NOT EXISTS by_token ON engines(plant,token,start);
    CREATE TABLE IF NOT EXISTS events(
      plant INTEGER NOT NULL,token TEXT NOT NULL,at TEXT NOT NULL,day TEXT NOT NULL,source TEXT NOT NULL,
      PRIMARY KEY(plant,token,at));
    CREATE INDEX IF NOT EXISTS by_day ON events(plant,day,at);
    CREATE TABLE IF NOT EXISTS input_files (plant INTEGER,path TEXT,signature TEXT,PRIMARY KEY(plant,path));
    CREATE TABLE IF NOT EXISTS days(
      plant INTEGER NOT NULL,day TEXT NOT NULL,dirty INTEGER NOT NULL DEFAULT 1,finalized TEXT,
      PRIMARY KEY(plant,day));
    CREATE TABLE IF NOT EXISTS published(plant INTEGER,day TEXT,stamp TEXT,PRIMARY KEY(plant,day,stamp));
    CREATE TABLE IF NOT EXISTS closing_log(
      plant INTEGER,day TEXT,processed TEXT,engines INTEGER,requests INTEGER,unmatched INTEGER);
    CREATE TABLE IF NOT EXISTS meta(
      plant INTEGER NOT NULL,key TEXT NOT NULL,value TEXT NOT NULL,
      PRIMARY KEY(plant,key));
   `);
  }
  getMeta(plant: number, key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE plant=? AND key=?").get(plant, key);
    return row ? String(row.value) : undefined;
  }
  setMeta(plant: number, key: string, value: string) {
    this.db
      .prepare("INSERT INTO meta VALUES(?,?,?) ON CONFLICT(plant,key) DO UPDATE SET value=excluded.value")
      .run(plant, key, value);
  }
  clearInputFiles(plant: number) {
    this.db.prepare("DELETE FROM input_files WHERE plant=?").run(plant);
  }
  close() {
    this.db.close();
    this.lock.close();
  }
  private transaction(fn: () => void) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
  known(plant: number, stamp: string) {
    return this.db.prepare("SELECT fingerprint FROM plans WHERE plant=? AND stamp=?").get(plant, stamp)
      ?.fingerprint;
  }
  snapshot(plant: number, stamp: string): Snapshot {
    const row = this.db.prepare("SELECT snapshot FROM plans WHERE plant=? AND stamp=?").get(plant, stamp);
    if (!row) throw Error("Unknown PSA " + stamp);
    return JSON.parse(String(row.snapshot));
  }
  listPlans(plant: number) {
    return this.db.prepare("SELECT stamp,day FROM plans WHERE plant=? ORDER BY stamp").all(plant) as {
      stamp: string;
      day: string;
    }[];
  }
  savePlan(s: Snapshot) {
    this.transaction(() => {
      this.db
        .prepare("INSERT INTO plans VALUES (?,?,?,?,?,?)")
        .run(s.plant, s.stamp, s.start, dayOf(s.start), s.fingerprint, JSON.stringify(s));
      const ins = this.db.prepare("INSERT INTO engines VALUES (?,?,?,?)");
      const dirty = this.db.prepare(
        "UPDATE days SET dirty=1 WHERE plant=? AND day IN (SELECT day FROM events WHERE plant=? AND token=?)",
      );
      for (const e of s.plan.engines) {
        ins.run(s.plant, s.stamp, e.token, s.start);
        dirty.run(s.plant, s.plant, e.token);
      }
      this.db
        .prepare("INSERT INTO days(plant,day) VALUES(?,?) ON CONFLICT DO UPDATE SET dirty=1")
        .run(s.plant, dayOf(s.start));
    });
  }
  files(plant: number) {
    return new Map(
      this.db
        .prepare("SELECT path,signature FROM input_files WHERE plant=?")
        .all(plant)
        .map((r) => [String(r.path), String(r.signature)]),
    );
  }
  saveFiles(plant: number, files: { scans: Scan[]; file: string; signature: string }[]) {
    if (!files.length) return 0;
    let count = 0;
    this.transaction(() => {
      const save = this.db.prepare("INSERT OR IGNORE INTO events VALUES(?,?,?,?,?)");
      const mark = this.db.prepare(
        "INSERT INTO days(plant,day) VALUES(?,?) ON CONFLICT DO UPDATE SET dirty=1",
      );
      const late = this.db.prepare(
        "UPDATE days SET dirty=1 WHERE plant=? AND day IN (SELECT day FROM events WHERE plant=? AND token=? AND at>?)",
      );
      const futurePlans = this.db.prepare(
        "UPDATE days SET dirty=1 WHERE plant=? AND day IN (SELECT p.day FROM engines e JOIN plans p ON p.stamp=e.stamp AND p.plant=e.plant WHERE e.plant=? AND e.token=? AND p.day>?)",
      );
      const record = this.db.prepare("INSERT OR REPLACE INTO input_files VALUES(?,?,?)");
      const changed = new Set<string>();
      for (const { file, signature, scans } of files) {
        for (const e of scans) {
          const day = dayOf(e.at);
          if (save.run(plant, e.token, e.at, day, e.source).changes) {
            changed.add(day);
            count++;
            late.run(plant, plant, e.token, e.at);
            futurePlans.run(plant, plant, e.token, day);
          }
        }
        record.run(plant, file, signature);
      }
      for (const day of changed) mark.run(plant, day);
    });
    return count;
  }
  firstDay(plant: number) {
    return this.db.prepare("SELECT min(day) AS first FROM plans WHERE plant=?").get(plant)?.first as
      | string
      | null;
  }
  daysToClose(plant: number, today: string) {
    const first = this.firstDay(plant);
    if (!first) return [];
    return this.db
      .prepare("SELECT day FROM days WHERE plant=? AND day>=? AND day<? AND dirty=1 ORDER BY day")
      .all(plant, first, today)
      .map((r) => String(r.day));
  }
  isClosed(plant: number, day: string) {
    return !!this.db.prepare("SELECT finalized FROM days WHERE plant=? AND day=?").get(plant, day)
      ?.finalized;
  }
  requeue(plant: number, day: string) {
    this.db
      .prepare("INSERT INTO days(plant,day) VALUES(?,?) ON CONFLICT DO UPDATE SET dirty=1")
      .run(plant, day);
  }
  summarize(
    plant: number,
    day: string,
    cards: Card[],
    carryMode: CarryForwardMode = "previous_day",
  ): DayResult {
    const { end, next } = bounds(day);
    // The first eligible scan owns the engine. A repeated PSA token selects
    // the newest plan already in effect at the instant of production.
    const events = this.db
      .prepare(
        `
    SELECT a.token,a.at,a.source,
      (SELECT p.stamp FROM engines p WHERE p.plant=a.plant AND p.token=a.token AND p.start<=a.at
          ORDER BY p.start DESC LIMIT 1) AS stamp,
      EXISTS(SELECT 1 FROM events e WHERE e.plant=a.plant AND e.token=a.token AND e.at<a.at
        AND EXISTS(SELECT 1 FROM engines p WHERE p.plant=e.plant AND p.token=e.token AND p.start<=e.at)) AS duplicate
    FROM events a WHERE a.plant=? AND a.day=? ORDER BY a.at,a.token`,
      )
      .all(plant, day)
      .map((r) => ({ ...r, duplicate: !!r.duplicate })) as unknown as Assigned[];
    const plans = new Map<string, Plan>();
    for (const e of events)
      if (!e.duplicate && e.stamp && !plans.has(e.stamp))
        plans.set(e.stamp, this.snapshot(plant, e.stamp).plan);
    const issued = this.db
      .prepare("SELECT stamp FROM plans WHERE plant=? AND day=? ORDER BY stamp")
      .all(plant, day)
      .map((r) => String(r.stamp));
    // If a late scan moves the last engine out of an older carry-in workbook, clear that workbook too.
    const previous = this.db
      .prepare("SELECT stamp FROM published WHERE plant=? AND day=?")
      .all(plant, day)
      .map((r) => String(r.stamp));
    const stamps = [...new Set([...issued, ...previous, ...plans.keys()])].sort();
    const dayOp = carryMode === "all_open" ? "<=" : "=";
    const pending = this.db
      .prepare(
        `
    SELECT e.token,max(e.stamp) AS stamp FROM engines e JOIN plans p ON p.plant=e.plant AND p.stamp=e.stamp
    WHERE p.plant=? AND p.day ${dayOp} ? AND NOT EXISTS (
      SELECT 1 FROM events a WHERE a.plant=e.plant AND a.token=e.token AND a.at<?
      AND EXISTS (SELECT 1 FROM engines x WHERE x.plant=a.plant AND x.token=a.token AND x.start<=a.at)
    ) GROUP BY e.token ORDER BY stamp,e.token`,
      )
      .all(plant, day, end.toISOString()) as Pending[];
    for (const e of pending)
      if (!plans.has(e.stamp)) plans.set(e.stamp, this.snapshot(plant, e.stamp).plan);
    const data = dailyTotals(events, plans, cards);
    return {
      plant,
      day,
      closed: true,
      cutoff: end,
      next,
      data,
      pending,
      plans,
      stamps,
      warnings: [...data.warnings],
    };
  }
  finished(report: DayResult, now: Date) {
    this.transaction(() => {
      const published = this.db.prepare("INSERT OR IGNORE INTO published VALUES(?,?,?)");
      for (const stamp of report.stamps) published.run(report.plant, report.day, stamp);
      this.db
        .prepare("UPDATE days SET dirty=0,finalized=? WHERE plant=? AND day=?")
        .run(now.toISOString(), report.plant, report.day);
      this.db
        .prepare("INSERT INTO closing_log VALUES(?,?,?,?,?,?)")
        .run(
          report.plant,
          report.day,
          now.toISOString(),
          report.data.matched.length,
          report.data.audit.cards.length,
          report.data.exceptions.length,
        );
    });
  }
}
