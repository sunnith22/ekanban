const { test } = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os"),
  fs = require("node:fs"),
  path = require("node:path");
const Excel = require("exceljs");
const { Store } = require("../dist/store");
const { Local, configuration } = require("../dist/local");
const { runCycle, nextTick, paths } = require("../dist/service");
const { buildPlan, asIST, fileStart } = require("../dist/model");

const A = "20261224080000",
  B = "20261224135758",
  C = "20261224140054";
const d1 = "2026-12-24",
  d2 = "2026-12-25",
  midnight = "20261225000000",
  next = "20261226000000";
const seq = Array.from({ length: 101 }, (_, i) => String(200000 + i) + "2GD425011531010");
const header = "SEQUENCE DATA,DATE,TIME\r\n";
const scan = (i, day = d1, time = "10:15") => [seq[i], day, time].join(",");
const working = (day, stamp = A) => paths.working("GD", day, stamp);
const rule = {
  variant: "425",
  assignment: 7,
  stationId: 6,
  station: "Station 1",
  partKey: 77,
  code: "DEMO-01",
  part: "Demo",
  process: "A",
  prep: "L1",
  supply: "L2",
  consumption: 1,
  binSize: 10,
};

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "psa-unit-"));
  const input = { plant: 1, psa: path.join(home, "psa"), scans: path.join(home, "scans") };
  for (const folder of [input.psa, input.scans]) fs.mkdirSync(folder);
  const local = new Local(home, [input]);
  let db = new Store(local);
  t.after(() => {
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const reader = {
    plans: 0,
    calls: [],
    async master(_, engines) {
      this.plans++;
      return buildPlan(engines, [rule]);
    },
    async cards(_, start, end) {
      this.calls.push([asIST(start), asIST(end)]);
      return [];
    },
  };
  const scans = (rows, name = "production.csv") =>
    fs.writeFileSync(path.join(input.scans, name), header + rows.join("\r\n"));
  scans([]);
  return {
    home,
    input,
    local,
    reader,
    post: (stamp, engines) =>
      fs.writeFileSync(path.join(input.psa, stamp + "_Sequence list create.csv"), engines.join("       ")),
    scans,
    run: (stamp, day, delay = 0, options) => runCycle(input, db, local, reader, fileStart(stamp), delay, day, options),
    restart: () => {
      db.close();
      db = new Store(local);
    },
    bytes: (name) => fs.readFileSync(local.file(name)),
    book: async (name) => {
      const w = new Excel.Workbook();
      await w.xlsx.readFile(local.file(name));
      return w;
    },
  };
}
test("input-only mounts, safe local paths and one worker", (t) => {
  const h = setup(t);
  assert.deepEqual(configuration({})[0], {
    plant: 1,
    psa: "/mnt/psa_sequence",
    scans: "/mnt/network_share",
    from: undefined,
  });
  assert.throws(() => new Store(h.local), /already running/);
  assert.throws(() => new Local(h.input.psa, [h.input]), /overlaps/);
  assert.throws(() => h.local.write("../psa/test.xlsx", "x"), /Invalid/);
  fs.symlinkSync(h.input.psa, h.local.file("Preparation"), "dir");
  assert.throws(() => h.local.write("Preparation/test.xlsx", "x"), /local directories/);
  assert.deepEqual(fs.readdirSync(h.input.psa), []);
});
test("wall clock hours in India include the midnight boundary", () => {
  assert.equal(asIST(nextTick(fileStart("20261224231702"))), "2026-12-25 00:00:00");
  assert.equal(asIST(nextTick(fileStart(midnight))), "2026-12-25 01:00:00");
});
test("100 planned, 80 on the date, 20 the next day. Same working file and immutable original across restarts", async (t) => {
  const h = setup(t);
  h.post(A, seq.slice(0, 100));
  const first = await h.run(A);
  assert.equal(first.newPlans, 1);
  const original = h.bytes(paths.original("GD", A));
  assert.deepEqual(h.bytes(working(d1)), original);
  assert.equal((await h.book(working(d1))).getWorksheet("PSA sequence").rowCount, 101);
  h.restart();
  const rows = seq.slice(0, 80).map((_, i) => scan(i, d1, i === 79 ? "23:59:59.999" : "15:00"));
  h.scans(rows);
  h.scans(rows, "copy.csv");
  const one = await h.run(midnight);
  assert.deepEqual(one.issues, []);
  assert.equal(one.newScans, 80);
  assert.equal(one.closed[0].produced, 80);
  assert.equal(one.closed[0].pending, 20);
  assert.deepEqual(h.reader.calls, [[d1 + " 00:00:00", d2 + " 00:00:00"]]);
  const w = await h.book(working(d1));
  assert.equal(w.getWorksheet("Produced engines").rowCount, 81);
  assert.equal(w.getWorksheet("Preparation list").getCell("G2").value, 80);
  assert.equal(w.getWorksheet("Preparation list").getCell("I2").value, 8);
  assert.equal(w.getWorksheet("PSA sequence"), undefined);
  assert.equal((await h.book(paths.carry("GD", d2))).getWorksheet("Remaining engines").rowCount, 21);
  assert.equal(
    (await h.book(paths.carry("GD", d2))).getWorksheet("Pending preparation").getCell("G2").value,
    20,
  );
  h.scans(
    [...seq.slice(80, 100).map((_, i) => scan(80 + i, d2, i === 0 ? "00:00" : "05:30")), scan(3, d2)],
    "tomorrow.csv",
  );
  const two = await h.run(next);
  assert.equal(two.closed[0].produced, 20);
  assert.equal(two.closed[0].exceptions, 1);
  assert.equal((await h.book(working(d2))).getWorksheet("Produced engines").rowCount, 21);
  assert.deepEqual(h.bytes(paths.original("GD", A)), original);
  assert.equal(h.reader.plans, 1);
  h.restart();
  const again = await h.run(next);
  assert.deepEqual([again.newPlans, again.newScans, again.closed.length], [0, 0, 0]);
  assert.equal(fs.readdirSync(h.input.psa).length, 1);
  assert.equal(fs.readdirSync(h.input.scans).length, 3);
});
test("two PSAs between polls, even with identical contents, each get a list. Filename time determines the match", async (t) => {
  const h = setup(t);
  h.post(B, seq.slice(0, 2));
  h.post(C, seq.slice(0, 2));
  h.post("20261227110000", [seq[2]]);
  h.scans([scan(0, d1, "13:57:57"), scan(0, d1, "13:57:58"), scan(1, d1, "14:00:54")]);
  const result = await h.run("20261224150000");
  assert.equal(result.newPlans, 2);
  for (const stamp of [B, C])
    assert.equal((await h.book(working(d1, stamp))).getWorksheet("PSA sequence").rowCount, 3);
  const closed = await h.run(midnight);
  assert.equal(closed.closed[0].exceptions, 1);
  for (const stamp of [B, C])
    assert.equal((await h.book(working(d1, stamp))).getWorksheet("Produced engines").rowCount, 2);
  const all = await h.book(paths.daily("GD", d1));
  assert.equal(all.getWorksheet("Preparation list").getCell("I2").value, 1);
  assert.equal(all.getWorksheet("Produced engines").getCell("D3").value, C);
  h.post(C, [seq[3]]);
  assert.match((await h.run(midnight)).issues[0], /Original retained/);
});
test("scan or DB outage leaves the working plan intact for retry", async (t) => {
  const h = setup(t);
  h.post(A, [seq[0]]);
  h.scans(["incomplete"]);
  assert.equal((await h.run(midnight)).closed.length, 0);
  const before = h.bytes(working(d1));
  h.scans([scan(0)]);
  fs.renameSync(h.input.scans, h.input.scans + "-offline");
  assert.match((await h.run(midnight)).issues[0], /ENOENT/);
  fs.renameSync(h.input.scans + "-offline", h.input.scans);
  const saved = h.reader.cards;
  h.reader.cards = async () => {
    throw Error("database offline");
  };
  assert.match((await h.run(midnight)).issues[0], /database offline/);
  assert.deepEqual(h.bytes(working(d1)), before);
  h.reader.cards = saved;
  assert.equal((await h.run(midnight)).closed[0].produced, 1);
});
test("late earlier scan corrects both days and clears the old carry-in workbook", async (t) => {
  const h = setup(t);
  h.post(A, [seq[0]]);
  h.scans([scan(0, d2)]);
  assert.deepEqual(
    (await h.run(next)).closed.map((c) => c.produced),
    [0, 1],
  );
  h.scans([scan(0)], "late.csv");
  assert.deepEqual(
    (await h.run(next)).closed.map((c) => c.produced),
    [1, 0],
  );
  assert.equal((await h.book(working(d2))).getWorksheet("Produced engines").rowCount, 1);
  assert.equal((await h.run(next, d1)).closed[0].produced, 1);
});
test("incomplete and invalid files never prevent other valid plans from appearing", async (t) => {
  const h = setup(t);
  h.input.from = B;
  h.post(A, [seq[0]]);
  h.post(B, ["invalid"]);
  h.post(C, [seq[1]]);
  const r = await h.run("20261224150000");
  assert.equal(r.newPlans, 1);
  assert.match(r.issues[0], /Invalid/);
  assert.ok(!h.local.exists(working(d1, B)));
  assert.ok(!h.local.exists(working(d1, A)));
  h.post(B, [seq[0]]);
  assert.equal((await h.run("20261224160000")).newPlans, 1);
});
test("multi-day downtime closes quiet stopped days in between", async (t) => {
  const h = setup(t);
  h.post(A, [seq[0]]);
  h.scans([scan(0, "2026-12-26", "09:00")]);
  const r = await h.run("20261227000000");
  assert.deepEqual(
    r.closed.map((c) => [c.day, c.produced]),
    [
      ["2026-12-24", 0],
      ["2026-12-25", 0],
      ["2026-12-26", 1],
    ],
  );
  assert.ok(h.local.exists(paths.daily("GD", "2026-12-25")));
});
test("all_open carry-forward keeps multi-day pending engines on Opening sheet", async (t) => {
  const h = setup(t);
  h.post(A, [seq[0], seq[1]]);
  h.scans([scan(0, d1, "12:00")]);
  const r = await h.run("20261227000000", undefined, 0, { carryForwardMode: "all_open" });
  assert.equal(r.closed.find((c) => c.day === "2026-12-24").pending, 1);
  assert.equal(r.closed.find((c) => c.day === "2026-12-25").pending, 1);
  assert.equal(r.closed.find((c) => c.day === "2026-12-26").pending, 1);
  const opening = await h.book(paths.carry("GD", "2026-12-27"));
  assert.equal(opening.getWorksheet("Remaining engines").rowCount, 2);
});
test("lowering PSA_GD_FROM invalidates cached file signatures so historical scans backfill", async (t) => {
  const h = setup(t);
  h.input.from = "20261225000000";
  h.post("20261225080000", [seq[0]]);
  h.scans([scan(0, d1, "10:00"), scan(1, d2, "10:00")]);
  const first = await h.run("20261226000000");
  assert.equal(first.newScans, 1);
  h.input.from = "20261224000000";
  h.post(A, [seq[0]]);
  const second = await h.run("20261226000000");
  assert.equal(second.newScans, 1);
  assert.ok(second.warnings.some((w) => /Start timestamp moved earlier/.test(w)));
  assert.equal(second.closed.find((c) => c.day === d1).produced, 1);
});
test("master version change between same-day PSAs closes with audit warning", async (t) => {
  const h = setup(t);
  let call = 0;
  h.reader.master = async (_, engines) => {
    call++;
    return buildPlan(engines, [{ ...rule, binSize: call === 1 ? 10 : 12, prep: call === 1 ? "L1" : "L9" }]);
  };
  h.post(B, [seq[0]]);
  h.post(C, [seq[1]]);
  h.scans([scan(0, d1, "13:58:00"), scan(1, d1, "14:01:00")]);
  const r = await h.run(midnight);
  assert.deepEqual(r.issues, []);
  assert.equal(r.closed[0].produced, 2);
  assert.ok(r.warnings.some((w) => /binSize: 10 -> 12/.test(w)));
  const audit = await h.book(paths.audit("GD", d1));
  const overviewText = audit
    .getWorksheet("Overview")
    .getSheetValues()
    .flat()
    .map((v) => String(v ?? ""))
    .join(" ");
  assert.match(overviewText, /binSize: 10 -> 12/);
});
test("GD and TNGA can share one scan folder while keeping separate PSA subfolders", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "psa-shared-scans-"));
  const psaRoot = path.join(home, "psa_sequence");
  const psaGD = path.join(psaRoot, "GD");
  const psaTNGA = path.join(psaRoot, "TNGA");
  const sharedScans = path.join(home, "network_share");
  for (const dir of [psaGD, psaTNGA, sharedScans]) fs.mkdirSync(dir, { recursive: true });
  const gdInput = { plant: 1, psa: psaGD, scans: sharedScans };
  const tngaInput = { plant: 2, psa: psaTNGA, scans: sharedScans };
  const local = new Local(home, [gdInput, tngaInput]);
  const db = new Store(local);
  t.after(() => {
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  // Still reject duplicate PSA directories or PSA == scans
  assert.throws(() => new Local(home, [gdInput, { ...tngaInput, psa: psaGD }]), /distinct PSA/);
  assert.throws(() => new Local(home, [{ plant: 1, psa: sharedScans, scans: sharedScans }]), /distinct PSA/);

  const tngaToken = "1234567TNGA122011531010";
  const tngaRule = { ...rule, variant: "122", assignment: 8 };
  const reader = {
    async master(plant, engines) {
      return buildPlan(engines, [plant === 1 ? rule : tngaRule]);
    },
    async cards() {
      return [];
    },
  };
  fs.writeFileSync(path.join(psaGD, A + "_Sequence list create.csv"), seq[0]);
  fs.writeFileSync(path.join(psaTNGA, A + "_Sequence list create.csv"), tngaToken);
  fs.writeFileSync(
    path.join(sharedScans, "combined.csv"),
    header + [scan(0, d1, "10:00"), [tngaToken, d1, "10:05"].join(",")].join("\r\n"),
  );
  const gdRes = await runCycle(gdInput, db, local, reader, fileStart(midnight), 0);
  const tngaRes = await runCycle(tngaInput, db, local, reader, fileStart(midnight), 0);
  assert.deepEqual(gdRes.issues, []);
  assert.deepEqual(tngaRes.issues, []);
  assert.equal(gdRes.newScans, 1);
  assert.equal(tngaRes.newScans, 1);
  assert.equal(gdRes.closed[0].produced, 1);
  assert.equal(tngaRes.closed[0].produced, 1);
  assert.ok(local.exists(paths.daily("GD", d1)));
  assert.ok(local.exists(paths.daily("TNGA", d1)));
});
