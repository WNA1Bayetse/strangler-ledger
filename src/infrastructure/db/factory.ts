import { PostgresDatabaseClient } from "./postgres-store.js";
import { SqliteDatabaseClient } from "./sqlite-store.js";
import type { DatabaseClient } from "./types.js";

export interface DbConfig {
  driver?: "sqlite" | "postgres";
  sqlitePath?: string;
  databaseUrl?: string;
}

export function createDatabaseClient(config: DbConfig = {}): DatabaseClient {
  const driver =
    config.driver ??
    (process.env.DB_DRIVER === "postgres" || process.env.DATABASE_URL?.startsWith("postgres")
      ? "postgres"
      : "sqlite");

  if (driver === "postgres") {
    const url = config.databaseUrl ?? process.env.DATABASE_URL;
    if (!url) {
      throw new Error("DATABASE_URL is required when DB_DRIVER=postgres");
    }
    return new PostgresDatabaseClient(url);
  }

  const sqlitePath = config.sqlitePath ?? process.env.SQLITE_PATH ?? "./data/strangler-ledger.sqlite";
  return new SqliteDatabaseClient(sqlitePath);
}
