export type DbDialect = "postgres" | "sqlite";

export type SqlParam = string | number | bigint | boolean | null;

export interface SqlExecutor {
  readonly dialect: DbDialect;
  query<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): Promise<T[]>;
  queryOne<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): Promise<T | null>;
  execute(sql: string, params?: readonly SqlParam[]): Promise<{ rowCount: number }>;
}

export interface DatabaseClient extends SqlExecutor {
  migrate(): Promise<void>;
  withTransaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

/**
 * Converts positional `?` placeholders (outside single-quoted SQL literals)
 * into PostgreSQL `$1, $2, ...` placeholders.
 */
export function toPostgresPlaceholders(sql: string): string {
  let result = "";
  let index = 0;
  let inSingleQuote = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    if (ch === "'") {
      result += ch;
      if (inSingleQuote && sql[i + 1] === "'") {
        result += "'";
        i++;
      } else {
        inSingleQuote = !inSingleQuote;
      }
      continue;
    }
    if (ch === "?" && !inSingleQuote) {
      index += 1;
      result += `$${index}`;
    } else {
      result += ch;
    }
  }
  return result;
}
