import path from "node:path";
import fs from "node:fs";
import { Local } from "./local";
import { Store } from "./store";
import { KanbanReader } from "./ekanban";
import { buildPlan, fileStart, Rule } from "./model";
import { dayOf } from "./daily";
import { runCycle } from "./service";

// Completely separate from the real configuration, mounts and database.
const washer: Rule = {
  variant: "425",
  assignment: 1,
  stationId: 1,
  station: "Demo A",
  partKey: 1,
  code: "DEMO-01",
  part: "Demo washer",
  process: "P1",
  prep: "P-01",
  supply: "S-01",
  consumption: 1,
  binSize: 10,
};
const rules: Rule[] = [
  washer,
  { ...washer, variant: "328" },
  {
    ...washer,
    variant: "328",
    assignment: 2,
    stationId: 2,
    station: "Demo B",
    partKey: 2,
    part: "Demo bolt",
    code: "DEMO-02",
    process: "P2",
    prep: "P-02",
    supply: "S-02",
    consumption: 2,
    binSize: 24,
  },
];
const fake: KanbanReader = {
  async master(_, engines) {
    return buildPlan(engines, rules);
  },
  async cards(_, date) {
    const first = dayOf(date) === "2026-12-24";
    return Array.from({ length: first ? 8 : 4 }, (_, i) => {
      const r = rules[!first && i >= 2 ? 2 : 0];
      const at = +date + (first ? 9 : 6) * 3600000 + i * 60000;
      return {
        id: (first ? 1000 : 2000) + i,
        assignment: r.assignment,
        partKey: r.partKey,
        stationId: r.stationId,
        code: r.code,
        station: r.station,
        requested: new Date(at).toISOString(),
        prepared: new Date(at + 10 * 60000).toISOString(),
        supplied: new Date(at + 20 * 60000).toISOString(),
        legacyCount: 0,
      };
    });
  },
};
async function demo() {
  const base = new Local(path.resolve(__dirname, ".."), [], "demo-output");
  const example = fs.mkdtempSync(path.join(base.root, "example-"));
  const psa = path.join(example, "sample-psa"),
    scans = path.join(example, "sample-scans");
  fs.mkdirSync(psa);
  fs.mkdirSync(scans);
  const input = { plant: 1, psa, scans };
  const local = new Local(example, [input]);
  const db = new Store(local);
  const tick = async (stamp: string) => {
    const result = await runCycle(input, db, local, fake, fileStart(stamp), 0);
    console.log(stamp, JSON.stringify(result));
    if (result.issues.length) throw Error(result.issues.join(", "));
  };
  const engines = Array.from(
    { length: 100 },
    (_, i) => String(200000 + i) + (i < 80 ? "2GD425011531010" : "1GD328021631010"),
  );
  const post = (stamp: string, tokens: string[]) =>
    fs.writeFileSync(path.join(psa, stamp + "_Sequence list create.csv"), tokens.join("       "));
  const log = (day: string, tokens: string[], times: (i: number) => string) =>
    fs.writeFileSync(
      path.join(scans, day + ".csv"),
      "SEQUENCE DATA,DATE,TIME\r\n" + tokens.map((s, i) => [s, day, times(i)].join(",")).join("\r\n"),
    );
  try {
    post("20261224080000", engines);
    log("2026-12-24", [], () => "");
    await tick("20261224080000");
    log("2026-12-24", engines.slice(0, 80), (i) => (i === 79 ? "23:59:59.999" : "15:00:02"));
    await tick("20261225000000");
    log("2026-12-25", engines.slice(80), (i) => (i === 0 ? "00:00:00" : "05:30:02"));
    await tick("20261226000000");
    post("20261226135758", ["3000012GD425011531010", "3000021GD328021631010"]);
    post("20261226140054", ["3000032GD425011531010"]);
    await tick("20261226150000");
    console.log("Demo workbooks:", local.root);
  } finally {
    db.close();
  }
}
demo().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
