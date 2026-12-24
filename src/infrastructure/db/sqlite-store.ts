import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { nowIso } from "../../domain/canonical.js";
import type { DatabaseClient, SqlExecutor, SqlParam } from "./types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCHEMA_PATH = resolve(__dirname, "../../../migrations/sqlite/001_schema.sql");

function toSqliteParams(params: readonly SqlParam[]): SQLInputValue[] {
  return params.map((p) => {
    if (typeof p === "boolean") return p ? 1 : 0;
    if (typeof p === "bigint") return p.toString();
    return p;
  });
}

class SqliteExecutor implements SqlExecutor {
  public readonly dialect = "sqlite" as const;

  constructor(protected readonly db: DatabaseSync) {}

  async query<T = Record<string, unknown>>(
    sql: string,
    params: readonly SqlParam[] = [],
  ): Promise<T[]> {
    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...toSqliteParams(params));
    return rows.map((row) => ({ ...(row as Record<string, unknown>) }) as T);
  }

  async queryOne<T = Record<string, unknown>>(
    sql: string,
    params: readonly SqlParam[] = [],
  ): Promise<T | null> {
    const stmt = this.db.prepare(sql);
    const row = stmt.get(...toSqliteParams(params));
    if (!row) return null;
    return { ...(row as Record<string, unknown>) } as T;
  }

  async execute(
    sql: string,
    params: readonly SqlParam[] = [],
  ): Promise<{ rowCount: number }> {
    const stmt = this.db.prepare(sql);
    const result = stmt.run(...toSqliteParams(params));
    return { rowCount: Number(result.changes ?? 0) };
  }
}

/**
 * ACID SQLite adapter backed by Node 24's built-in `node:sqlite`.
 * Intended for zero-dependency local dev & fast CI feedback; PostgreSQL 16+
 * remains the authoritative production & concurrency-test database (ADR-0005).
 */
export class SqliteDatabaseClient extends SqliteExecutor implements DatabaseClient {
  private txTail: Promise<void> = Promise.resolve();

  constructor(
    dbPath: string,
    private readonly schemaPath: string = DEFAULT_SCHEMA_PATH,
  ) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(resolve(dbPath)), { recursive: true });
    }
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA foreign_keys = ON;");
    super(db);
  }

  async migrate(): Promise<void> {
    const sql = readFileSync(this.schemaPath, "utf8");
    this.db.exec(sql);
    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)",
    );
    stmt.run("001_sqlite_mirror", nowIso());
  }

  /**
   * Serializes top-level transactions over the single SQLite connection using a FIFO
   * async mutex so concurrent `Promise.all` callers never interleave into each other's
   * BEGIN IMMEDIATE / COMMIT boundary or cause double-spend races.
   */
  async withTransaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const prev = this.txTail;
    let release!: () => void;
    this.txTail = new Promise<void>((resolve) => {
      release = resolve;
    });

    await prev;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const result = await fn(this);
        this.db.exec("COMMIT");
        return result;
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // ignore rollback error when already rolled back
        }
        throw err;
      }
    } finally {
      release();
    }
  }

  async ping(): Promise<boolean> {
    const row = await this.queryOne<{ ok: number }>("SELECT 1 AS ok");
    return row?.ok === 1;
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
