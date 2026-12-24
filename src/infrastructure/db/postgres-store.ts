import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { toPostgresPlaceholders, type DatabaseClient, type SqlExecutor, type SqlParam } from "./types.js";

const { Pool } = pg;
const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_MIGRATIONS_DIR = resolve(__dirname, "../../../migrations/postgres");

function toPgParams(params: readonly SqlParam[]): (string | number | boolean | null)[] {
  return params.map((p) => (typeof p === "bigint" ? p.toString() : p));
}

class PostgresExecutor implements SqlExecutor {
  public readonly dialect = "postgres" as const;

  constructor(private readonly client: pg.Pool | pg.PoolClient) {}

  async query<T = Record<string, unknown>>(
    sql: string,
    params: readonly SqlParam[] = [],
  ): Promise<T[]> {
    const pgSql = toPostgresPlaceholders(sql);
    const res = await this.client.query(pgSql, toPgParams(params));
    return res.rows as T[];
  }

  async queryOne<T = Record<string, unknown>>(
    sql: string,
    params: readonly SqlParam[] = [],
  ): Promise<T | null> {
    const rows = await this.query<T>(sql, params);
    return rows[0] ?? null;
  }

  async execute(
    sql: string,
    params: readonly SqlParam[] = [],
  ): Promise<{ rowCount: number }> {
    const pgSql = toPostgresPlaceholders(sql);
    const res = await this.client.query(pgSql, toPgParams(params));
    return { rowCount: res.rowCount ?? 0 };
  }
}

/**
 * Production PostgreSQL 16+ adapter (ADR-0005).
 * Enforces ACID transactions, append-only triggers, deferred double-entry
 * balance checks, and `FOR UPDATE SKIP LOCKED` outbox leasing.
 */
export class PostgresDatabaseClient extends PostgresExecutor implements DatabaseClient {
  private readonly pool: pg.Pool;

  constructor(
    connectionString: string,
    private readonly migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
  ) {
    const pool = new Pool({
      connectionString,
      max: Number(process.env.PG_POOL_MAX ?? 20),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      application_name: "strangler-ledger",
    });
    super(pool);
    this.pool = pool;
  }

  async migrate(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      const files = readdirSync(this.migrationsDir)
        .filter((f) => f.endsWith(".sql"))
        .sort();

      for (const file of files) {
        const applied = await client.query(
          "SELECT 1 FROM schema_migrations WHERE version = $1",
          [file],
        );
        if (applied.rowCount && applied.rowCount > 0) {
          continue;
        }
        const sql = readFileSync(resolve(this.migrationsDir, file), "utf8");
        await client.query("BEGIN");
        try {
          await client.query(sql);
          await client.query(
            "INSERT INTO schema_migrations (version) VALUES ($1)",
            [file],
          );
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK");
          throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
        }
      }
    } finally {
      client.release();
    }
  }

  async withTransaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const executor = new PostgresExecutor(client);
      const result = await fn(executor);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async ping(): Promise<boolean> {
    const row = await this.queryOne<{ ok: number }>("SELECT 1 AS ok");
    return Number(row?.ok) === 1;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
