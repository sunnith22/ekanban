"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.planBook = planBook;
exports.productionBook = productionBook;
exports.auditBook = auditBook;
exports.openingBook = openingBook;
const exceljs_1 = __importDefault(require("exceljs"));
const model_1 = require("./model");
const daily_1 = require("./daily");
const local = (v) => (v ? (0, model_1.asIST)(v) : "");
function createBook() {
    const wb = new exceljs_1.default.Workbook();
    function sheet(title, headers, rows, frozen = 1) {
        const ws = wb.addWorksheet(title, {
            views: [{ state: "frozen", xSplit: frozen, ySplit: 1, showGridLines: false }],
            pageSetup: {
                orientation: "landscape",
                fitToPage: true,
                fitToWidth: 1,
                fitToHeight: 0,
                printTitlesRow: "1:1",
            },
        });
        ws.addRow(headers);
        ws.addRows(rows);
        const widths = headers.map((h) => Math.max(14, h.length + 5));
        ws.eachRow((row, i) => {
            row.height = i === 1 ? 30 : 22;
            row.eachCell({ includeEmpty: true }, (cell, j) => {
                const delta = headers[j - 1] === "Bins minus cards" && i > 1 && Number(cell.value) !== 0;
                const bg = i === 1 ? "12344B" : delta ? "FFF0D6" : i % 2 === 0 ? "EDF6F6" : "FFFFFF";
                cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF" + bg } };
                cell.font = {
                    name: "Calibri",
                    size: 11,
                    bold: i === 1 || delta,
                    color: { argb: i === 1 ? "FFFFFFFF" : delta ? "FF8F510A" : "FF173344" },
                };
                cell.alignment = {
                    vertical: "middle",
                    indent: 1,
                    horizontal: typeof cell.value === "number" ? "right" : "left",
                };
                widths[j - 1] = Math.min(72, Math.max(widths[j - 1], String(cell.value ?? "").length + 5));
            });
        });
        widths.forEach((w, i) => {
            ws.getColumn(i + 1).width = w;
        });
        if (title !== "Overview")
            ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: headers.length } };
        return ws;
    }
    function overviewSheet(name, title, rows) {
        const ws = sheet("Overview", ["E-KANBAN  /  " + name, title], rows);
        ws.getColumn(1).width = 37;
        ws.getColumn(2).width = 82;
        ws.eachRow((row) => {
            const c = row.getCell(2);
            if (String(c.value ?? "").length > 60) {
                c.alignment = { ...c.alignment, wrapText: true };
                row.height = 42;
            }
        });
    }
    return { wb, sheet, overviewSheet };
}
async function planBook(s) {
    const { wb, sheet, overviewSheet } = createBook();
    const name = model_1.plantNames[s.plant];
    const overview = [
        ["Purpose", "Planning only • No logistics orders"],
        ["Plant", name],
        ["PSA file", s.filename],
        ["Window start (IST)", local(s.start)],
        ["Imported (IST)", local(s.imported)],
        ["Planned engines", s.plan.engines.length],
        ["Station parts", s.plan.lines.length],
        ...(s.plan.rankParts?.length ? [["Rank parts (no station)", s.plan.rankParts.length]] : []),
        ["Gross units", s.plan.totalUnits],
        ["Planned bins", s.plan.totalBins],
        ["Calculation", "Sum units per station part and round up once per bin size."],
        ["Live stock", "Gross requirements before stock deductions."],
    ];
    overview.push(["Source SHA-256", s.fingerprint]);
    overviewSheet(name, "PSA PREPARATION PLAN", overview);
    sheet("Engine mix", ["Variant", "Planned engines"], Object.entries(s.plan.mix));
    const fixed = [
        "Process",
        "Station",
        "Part ID",
        "Part name",
        "Preparation location",
        "Supply location",
        "Units / engine",
        "Units / bin",
        "Planned units",
        "Planned bins",
    ];
    const detail = (l) => [
        l.process,
        l.station,
        l.code,
        l.part,
        l.prep,
        l.supply,
        l.consumption,
        l.binSize,
        l.units,
        l.bins,
    ];
    sheet("Preparation plan", [...fixed, "Station part key"], s.plan.lines.map((l) => [...detail(l), l.assignment]), 3);
    sheet("Iteration", [
        "Part ID",
        "Part name",
        "Station",
        "Process",
        "Variant",
        "Engines",
        "Units / engine",
        "Units needed",
        "Station part key",
    ], s.plan.lines.flatMap((l) => Object.entries(l.byVariant).map(([v, n]) => [
        l.code,
        l.part,
        l.station,
        l.process,
        v,
        s.plan.mix[v],
        l.consumption,
        n,
        l.assignment,
    ])), 2);
    sheet("PSA sequence", ["Position", "Engine code", "Variant"], s.plan.engines.map((e, i) => [i + 1, e.token, e.variant]));
    if (s.plan.rankParts?.length) {
        sheet("Rank parts", ["Part ID", "Part name", "Variants", "Part key"], s.plan.rankParts.map((rp) => [rp.code, rp.part, rp.variants.join(", "), rp.partKey]));
    }
    return Buffer.from(await wb.xlsx.writeBuffer());
}
function dayInfo(d) {
    return [
        ["Production date (IST)", d.day],
        ["Period", "00:00 inclusive to next midnight exclusive"],
        ["Status", d.closed ? "Closed day" : "In progress"],
        ["Through (exclusive IST)", (0, model_1.asIST)(d.cutoff)],
        ["Confirmed engines", d.data.matched.length],
        ["Parts required (units)", d.data.plan.totalUnits],
        ["Bin equivalents", d.data.plan.totalBins],
        ["Source", "Production CSV • full sequence code and scan date/time"],
        ["Purpose", "Reporting only. No logistics orders or stock adjustments."],
    ];
}
async function productionBook(d, source) {
    const { wb, sheet, overviewSheet } = createBook();
    const { plan, audit, matched, iteration } = d.data;
    const info = dayInfo(d);
    if (source)
        info.push(["PSA file", source.filename], ["Window start (IST)", local(source.start)], ["Card comparison", "See the Daily workbook for card counts across all PSAs."]);
    overviewSheet(model_1.plantNames[d.plant], source ? "PSA PREPARATION • PRODUCED ENGINES" : "DAILY PREPARATION • PRODUCED ENGINES", info);
    sheet("Preparation list", [
        "Part ID",
        "Part name",
        "Station",
        "Process",
        "Prep location",
        "Supply location",
        "Required units",
        "Units per bin",
        "Bin equivalents",
        ...(source ? [] : ["Cards requested", "Prepared", "Supplied"]),
        "Station part key",
    ], audit.lines.map((l) => [
        l.code,
        l.part,
        l.station,
        l.process,
        l.prep,
        l.supply,
        l.units,
        l.binSize,
        l.bins,
        ...(source ? [] : [l.requested, l.prepared, l.supplied]),
        l.assignment,
    ]), 2);
    sheet("Engine mix", ["Variant", "Produced"], Object.entries(plan.mix));
    sheet("Iteration", [
        "Part ID",
        "Station",
        "Variant",
        "Produced",
        "Units per engine",
        "Units needed",
        "Source PSA",
        "Station part key",
    ], iteration.map((i) => [
        i.code,
        i.station,
        i.variant,
        i.engines,
        i.consumption,
        i.units,
        i.stamp,
        i.assignment,
    ]), 2);
    sheet("Produced engines", ["Engine code", "Variant", "Scanned IST", "Source PSA", "Scan file"], matched.map((e) => [e.token, e.token.match(/(?:GD|TNGA)(\d{3})/)[1], local(e.at), e.stamp, e.source]), 1);
    return Buffer.from(await wb.xlsx.writeBuffer());
}
async function auditBook(d) {
    const { wb, sheet, overviewSheet } = createBook();
    const { audit, exceptions } = d.data;
    const warnings = d.warnings ?? [];
    overviewSheet(model_1.plantNames[d.plant], "DAILY AUDIT • REAL CARDS", [
        ...dayInfo(d),
        ["All requests", audit.cards.length],
        ["Unmatched cards", audit.unmatched],
        ["Scan exceptions", exceptions.length],
        ...(warnings.length ? [["Warnings", warnings.length]] : []),
        ["Counting rule", "Card timestamps are independent of engine counts. Includes manual requests."],
        ["Difference", "Daily bin equivalents minus real card requests, by station part."],
        ...warnings.map((w, i) => ["Warning " + (i + 1), w]),
    ]);
    sheet("Reconciliation", [
        "Part ID",
        "Station",
        "Units needed",
        "Bin equivalents",
        "Requested",
        "Prepared",
        "Supplied",
        "Bins minus cards",
    ], audit.lines.map((l) => [
        l.code,
        l.station,
        l.units,
        l.bins,
        l.requested,
        l.prepared,
        l.supplied,
        l.difference,
    ]), 2);
    sheet("Real cards", [
        "Card ID",
        "Part ID",
        "Station",
        "Requested IST",
        "Prepared IST",
        "Supplied IST",
        "Match",
        "Station part key",
    ], audit.cards.map((c) => [
        c.id,
        c.code ?? "",
        c.station ?? "",
        local(c.requested),
        local(c.prepared),
        local(c.supplied),
        c.reason,
        c.matched ?? "",
    ]), 2);
    sheet("Scan exceptions", ["Sequence code", "Scan time IST", "Source file", "Reason"], exceptions.map((e) => [
        e.token,
        local(e.at),
        e.source,
        e.duplicate ? "Repeated engine scan" : "No eligible PSA at scan time",
    ]));
    return Buffer.from(await wb.xlsx.writeBuffer());
}
async function openingBook(d) {
    const { wb, sheet, overviewSheet } = createBook();
    let warnings = [];
    overviewSheet(model_1.plantNames[d.plant], "OPENING HANDOVER • AWAITING SCANS", [
        ["Opening date (IST)", d.next],
        ["From plan date", d.day],
        ["Remaining at midnight", d.pending.length],
        [
            "Meaning",
            "Engines from prior plan(s) awaiting a scan at midnight. This is an opening snapshot.",
        ],
        ["Reporting rule", "Only a confirmed production scan adds a row to the daily preparation report."],
    ]);
    if (d.plans) {
        const { plan, warnings: demandWarnings } = (0, daily_1.demandFor)(d.pending, d.plans);
        warnings = demandWarnings;
        sheet("Pending preparation", [
            "Part ID",
            "Part name",
            "Station",
            "Process",
            "Prep location",
            "Supply location",
            "Pending units",
            "Units per bin",
            "Estimated bins",
            "Station part key",
        ], plan.lines.map((l) => [
            l.code,
            l.part,
            l.station,
            l.process,
            l.prep,
            l.supply,
            l.units,
            l.binSize,
            l.bins,
            l.assignment,
        ]), 2);
    }
    sheet("Remaining engines", ["Engine code", "Variant", "Original PSA"], d.pending.map((e) => [e.token, e.token.match(/(?:GD|TNGA)(\d{3})/)[1], e.stamp]));
    return { bytes: Buffer.from(await wb.xlsx.writeBuffer()), warnings };
}
