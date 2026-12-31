const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { readSequence, fileStart, asIST, sequenceFile, buildPlan, compare } = require("../dist/model");
const { planBook, productionBook, openingBook } = require("../dist/excel");
const { parseScans, bounds, dayOf, dailyTotals } = require("../dist/daily");
const Excel = require("exceljs");
const sample = fs.readFileSync(path.join(__dirname, "fixtures/psa-gd.csv"), "utf8");
const rows = readSequence(sample, 1);
const rule = (variant, assignment = 1) => ({
  variant,
  assignment,
  stationId: 6,
  station: "TEST A",
  partKey: 77,
  code: "DEMO-01",
  part: "Demo",
  process: "A",
  prep: "L1",
  supply: "L2",
  consumption: 1,
  binSize: 10,
});
const plan = () =>
  buildPlan(
    rows,
    ["425", "328", "330", "319"].map((v) => rule(v)),
  );
test("CSV sample, wide CSV, padded lines, and unchanged source order", () => {
  assert.equal(rows.length, 279);
  assert.equal(rows[0].token, "1052632GD425011531010");
  assert.equal(rows[18].token, "1000922GD425011531010");
  assert.equal(rows.at(-1).variant, "425");
  assert.deepEqual(plan().mix, { 319: 10, 328: 85, 330: 5, 425: 179 });
  for (const sep of ["       ", ",", "\t", ";"])
    assert.deepEqual(readSequence(sample.trim().split(/\s+/).join(sep), 1), rows);
  assert.deepEqual(readSequence('\ufeffSEQUENCE DATA,OTHER\n"' + rows[0].token + '   ",1', 1), [rows[0]]);
});
test("incomplete, empty, wrong plant and repeated full codes are rejected", () => {
  for (const bad of ["", rows[0].token + "\nBAD", samples(1) + "\n" + samples(1), "1000922GD4250"])
    assert.throws(() => readSequence(bad, 1));
  assert.throws(() => readSequence(sample, 2));
  assert.equal(readSequence("1234567TNGA122011531010", 2)[0].variant, "122");
});
function samples(n) {
  return rows
    .slice(0, n)
    .map((e) => e.token)
    .join("\n");
}
test("timestamps are IST and multiple files in the same day stay separate", () => {
  const stamp = sequenceFile.exec("20261226135758_Sequence list create.csv")[1];
  assert.equal(fileStart(stamp).toISOString(), "2026-12-26T08:27:58.000Z");
  assert.equal(+fileStart("20261226140054") - +fileStart(stamp), 176000);
  assert.equal(asIST(fileStart(stamp)), "2026-12-26 13:57:58");
  assert.throws(() => fileStart("20260230080000"));
  assert.equal(sequenceFile.test("20261226140054_Sequence list create.pdf"), false);
});
test("gross demand rounds after variants are combined, never across stations", () => {
  const p = buildPlan(rows.slice(0, 10), [rule("425"), rule("328"), { ...rule("328", 2), stationId: 7 }]);
  assert.equal(p.totalUnits, 15);
  assert.equal(p.totalBins, 2);
  assert.deepEqual(
    p.lines.map((l) => l.bins),
    [1, 1],
  );
  assert.equal(plan().totalBins, 28);
  assert.throws(() => buildPlan(rows, [rule("425")]), /Missing product/);
  assert.throws(() => buildPlan(rows.slice(0, 1), [{ ...rule("425"), binSize: 0 }]));
});
test("match real and legacy IDs once, leave ambiguous, Rank and unexpected cards visible", () => {
  const p = plan();
  const c = {
    id: 1,
    stationId: 6,
    partKey: 77,
    assignment: 1,
    legacyCount: 1,
    prepared: "ok",
    supplied: null,
  };
  const a = compare(p, [
    c,
    { ...c, id: 2, assignment: null },
    { ...c, id: 3, assignment: null, legacyCount: 2 },
    { ...c, id: 4, assignment: null, stationId: null },
    { ...c, id: 5, assignment: 99 },
  ]);
  assert.equal(a.unmatched, 3);
  assert.equal(a.lines[0].requested, 2);
  assert.equal(a.lines[0].difference, 26);
  assert.throws(() => compare(p, [c, c]));
});
test("plan workbook holds the original PSA only", async () => {
  const s = {
    plant: 1,
    stamp: "20261226135758",
    filename: "PSA.csv",
    fingerprint: "test",
    start: "2026-12-26T08:27:58Z",
    imported: "2026-12-26T08:27:59Z",
    plan: plan(),
  };
  const wb = new Excel.Workbook();
  await wb.xlsx.load(await planBook(s));
  assert.equal(wb.getWorksheet("Preparation plan").getCell("J2").value, 28);
  assert.equal(wb.getWorksheet("PSA sequence").rowCount, 280);
  assert.equal(wb.getWorksheet("Real cards"), undefined);
});
test("production date uses IST regardless of host timezone or PSA start", () => {
  const data =
    "SEQUENCE DATA,DATE,TIME\n" +
    rows[0].token +
    ",24-12-2026,23:59:59.999\n" +
    rows[1].token +
    ",2026-12-25,00:00:00\n" +
    rows[2].token +
    ",25/12/2026,05:30 AM";
  const events = parseScans(data, 1, "scan.csv");
  assert.deepEqual(
    events.map((s) => dayOf(s.at)),
    ["2026-12-24", "2026-12-25", "2026-12-25"],
  );
  assert.equal(events[1].at, "2026-12-24T18:30:00.000Z");
  assert.equal(bounds("2026-12-24").end.toISOString(), events[1].at);
  assert.equal(bounds("2026-12-31").next, "2027-01-01");
  assert.throws(() => parseScans(data.replace("24-12-2026", "31-02-2026"), 1, "bad.csv"));
  assert.throws(() => parseScans(data.replace("TIME", "UNRELATED"), 1, "bad.csv"));
});
test("100 planned, 80 produced before midnight, 20 produced next day, no unscanned or duplicate rows", async () => {
  const stamp = "20261224080000",
    p = buildPlan(
      rows.slice(0, 100),
      ["425", "328", "319", "330"].map((v) => rule(v)),
    );
  const plans = new Map([[stamp, p]]);
  const feed = p.engines.map((e, i) => ({
    ...e,
    stamp,
    source: "actual.csv",
    duplicate: false,
    at: i < 80 ? "2026-12-24T18:29:59Z" : "2026-12-25T00:00:00Z",
  }));
  const first = dailyTotals(feed.slice(0, 80), plans, []);
  const second = dailyTotals(
    [...feed.slice(80), { ...feed[0], duplicate: true }, { ...feed[1], stamp: null }],
    plans,
    [],
  );
  assert.equal(first.plan.totalUnits, 80);
  assert.equal(first.plan.totalBins, 8);
  assert.equal(second.plan.totalUnits, 20);
  assert.equal(second.plan.totalBins, 2);
  assert.equal(second.exceptions.length, 2);
  const d = {
    plant: 1,
    day: "2026-12-24",
    next: "2026-12-25",
    closed: true,
    cutoff: bounds("2026-12-24").end,
    data: first,
    pending: feed.slice(80),
  };
  const wb = new Excel.Workbook();
  await wb.xlsx.load(await productionBook(d));
  assert.equal(wb.getWorksheet("Produced engines").rowCount, 81);
  assert.equal(wb.getWorksheet("Preparation list").getCell("G2").value, 80);
  assert.equal(wb.getWorksheet("PSA sequence"), undefined);
  const carry = new Excel.Workbook();
  await carry.xlsx.load((await openingBook(d)).bytes);
  assert.equal(carry.getWorksheet("Remaining engines").rowCount, 21);
});
test("combine same-day PSA contributions before bin rounding", () => {
  const scans = rows
    .slice(0, 4)
    .map((r, i) => ({ token: r.token, stamp: i < 2 ? "A" : "B", duplicate: false }));
  const p = plan();
  const d = dailyTotals(
    scans,
    new Map([
      ["A", p],
      ["B", p],
    ]),
    [],
  );
  assert.equal(d.plan.totalBins, 1);
  assert.equal(d.plan.totalUnits, 4);
  assert.equal(d.iteration.length, 2);
});
test("rank parts without station_parts do not block PSA import and are listed separately", async () => {
  const rankRule = {
    variant: "425",
    assignment: null,
    stationId: null,
    station: null,
    partKey: 999,
    code: "RANK-01",
    part: "Rank gasket",
    process: "",
    prep: "",
    supply: "",
    consumption: null,
    binSize: null,
  };
  const p = buildPlan(rows.slice(0, 5), [rule("425"), rankRule]);
  assert.equal(p.lines.length, 1);
  assert.equal(p.rankParts.length, 1);
  assert.equal(p.rankParts[0].code, "RANK-01");
  const s = {
    plant: 1,
    stamp: "20261226135758",
    filename: "PSA.csv",
    fingerprint: "test",
    start: "2026-12-26T08:27:58Z",
    imported: "2026-12-26T08:27:59Z",
    plan: p,
  };
  const wb = new Excel.Workbook();
  await wb.xlsx.load(await planBook(s));
  assert.equal(wb.getWorksheet("Rank parts").rowCount, 2);
  assert.equal(wb.getWorksheet("Rank parts").getCell("A2").value, "RANK-01");
  // Still reject truly incomplete mappings (missing part key/code)
  assert.throws(() => buildPlan(rows.slice(0, 5), [{ ...rankRule, partKey: null, code: null }]));
});
test("master-version changes between PSAs apply latest snapshot and emit warnings", () => {
  const p1 = buildPlan(rows.slice(0, 2), [rule("425")]);
  const updatedRule = { ...rule("425"), binSize: 12, prep: "L9" };
  const p2 = buildPlan(rows.slice(2, 4), [updatedRule]);
  const scans = rows
    .slice(0, 4)
    .map((r, i) => ({ token: r.token, stamp: i < 2 ? "20261224080000" : "20261224140000", duplicate: false }));
  const d = dailyTotals(
    scans,
    new Map([
      ["20261224140000", p2],
      ["20261224080000", p1],
    ]),
    [],
  );
  assert.equal(d.plan.lines[0].binSize, 12);
  assert.equal(d.plan.lines[0].prep, "L9");
  assert.equal(d.plan.totalUnits, 4);
  assert.equal(d.plan.totalBins, 1);
  assert.equal(d.warnings.length, 1);
  assert.match(d.warnings[0], /binSize: 10 -> 12/);
  assert.match(d.warnings[0], /prep: L1 -> L9/);
});
test("scan CSV handles trailing commas, short rows safely, and optional skipInvalidRows", () => {
  const withTrailingComma =
    "SEQUENCE DATA,DATE,TIME\n" + rows[0].token + ",24-12-2026,10:00:00,\n";
  assert.equal(parseScans(withTrailingComma, 1, "trailing.csv").length, 1);
  const shortRow = "DATE,TIME,SEQUENCE DATA\n24-12-2026,10:00:00\n";
  assert.throws(() => parseScans(shortRow, 1, "short.csv"), /Missing SEQUENCE DATA at row 2/);
  const mixed =
    "SEQUENCE DATA,DATE,TIME\n" +
    "FOOTER_TOTAL,24-12-2026,10:00:00\n" +
    rows[0].token +
    ",24-12-2026,10:00:00\n";
  assert.throws(() => parseScans(mixed, 1, "mixed.csv"), /Invalid full sequence/);
  const warnings = [];
  const parsed = parseScans(mixed, 1, "mixed.csv", {
    skipInvalidRows: true,
    onSkip: (w) => warnings.push(w),
  });
  assert.equal(parsed.length, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /row 2/);
});
