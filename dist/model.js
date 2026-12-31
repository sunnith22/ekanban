"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.sequenceFile = exports.plantNames = void 0;
exports.asIST = asIST;
exports.fileStart = fileStart;
exports.readSequence = readSequence;
exports.buildPlan = buildPlan;
exports.compare = compare;
const sync_1 = require("csv-parse/sync");
exports.plantNames = { 1: "GD", 2: "TNGA" };
exports.sequenceFile = /^(\d{14})_Sequence list create\.csv$/i;
// Timestamps on the mounted folder are India wall-clock times, independent of server TZ.
function asIST(date) {
    return new Date(new Date(date).getTime() + 330 * 60000).toISOString().slice(0, 19).replace("T", " ");
}
function fileStart(stamp) {
    const wall = stamp.replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/, "$1-$2-$3 $4:$5:$6");
    const date = new Date(wall.replace(" ", "T") + "+05:30");
    if (!/^\d{14}$/.test(stamp) || isNaN(date.valueOf()) || asIST(date) !== wall)
        throw Error("Invalid PSA timestamp " + stamp);
    return date;
}
function readSequence(text, plant) {
    const rows = (0, sync_1.parse)(text, {
        bom: true,
        trim: true,
        skip_empty_lines: true,
        relax_column_count: true,
        delimiter: [",", ";", "\t"],
        max_record_size: 4_000_000,
    });
    const result = [];
    const seen = new Set();
    // A file can have a single padded column, several CSV fields, or a SEQUENCE DATA column.
    const column = rows[0]?.findIndex((h) => h.trim().toUpperCase() === "SEQUENCE DATA") ?? -1;
    for (let i = column === -1 ? 0 : 1; i < rows.length; i++) {
        const fields = column === -1 ? rows[i] : [rows[i][column] ?? ""];
        const tokens = fields.flatMap((field) => field.trim().split(/\s+/)).filter(Boolean);
        if (!tokens.length)
            throw Error("Missing PSA sequence in row " + (i + 1));
        for (const token of tokens) {
            const m = /^(\d{7})(GD|TNGA)(\d{3})\d{9}$/.exec(token);
            if (!m || m[2] !== exports.plantNames[plant])
                throw Error("Invalid or wrong-plant sequence in row " + (i + 1));
            if (seen.has(token))
                throw Error("Repeated full engine code in row " + (i + 1));
            seen.add(token);
            result.push({ token, variant: m[3] });
        }
    }
    if (!result.length)
        throw Error("Empty PSA file");
    return result;
}
function buildPlan(engines, rules) {
    const mix = {};
    for (const e of engines)
        mix[e.variant] = (mix[e.variant] ?? 0) + 1;
    const mapped = new Set();
    const lines = new Map();
    const rankParts = new Map();
    for (const { variant, ...r } of rules) {
        if (!mix[variant])
            continue;
        // Rank parts are included in product_part_exceptions without a station_parts row.
        // Track them explicitly rather than failing the entire PSA import.
        if (r.assignment == null && r.partKey != null && r.code?.trim()) {
            mapped.add(variant);
            const entry = rankParts.get(r.partKey) ?? {
                partKey: r.partKey,
                code: r.code.trim(),
                part: r.part ?? "",
                variants: new Set(),
            };
            entry.variants.add(variant);
            rankParts.set(r.partKey, entry);
            continue;
        }
        if (r.assignment == null ||
            !r.assignment ||
            r.stationId == null ||
            !r.station ||
            r.partKey == null ||
            !r.code?.trim() ||
            !Number.isInteger(r.consumption) ||
            !Number.isInteger(r.binSize) ||
            (r.binSize ?? 0) <= 0 ||
            (r.consumption ?? 0) <= 0)
            throw Error("Incomplete part mapping or quantities for variant " + variant + ", part " + (r.code || r.partKey));
        mapped.add(variant);
        const assignment = r.assignment;
        const stationId = r.stationId;
        const station = r.station;
        const partKey = r.partKey;
        const code = r.code;
        const part = r.part ?? "";
        const consumption = r.consumption;
        const binSize = r.binSize;
        const line = lines.get(assignment) ?? {
            assignment,
            stationId,
            station,
            partKey,
            code,
            part,
            process: r.process,
            prep: r.prep,
            supply: r.supply,
            consumption,
            binSize,
            units: 0,
            bins: 0,
            byVariant: {},
        };
        if (line.byVariant[variant])
            throw Error("Duplicate rule for station part " + assignment);
        const n = mix[variant] * consumption;
        line.byVariant[variant] = n;
        line.units += n;
        if (!Number.isSafeInteger(line.units))
            throw Error("Plan quantity overflow");
        // Round once per station assignment, after summing all applicable variants.
        line.bins = Math.ceil(line.units / line.binSize);
        lines.set(assignment, line);
    }
    const missing = Object.keys(mix).filter((v) => !mapped.has(v));
    if (!engines.length || missing.length)
        throw Error("Missing product or part mapping for " + missing.join(", "));
    const ordered = [...lines.values()].sort((a, b) => a.process.localeCompare(b.process) ||
        a.prep.localeCompare(b.prep) ||
        a.code.localeCompare(b.code) ||
        a.assignment - b.assignment);
    const orderedRank = [...rankParts.values()]
        .map((rp) => ({ partKey: rp.partKey, code: rp.code, part: rp.part, variants: [...rp.variants].sort() }))
        .sort((a, b) => a.code.localeCompare(b.code) || a.partKey - b.partKey);
    return {
        engines,
        mix,
        lines: ordered,
        ...(orderedRank.length ? { rankParts: orderedRank } : {}),
        totalUnits: ordered.reduce((n, l) => n + l.units, 0),
        totalBins: ordered.reduce((n, l) => n + l.bins, 0),
    };
}
function compare(plan, cards) {
    const lines = plan.lines.map((l) => ({
        ...l,
        requested: 0,
        prepared: 0,
        supplied: 0,
        difference: l.bins,
    }));
    const index = new Map(lines.map((l) => [l.assignment, l]));
    const seen = new Set();
    const details = cards.map((card) => {
        if (seen.has(card.id))
            throw Error("Duplicate card in query " + card.id);
        seen.add(card.id);
        let line = card.assignment === null ? undefined : index.get(card.assignment);
        let reason = "Outside plan";
        if (card.assignment === null) {
            if (card.stationId == null || card.partKey == null)
                reason = "No station / Rank Part";
            else {
                const candidates = lines.filter((l) => l.stationId === card.stationId && l.partKey === card.partKey);
                if (candidates.length === 1 && card.legacyCount === 1)
                    line = candidates[0];
                else if (candidates.length > 1 || card.legacyCount > 1)
                    reason = "Ambiguous station and part";
            }
        }
        if (line) {
            line.requested++;
            if (card.prepared)
                line.prepared++;
            if (card.supplied)
                line.supplied++;
            line.difference = line.bins - line.requested;
        }
        return {
            ...card,
            station: line?.station ?? card.station,
            code: line?.code ?? card.code,
            matched: line?.assignment ?? null,
            reason: line ? (card.assignment ? "Station part" : "Station + part") : reason,
        };
    });
    return { lines, cards: details, unmatched: details.filter((c) => !c.matched).length };
}
