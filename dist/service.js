"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.paths = exports.message = void 0;
exports.nextTick = nextTick;
exports.runCycle = runCycle;
const promises_1 = __importDefault(require("node:fs/promises"));
const node_path_1 = __importDefault(require("node:path"));
const node_crypto_1 = require("node:crypto");
const promises_2 = require("node:timers/promises");
const model_1 = require("./model");
const daily_1 = require("./daily");
const excel_1 = require("./excel");
const message = (e) => (e instanceof Error ? e.message : String(e));
exports.message = message;
function nextTick(now) {
    const offset = 330 * 60000, hour = 3600000;
    return new Date((Math.floor((+now + offset) / hour) + 1) * hour - offset);
}
exports.paths = {
    original: (tag, stamp) => "Originals/" + tag + "/" + stamp + "_Plan.xlsx",
    working: (tag, day, stamp) => "Preparation/" + tag + "/" + day + "/" + tag + "_" + stamp + "_Preparation.xlsx",
    daily: (tag, day) => "Daily/" + tag + "/" + day + "_Preparation.xlsx",
    audit: (tag, day) => "Audit/" + tag + "/" + day + "_Audit.xlsx",
    carry: (tag, next) => "CarryForward/" + tag + "/" + next + "_Opening.xlsx",
};
async function signature(file) {
    const s = await promises_1.default.lstat(file, { bigint: true });
    if (!s.isFile() || s.size > 67108864n)
        throw Error("Expected a regular CSV of at most 64 MiB");
    return [s.size, s.mtimeNs, s.ctimeNs].join("/");
}
async function stableRead(c) {
    if ((await signature(c.file)) !== c.signature)
        throw Error("Still being written. Will retry.");
    const raw = await promises_1.default.readFile(c.file);
    if ((await signature(c.file)) !== c.signature)
        throw Error("Changed during read. Will retry.");
    return raw;
}
async function runCycle(input, db, local, reader, now, settleMs = 3000, forceDay, options = {}) {
    const { plant, psa, scans, from } = input;
    const tag = model_1.plantNames[plant], today = (0, daily_1.dayOf)(now);
    const min = from ? (0, model_1.fileStart)(from).toISOString() : "";
    const result = {
        plant: tag,
        newPlans: 0,
        newScans: 0,
        closed: [],
        warnings: [],
        issues: [],
    };
    const warn = (msg) => {
        if (result.warnings.length < 50)
            result.warnings.push(msg);
        else if (result.warnings.length === 50)
            result.warnings.push("Further warnings suppressed for this check.");
    };
    const issue = (file, e) => {
        if (result.issues.length < 50)
            result.issues.push(file + " — " + (0, exports.message)(e));
        else if (result.issues.length === 50)
            result.issues.push("Further errors suppressed for this check.");
    };
    local.checkInputs();
    // If PSA_<TAG>_FROM was lowered (or cleared) since the last run, invalidate cached
    // input file signatures so previously filtered historical scan rows are re-ingested.
    const prevMin = db.getMeta(plant, "min_scan_at");
    if (prevMin !== undefined && min < prevMin) {
        db.clearInputFiles(plant);
        warn("Start timestamp moved earlier (" + prevMin + " -> " + (min || "all") + "); re-scanning input files.");
    }
    if (prevMin !== min)
        db.setMeta(plant, "min_scan_at", min);
    const previous = db.files(plant);
    const plans = [], actuals = [];
    let canClose = true;
    // Sample new PSA files together, and confirm stability in the same poll.
    // Publish them before walking the potentially much larger scan archive.
    try {
        const entries = await promises_1.default.readdir(psa, { withFileTypes: true });
        const seen = new Set();
        if (!entries.some((e) => model_1.sequenceFile.test(e.name)))
            throw Error("No PSA files found. Check the mount before closing.");
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            const name = entry.name, stamp = model_1.sequenceFile.exec(name)?.[1];
            if (!stamp || (from && stamp < from))
                continue;
            try {
                if ((0, model_1.fileStart)(stamp) > now)
                    continue;
                if (seen.has(stamp))
                    throw Error("Another file has this timestamp. Use a unique PSA timestamp.");
                seen.add(stamp);
                const file = node_path_1.default.join(psa, name);
                const sig = await signature(file);
                if (!db.known(plant, stamp) || previous.get(file) !== sig)
                    plans.push({ name, file, signature: sig, stamp });
            }
            catch (e) {
                issue(name, e);
            }
        }
    }
    catch (e) {
        canClose = false;
        issue(psa, e);
    }
    if (plans.length && settleMs)
        await (0, promises_2.setTimeout)(settleMs);
    for (const c of plans) {
        const stamp = c.stamp;
        try {
            const raw = await stableRead(c);
            const fingerprint = (0, node_crypto_1.createHash)("sha256").update(raw).digest("hex");
            const known = db.known(plant, stamp);
            if (known && known !== fingerprint)
                throw Error("Accepted PSA changed. Original retained. Use a new timestamp for a new plan.");
            if (!known) {
                const engines = (0, model_1.readSequence)(raw.toString("utf8"), plant);
                const plan = await reader.master(plant, engines);
                const snapshot = {
                    plant,
                    stamp,
                    filename: c.name,
                    fingerprint,
                    start: (0, model_1.fileStart)(stamp).toISOString(),
                    imported: now.toISOString(),
                    plan,
                };
                db.savePlan(snapshot);
                result.newPlans++;
            }
            db.saveFiles(plant, [{ scans: [], file: c.file, signature: c.signature }]);
        }
        catch (e) {
            issue(c.name, e);
        }
    }
    // Recover if the process exited after saving the snapshot but before the file rename.
    for (const { stamp, day } of db.listPlans(plant)) {
        try {
            const original = exports.paths.original(tag, stamp), working = exports.paths.working(tag, day, stamp);
            const missingOriginal = !local.exists(original), missingWork = !local.exists(working);
            if (!missingOriginal && !missingWork)
                continue;
            const bytes = missingOriginal
                ? await (0, excel_1.planBook)(db.snapshot(plant, stamp))
                : await promises_1.default.readFile(local.file(original));
            if (missingOriginal)
                local.write(original, bytes);
            if (missingWork) {
                if (db.isClosed(plant, day))
                    db.requeue(plant, day);
                else
                    local.write(working, bytes);
            }
        }
        catch (e) {
            issue(stamp, e);
            canClose = false;
        }
    }
    try {
        const names = (await promises_1.default.readdir(scans)).filter((n) => /^[^.].*\.csv$/i.test(n)).sort();
        if (!names.length)
            throw Error("No scan CSVs found. Day close deferred until the source is available.");
        // The E-Kanban share can contain many small files. Bound the concurrent
        // metadata requests and avoid opening or parsing unchanged scan files.
        for (let i = 0; i < names.length; i += 24) {
            await Promise.all(names.slice(i, i + 24).map(async (name) => {
                try {
                    const file = node_path_1.default.join(scans, name);
                    const sig = await signature(file);
                    if (previous.get(file) !== sig)
                        actuals.push({ name, file, signature: sig });
                }
                catch (e) {
                    canClose = false;
                    issue(name, e);
                }
            }));
        }
    }
    catch (e) {
        canClose = false;
        issue(scans, e);
    }
    if (actuals.length && settleMs)
        await (0, promises_2.setTimeout)(settleMs);
    const batch = [];
    let rowCount = 0;
    const commit = () => {
        result.newScans += db.saveFiles(plant, batch);
        batch.length = 0;
        rowCount = 0;
    };
    const readScan = async (c) => {
        try {
            const raw = await stableRead(c);
            const rows = (0, daily_1.parseScans)(raw.toString("utf8"), plant, c.name, {
                skipInvalidRows: options.skipInvalidScanRows,
                onSkip: warn,
            }).filter((s) => s.at >= min);
            batch.push({ scans: rows, file: c.file, signature: c.signature });
            rowCount += rows.length;
        }
        catch (e) {
            canClose = false;
            issue(c.name, e);
        }
    };
    // Keep large CSVs sequential. Batch small ones to limit round trips and disk syncs.
    actuals.sort((a, b) => a.name.localeCompare(b.name));
    for (let i = 0; i < actuals.length;) {
        const group = actuals.slice(i, i + 12);
        const count = group.some((c) => Number(c.signature.split("/")[0]) > 65536) ? 1 : group.length;
        await Promise.all(group.slice(0, count).map(readScan));
        if (batch.length >= 250 || rowCount >= 5000)
            commit();
        i += count;
    }
    commit();
    const first = db.firstDay(plant);
    if (!first)
        return result;
    if (forceDay) {
        if (forceDay < first || forceDay >= today)
            throw Error("Choose a past IST date on or after the first PSA.");
        db.requeue(plant, forceDay);
    }
    const yesterday = (0, daily_1.dayOf)(new Date(+(0, daily_1.bounds)(today).start - 1));
    if (yesterday >= first) {
        // Requeue any missing/unclosed calendar day between first PSA and yesterday,
        // including quiet/stopped days with zero PSAs and zero scans during downtime.
        for (let cursor = first; cursor <= yesterday; cursor = (0, daily_1.bounds)(cursor).next) {
            if (!db.isClosed(plant, cursor))
                db.requeue(plant, cursor);
        }
    }
    if (!canClose)
        return result;
    for (const day of db.daysToClose(plant, today)) {
        try {
            const { start, end } = (0, daily_1.bounds)(day);
            const cards = await reader.cards(plant, start, end);
            const report = db.summarize(plant, day, cards, options.carryForwardMode ?? "previous_day");
            for (const w of report.warnings ?? [])
                warn(day + " — " + w);
            // Compare real cards once at day level. They do not identify individual engines.
            const daily = await (0, excel_1.productionBook)(report);
            const audit = await (0, excel_1.auditBook)(report);
            const opening = await (0, excel_1.openingBook)(report);
            for (const w of opening.warnings)
                warn(day + " opening — " + w);
            for (const stamp of report.stamps) {
                const matches = report.data.matched.filter((e) => e.stamp === stamp);
                const data = (0, daily_1.dailyTotals)(matches, report.plans, []);
                const bytes = await (0, excel_1.productionBook)({ ...report, data }, db.snapshot(plant, stamp));
                local.write(exports.paths.working(tag, day, stamp), bytes);
            }
            local.write(exports.paths.daily(tag, day), daily);
            local.write(exports.paths.audit(tag, day), audit);
            local.write(exports.paths.carry(tag, report.next), opening.bytes);
            db.finished(report, now);
            result.closed.push({
                day,
                produced: report.data.matched.length,
                pending: report.pending.length,
                cards: cards.length,
                exceptions: report.data.exceptions.length,
            });
        }
        catch (e) {
            issue(day, e);
        }
    }
    return result;
}
