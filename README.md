# PSA Preparation Service

This standalone background application prepares Excel files on the server's local disk. It checks the PSA directory immediately at startup and at the top of every hour in India. The midnight check reconciles the previous calendar day. Only the existing E-Kanban application can send logistics orders. This service has no web server, order actions or E-Kanban migrations.

## Try it locally

Use Node.js 24 on Linux. The service uses the built-in SQLite module, available without a flag from Node.js 22.13. Compiled JavaScript and production dependencies are included in the release ZIP. Extract the full folder on local disk and run these commands from inside it.

```bash
node --version
node dist/demo.js
```

The demo uses generated production scans and example parts. It reads no server settings and connects to no database or mount. Open the printed folder under `demo-output/example-*/local/`. Run it again to get an independent example.

| IST example | What to look for |
| --- | --- |
| 24 December, 08:00 | The Original workbook contains all 100 planned engines. |
| 25 December, 00:00 | The 24 December Preparation workbook now contains 80 confirmed engines. The Opening workbook for 25 December lists 20 pending engines and their estimated parts. |
| 26 December, 00:00 | The 25 December Preparation workbook includes the 20 engines scanned on the 25th, even though their PSA was uploaded on the 24th. |
| 26 December, 15:00 | Two new files dated 13:57:58 and 14:00:54 have separate working plans. |

## Install on the E-Kanban server

1. Extract to a **local** folder such as `/opt/psa-preparation` owned by the service user. Keep it outside the mounts and outside any E-Kanban Excel import folder. The account needs read access to the two input directories and write access to this new application directory. Read-only input mounts are suitable.
2. From that folder, make a private configuration file. Preserve an existing configuration on upgrades.

```bash
cp -n .env.example .env
chmod 600 .env
```

3. Edit `.env` locally. Enter the actual E-Kanban PostgreSQL host, database, port, dedicated reader login and password. Quote passwords containing spaces or a # character. The service requests read-only transactions. Give the login SELECT only on the six tables below, plus database connection and schema access. If TLS is required, use `DB_SSL=true` and the appropriate trusted CA. If connecting through PgBouncer transaction pooling, set `DB_PGBOUNCER=true` to run queries inside explicit `BEGIN READ ONLY` transactions instead of startup options. Operating system environment variables take precedence over .env values.
4. Confirm the two input paths and **decide the first date before starting**. The default imports all available PSA history. Set `PSA_GD_FROM` to an inclusive IST timestamp such as `20261224000000` to limit the first import. Include earlier plans that may still be in production. Lowering or clearing `PSA_GD_FROM` later automatically invalidates cached input-file signatures so historical scans are re-ingested. Historical imports use the mapping available when each file is first accepted. A large scan archive can take time on the first check. Optional settings: `SCAN_SKIP_INVALID_ROWS=true` skips malformed scan rows (logged as warnings) instead of blocking day close, and `CARRY_FORWARD_MODE=all_open` retains multi-day unscanned engines on subsequent Opening sheets (default `previous_day`).
5. Run the connection check, then one real processing cycle. Review `local/status.json` and compare the workbooks with a known shift before enabling unattended operation.

```bash
node dist/main.js --check
node dist/main.js --once
```

The check tests directory access, parses one PSA and one production CSV, checks part mappings and read-only database access, and writes a small local connection receipt. It creates no plans. The one-time run imports all eligible files and closes past days. A non-zero exit indicates issues to review.

6. For continuous operation, start one process. With PM2 already available, run the following from the application folder.

```bash
pm2 start ecosystem.config.cjs
pm2 logs psa-preparation --lines 30
```

Use `pm2 save` if this server uses PM2 startup restoration. To run in the foreground without PM2 use `node dist/main.js` instead. The process handles hourly scheduling internally. It catches up on missed plan and scan dates after a restart. A second worker using the same local state is blocked.

## Data sources

| Setting or table | Use |
| --- | --- |
| PSA_GD_DIR | Defaults to `/mnt/psa_sequence`. Use the exact folder containing the GD files. If GD is a subdirectory, set `/mnt/psa_sequence/GD`. |
| CSV_WATCH_FOLDER_GD | Use the same production scan folder as the E-Kanban GD watcher. Its code default is `/mnt/network_share`. Check the value on the server. |
| public.products, public.product_part_exceptions | Match the engine variant to applicable parts for the plant. GD uses plant ID 1. |
| public.parts, public.station_parts, public.stations | Part details, station, process, preparation and supply locations, units per engine and units per bin. |
| public.kanban_requests | Compare real card requests, acknowledgements and fulfilments at daily close. Includes manual requests. |

Both directories are read directly, without recursion. The service never writes to either directory. The supplied sample covers GD. A second plant is disabled by default. When `/mnt/psa_sequence` contains `GD` and `TNGA` subfolders, set `PSA_GD_DIR=/mnt/psa_sequence/GD` and `PSA_TNGA_DIR=/mnt/psa_sequence/TNGA`. Both plants may share the same production scan folder (`CSV_WATCH_FOLDER_GD` and `CSV_WATCH_FOLDER_TNGA`); scan rows are filtered by plant code. Enable TNGA only after verifying its plant ID 2 and code format against real input.

**PSA format.** For example, `20261226135758_Sequence list create.csv` starts at 13:57:58 IST. Future files wait until that time. The 14-digit timestamp is the plan ID within a plant. Every distinct timestamp creates a plan, even if another file has identical content. The service accepts space-padded codes, rows, delimited fields or a SEQUENCE DATA column. For `1052632GD425011531010` it reads variant 425, preserving the entire code to identify the engine. It expects seven digits, the plant name, three variant digits and nine more digits. Duplicate codes in a single PSA, invalid rows or missing part mappings cause that PSA to be retried. Publish corrections as a new timestamp. A changed file under an accepted timestamp is flagged and its original retained.

**Production format.** The production CSV must carry the same full sequence identifier as the PSA. Confirm this on the actual server. Extra columns are accepted.

```csv
SEQUENCE DATA,DATE,TIME
1052632GD425011531010,24-12-2026,23:59:59
1052642GD425011531010,25-12-2026,05:30
```

Dates can be day-month-year or year-month-day with four-digit years and slash or dash separators. Times may include seconds and milliseconds. Inputs are UTF-8 CSVs up to 64 MiB each. Finish writing files before publishing their final names, ideally by rename. The worker checks size and timestamps across a short settling period and during the read.

## How reconciliation works

- The original plan freezes the parts and quantities read at import. For each station part, sum engines per variant times consumption per engine, then round up total units divided by bin quantity. No current stock is deducted.
- Each full sequence code must uniquely identify one engine per plant over the retained history. Its first eligible production scan counts once. The service matches the latest PSA containing that code whose filename timestamp is at or before the scan. A newer PSA for unrelated engines leaves the earlier engine eligible. Exact scan copies collapse. Later repeated scans and unmatched scans appear in the audit. Variant alone is insufficient for identification.
- At 00:00 IST the service closes the interval from the preceding midnight inclusive to this midnight exclusive. A 05:30 scan belongs to that calendar date even before the next PSA. The working report is recalculated from the variants actually scanned. Zero matches produce a report with zero confirmed engines. Review exceptions before interpreting zero as a stopped line.
- Each day uses one consolidated card comparison. A card is a bin request, so engine counts come exclusively from production scans. The service uses request time for the day, and counts acknowledgements and fulfilments recorded before that day's end. Cards match by station part key, or an unambiguous station and part pair for older cards. Other cards remain visible in the audit. Daily bin totals round once per station part across files. Adding rounded per-file bins can overstate the day.
- A new late scan can automatically correct an earlier report. Accepted scans are retained as an append-only history. Removing or editing an already accepted scan at the source does not retract it. Investigate erroneous source events with the data owner before rebuilding a separate history.

## Where the files go

All paths are relative to the installed application. The service never places output under the PSA mount.

| Local path | Contents |
| --- | --- |
| local/Originals/GD/ | Unchanged planned workbooks, source fingerprint, sequence, variant mix, iteration and parts. |
| local/Preparation/GD/YYYY-MM-DD/ | One working workbook per PSA. It starts as the plan and the same path is updated at close. Later production from an older PSA uses its original timestamp under the later production date. |
| local/Daily/GD/ | Consolidated preparation list for confirmed engines only, with card counts. Use this for daily totals. |
| local/CarryForward/GD/ | Next morning's opening snapshot of the previous day's unscanned plan entries and estimated parts. These estimates never count as production. |
| local/Audit/GD/ | Daily reconciliation, card ledger and scan exceptions. For weekly audit, review these files together with Originals and Daily for the seven dates. |
| local/.state/ | Local SQLite snapshots, file signatures, scan events, closing history and worker lock. Preserve with the reports. |
| local/status.json | Last check time, next scheduled check, imported counts, closed days and problems. |

## Operation and recovery

A failed connection or missing scan source defers closing. The next hourly run retries. An unreadable or malformed scan CSV also blocks close until it is corrected. Valid PSA files can still generate plans when the scan source is unavailable. Inspect the status file for rejected PSAs and the audit for any unassigned scans. Files are replaced individually by temporary-file rename. The day is marked complete only after all outputs succeed. If interrupted, let the next run finish before comparing reports.

The service detects new and changed inputs using path, size and file timestamps. Keep the sources available until a successful check. A silent pause in the scan feed cannot be distinguished from zero production using files alone. Check the scan feed when counts are unexpectedly low.

For a delayed database card update or a missing report, stop the scheduled process and rerun a past IST date. The command also checks new files and catches up other pending dates.

```bash
pm2 stop psa-preparation
node dist/main.js --reconcile 2026-12-24
pm2 start psa-preparation
```

Back up the whole `local/` directory with the process stopped, including its hidden state. Keep settings and state on upgrades. Keep credentials private and limit workbook access to approved staff. No automatic deletion is configured.

## For developers

The release includes TypeScript sources, prebuilt JavaScript, a dependency lock file and automated tests. Use `npm test` to test the bundled build. For changes, run `npm ci` with registry access to install development tools, then `npm run build` and `npm test`.

| Module | Responsibility |
| --- | --- |
| src/main.ts | CLI, read-only configuration, startup and IST hourly timer |
| src/service.ts | File discovery, stable reading, draft creation, retries and closing |
| src/model.ts, src/daily.ts | PSA and production parsing, variant demand, rounding and comparison |
| src/ekanban.ts | PostgreSQL SELECT queries |
| src/store.ts | Local SQL history, scan assignment and dates to recalculate |
| src/local.ts, src/excel.ts | Local file safeguards, workbook layouts and atomic file replacement |
| src/demo.ts | Independent sample run with synthetic readers |
