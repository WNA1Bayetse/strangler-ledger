import { newId, nowIso } from "../../domain/canonical.js";
import type { OutboxEvent, OutboxStatus } from "../../domain/types.js";
import type { SqlExecutor } from "../../infrastructure/db/types.js";

function mapOutboxRow(row: Record<string, unknown>): OutboxEvent {
  return {
    id: String(row.id),
    aggregateType: String(row.aggregate_type),
    aggregateId: String(row.aggregate_id),
    eventType: String(row.event_type),
    tenantId: String(row.tenant_id),
    payload:
      typeof row.payload_json === "string"
        ? (JSON.parse(row.payload_json) as Record<string, unknown>)
        : ((row.payload_json as Record<string, unknown>) ?? {}),
    status: String(row.status) as OutboxStatus,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    nextAttemptAt:
      row.next_attempt_at instanceof Date ? row.next_attempt_at.toISOString() : String(row.next_attempt_at),
    leasedBy: row.leased_by ? String(row.leased_by) : null,
    leaseExpiresAt: row.lease_expires_at
      ? row.lease_expires_at instanceof Date
        ? row.lease_expires_at.toISOString()
        : String(row.lease_expires_at)
      : null,
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    publishedAt: row.published_at
      ? row.published_at instanceof Date
        ? row.published_at.toISOString()
        : String(row.published_at)
      : null,
  };
}

export class OutboxService {
  async enqueue(
    tx: SqlExecutor,
    input: {
      aggregateType: string;
      aggregateId: string;
      eventType: string;
      tenantId: string;
      payload: Record<string, unknown>;
      maxAttempts?: number;
    },
  ): Promise<OutboxEvent> {
    const id = newId("evt");
    const now = nowIso();
    await tx.execute(
      `INSERT INTO outbox_events (
        id, aggregate_type, aggregate_id, event_type, tenant_id, payload_json,
        status, attempts, max_attempts, next_attempt_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?, ?)`,
      [
        id,
        input.aggregateType,
        input.aggregateId,
        input.eventType,
        input.tenantId,
        JSON.stringify(input.payload),
        input.maxAttempts ?? 5,
        now,
        now,
      ],
    );
    const row = await tx.queryOne<Record<string, unknown>>(
      "SELECT * FROM outbox_events WHERE id = ?",
      [id],
    );
    return mapOutboxRow(row!);
  }

  /**
   * Atomically claims pending or lease-expired outbox events.
   * Uses `FOR UPDATE SKIP LOCKED` on PostgreSQL for multi-worker concurrency.
   */
  async claimBatch(
    tx: SqlExecutor,
    workerId: string,
    batchSize = 20,
    leaseSeconds = 30,
  ): Promise<OutboxEvent[]> {
    const now = nowIso();
    const leaseExpiresAt = new Date(Date.now() + leaseSeconds * 1000).toISOString();

    const selectSql =
      tx.dialect === "postgres"
        ? `SELECT id FROM outbox_events
           WHERE (status = 'PENDING' AND next_attempt_at <= ?)
              OR (status = 'LEASED' AND lease_expires_at <= ?)
           ORDER BY created_at ASC
           LIMIT ?
           FOR UPDATE SKIP LOCKED`
        : `SELECT id FROM outbox_events
           WHERE (status = 'PENDING' AND next_attempt_at <= ?)
              OR (status = 'LEASED' AND lease_expires_at <= ?)
           ORDER BY created_at ASC
           LIMIT ?`;

    const candidates = await tx.query<{ id: string }>(selectSql, [now, now, batchSize]);
    const claimed: OutboxEvent[] = [];

    for (const c of candidates) {
      await tx.execute(
        `UPDATE outbox_events
         SET status = 'LEASED', leased_by = ?, lease_expires_at = ?, attempts = attempts + 1
         WHERE id = ?`,
        [workerId, leaseExpiresAt, c.id],
      );
      const row = await tx.queryOne<Record<string, unknown>>(
        "SELECT * FROM outbox_events WHERE id = ?",
        [c.id],
      );
      if (row) claimed.push(mapOutboxRow(row));
    }

    return claimed;
  }

  async markPublished(tx: SqlExecutor, eventId: string): Promise<void> {
    await tx.execute(
      `UPDATE outbox_events
       SET status = 'PUBLISHED', published_at = ?, leased_by = NULL, lease_expires_at = NULL, last_error = NULL
       WHERE id = ?`,
      [nowIso(), eventId],
    );
  }

  async markFailed(tx: SqlExecutor, event: OutboxEvent, errorMessage: string): Promise<OutboxStatus> {
    const truncated = errorMessage.slice(0, 1000);
    if (event.attempts >= event.maxAttempts) {
      await tx.execute(
        `UPDATE outbox_events
         SET status = 'DEAD_LETTER', leased_by = NULL, lease_expires_at = NULL, last_error = ?
         WHERE id = ?`,
        [truncated, event.id],
      );
      return "DEAD_LETTER";
    }
    const backoffSeconds = Math.min(2 ** event.attempts, 300);
    const nextAttemptAt = new Date(Date.now() + backoffSeconds * 1000).toISOString();
    await tx.execute(
      `UPDATE outbox_events
       SET status = 'PENDING', next_attempt_at = ?, leased_by = NULL, lease_expires_at = NULL, last_error = ?
       WHERE id = ?`,
      [nextAttemptAt, truncated, event.id],
    );
    return "PENDING";
  }

  async replayDeadLetter(tx: SqlExecutor, eventId: string): Promise<boolean> {
    const res = await tx.execute(
      `UPDATE outbox_events
       SET status = 'PENDING', attempts = 0, next_attempt_at = ?, last_error = NULL
       WHERE id = ? AND status = 'DEAD_LETTER'`,
      [nowIso(), eventId],
    );
    return res.rowCount > 0;
  }

  /**
   * Consumer-side idempotency guard: returns true if this consumer has NOT yet
   * processed `eventId` and atomically records it as claimed.
   */
  async markConsumerProcessed(
    tx: SqlExecutor,
    consumerName: string,
    eventId: string,
  ): Promise<boolean> {
    const sql =
      tx.dialect === "postgres"
        ? "INSERT INTO processed_events (consumer_name, event_id, processed_at) VALUES (?, ?, ?) ON CONFLICT (consumer_name, event_id) DO NOTHING"
        : "INSERT OR IGNORE INTO processed_events (consumer_name, event_id, processed_at) VALUES (?, ?, ?)";
    const res = await tx.execute(sql, [consumerName, eventId, nowIso()]);
    return res.rowCount > 0;
  }

  async listEvents(tx: SqlExecutor, limit = 50): Promise<OutboxEvent[]> {
    const rows = await tx.query<Record<string, unknown>>(
      "SELECT * FROM outbox_events ORDER BY created_at DESC LIMIT ?",
      [Math.min(Math.max(limit, 1), 200)],
    );
    return rows.map(mapOutboxRow);
  }
}
