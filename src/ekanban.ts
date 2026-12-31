import { Pool, PoolConfig, QueryResult, QueryResultRow } from "pg";
import { buildPlan, Card, Engine, Rule, Plan } from "./model";
type Db = { query<R extends QueryResultRow = any>(text: string, values?: any[]): Promise<QueryResult<R>> };
export interface KanbanReader {
  master(plant: number, engines: Engine[]): Promise<Plan>;
  cards(plant: number, from: Date, until: Date): Promise<Card[]>;
}
export interface PostgresReaderOptions {
  pgBouncer?: boolean;
}

// This application's only access to the production DB. All statements are SELECTs.
// The connection also requests read-only transactions on the PostgreSQL server.
// When pgBouncer=true (transaction pooling), startup options are omitted and each
// query runs inside an explicit BEGIN READ ONLY transaction.
export class PostgresReader implements KanbanReader {
  private readonly pool: Pool;
  private readonly pgBouncer: boolean;
  constructor(config: PoolConfig, opts: PostgresReaderOptions = {}) {
    this.pgBouncer = Boolean(opts.pgBouncer);
    this.pool = new Pool({
      ...config,
      application_name: "psa-preparation",
      max: 2,
      connectionTimeoutMillis: 12000,
      idleTimeoutMillis: 10000,
      ...(this.pgBouncer
        ? {}
        : { options: "-c default_transaction_read_only=on -c statement_timeout=90000" }),
    });
    this.pool.on("error", (e) => console.error("Idle E-Kanban connection", e.message));
  }
  private async withDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    if (!this.pgBouncer) return fn(this.pool);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SET LOCAL statement_timeout = 90000");
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
  async check(plant = 1) {
    await this.withDb(async (db) => {
      const settings = await db.query("SELECT current_setting('transaction_read_only') AS ro");
      if (settings.rows[0].ro !== "on") throw Error("A read-only PostgreSQL connection is required.");
      await db.query(
        "SELECT 1 FROM public.products,public.product_part_exceptions,public.parts,public.station_parts,public.stations,public.kanban_requests LIMIT 0",
      );
      await readCards(db, plant, new Date(0), new Date(0));
    });
  }
  master(plant: number, engines: Engine[]) {
    return this.withDb((db) => master(db, plant, engines));
  }
  cards(plant: number, from: Date, until: Date) {
    return this.withDb((db) => readCards(db, plant, from, until));
  }
  close() {
    return this.pool.end();
  }
}

// Keep missing assignments in the result so that buildPlan() can distinguish
// Rank Parts (no station_parts row) from genuinely incomplete mappings.
async function master(db: Db, plant: number, engines: Engine[]) {
  const variants = Array.from(new Set(engines.map((e) => e.variant)));
  const { rows } = await db.query<Rule>(
    `
    SELECT pr.variant, sp.id AS assignment, s.id AS "stationId", s.name AS station,
           p.id AS "partKey", COALESCE(NULLIF(p.part_id,''),p.part_number) AS code,
           p.name AS part, coalesce(sp.process,'') AS process,
           coalesce(sp."prep-location",'') AS prep, coalesce(sp."supply-location",'') AS supply,
           sp.consumption_per_product AS consumption, sp.bin_quantity AS "binSize"
    FROM public.products pr
    JOIN public.product_part_exceptions x ON x.product_id=pr.id AND x.plant_id=$1
    LEFT JOIN public.parts p ON p.id=x.part_id AND p.plant_id=$1
    LEFT JOIN public.station_parts sp ON sp.part_id=p.id AND sp.plant_id=$1
    LEFT JOIN public.stations s ON s.id=sp.station_id AND s.plant_id=$1
    WHERE pr.plant_id=$1 AND pr.variant=ANY($2::text[])`,
    [plant, variants],
  );
  return buildPlan(engines, rows);
}

// One row per real request. Each request belongs to one IST calendar day.
// Status timestamps are clipped at the cutoff, even if processing a historical file.
async function readCards(db: Db, plant: number, from: Date, until: Date): Promise<Card[]> {
  const { rows } = await db.query(
    `
    SELECT k.id, k.station_parts_id AS assignment, coalesce(sp.station_id,k.station_id) AS "stationId",
           coalesce(sp.part_id,k.part_id) AS "partKey", COALESCE(NULLIF(p.part_id,''),p.part_number) AS code,
           s.name AS station, k.requested_at AS requested,
           CASE WHEN k.acknowledged_at < $3 THEN k.acknowledged_at END AS prepared,
           CASE WHEN k.fulfilled_at < $3 THEN k.fulfilled_at END AS supplied,
           CASE WHEN k.station_parts_id IS NULL AND k.station_id IS NOT NULL THEN
             (SELECT count(*)::int FROM public.station_parts a WHERE a.plant_id=$1
              AND a.station_id=k.station_id AND a.part_id=k.part_id)
           ELSE 0 END AS "legacyCount"
    FROM public.kanban_requests k
    LEFT JOIN public.station_parts sp ON sp.id=k.station_parts_id AND sp.plant_id=$1
    LEFT JOIN public.parts p ON p.id=coalesce(sp.part_id,k.part_id) AND p.plant_id=$1
    LEFT JOIN public.stations s ON s.id=coalesce(sp.station_id,k.station_id) AND s.plant_id=$1
    WHERE k.plant_id=$1 AND k.requested_at >= $2 AND k.requested_at < $3
    ORDER BY k.requested_at,k.id`,
    [plant, from, until],
  );
  return rows.map((c) => ({
    ...c,
    requested: c.requested.toISOString(),
    prepared: c.prepared?.toISOString() ?? null,
    supplied: c.supplied?.toISOString() ?? null,
  }));
}
