import { hashRequestPayload, nowIso } from "../../domain/canonical.js";
import { ConflictError, ValidationError } from "../../domain/errors.js";
import type { SqlExecutor } from "../../infrastructure/db/types.js";

export interface IdempotentResult<T> {
  replayed: boolean;
  statusCode: number;
  body: T;
}

export function assertIdempotencyKey(raw: string | undefined): string {
  const key = raw?.trim() ?? "";
  if (key.length < 8 || key.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(key)) {
    throw new ValidationError(
      "Header 'Idempotency-Key' is required (8-128 chars, alphanumeric plus . _ : -)",
    );
  }
  return key;
}

/**
 * Executes an idempotent operation inside the caller's ACID transaction.
 * Guarantees retries with the same key & payload replay the exact committed response,
 * while reusing a key with a mutated payload fails loudly with 409 Conflict.
 */
export async function executeIdempotent<T>(
  tx: SqlExecutor,
  params: {
    tenantId: string;
    endpoint: string;
    idempotencyKey: string;
    requestBody: unknown;
  },
  operation: () => Promise<{ statusCode: number; body: T }>,
): Promise<IdempotentResult<T>> {
  const key = assertIdempotencyKey(params.idempotencyKey);
  const requestHash = hashRequestPayload(params.requestBody);
  const now = nowIso();

  const existing = await tx.queryOne<Record<string, unknown>>(
    `SELECT * FROM idempotency_keys
     WHERE tenant_id = ? AND endpoint = ? AND idempotency_key = ?`,
    [params.tenantId, params.endpoint, key],
  );

  if (existing) {
    if (String(existing.request_hash) !== requestHash) {
      throw new ConflictError(
        "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH",
        `Idempotency-Key '${key}' was already used with a different request payload`,
      );
    }
    if (String(existing.status) === "IN_PROGRESS") {
      throw new ConflictError(
        "IDEMPOTENCY_REQUEST_IN_FLIGHT",
        `A request with Idempotency-Key '${key}' is already in progress; retry with backoff`,
      );
    }
    const body =
      typeof existing.response_body_json === "string"
        ? (JSON.parse(existing.response_body_json) as T)
        : (existing.response_body_json as T);
    return {
      replayed: true,
      statusCode: Number(existing.response_status ?? 200),
      body,
    };
  }

  try {
    await tx.execute(
      `INSERT INTO idempotency_keys (
        tenant_id, endpoint, idempotency_key, request_hash, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'IN_PROGRESS', ?, ?)`,
      [params.tenantId, params.endpoint, key, requestHash, now, now],
    );
  } catch (err) {
    const msg = (err as Error).message ?? "";
    if (msg.includes("UNIQUE") || msg.includes("duplicate key")) {
      throw new ConflictError(
        "IDEMPOTENCY_REQUEST_IN_FLIGHT",
        `Concurrent request detected for Idempotency-Key '${key}'; retry shortly`,
      );
    }
    throw err;
  }

  const outcome = await operation();
  const serialized = JSON.stringify(outcome.body);
  await tx.execute(
    `UPDATE idempotency_keys
     SET status = 'COMPLETED', response_status = ?, response_body_json = ?, updated_at = ?
     WHERE tenant_id = ? AND endpoint = ? AND idempotency_key = ?`,
    [outcome.statusCode, serialized, nowIso(), params.tenantId, params.endpoint, key],
  );

  return {
    replayed: false,
    statusCode: outcome.statusCode,
    body: outcome.body,
  };
}
