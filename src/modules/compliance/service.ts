import { canonicalJson, newId, nowIso, sha256Hex } from "../../domain/canonical.js";
import { ConflictError, NotFoundError, ValidationError } from "../../domain/errors.js";
import type { AuditEvent, ComplianceHold } from "../../domain/types.js";
import type { SqlExecutor } from "../../infrastructure/db/types.js";
import { PiiCryptoService, redactPii } from "./crypto.js";

export interface ScreeningInput {
  tenantId: string;
  amountMinor: bigint;
  currency: string;
  counterpartyName?: string;
  description?: string;
}

export interface ScreeningResult {
  action: "ALLOW" | "HOLD";
  riskScore: number;
  ruleCode: string | null;
  reason: string | null;
}

const SANCTIONS_WATCHLIST_TERMS = ["sanctioned", "ofac_test", "shell_corp_x", "blocked_entity"];
const GENESIS_HASH = "0".repeat(64);

function mapHoldRow(row: Record<string, unknown>): ComplianceHold {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    transferId: String(row.transfer_id),
    ruleCode: String(row.rule_code),
    riskScore: Number(row.risk_score),
    reason: String(row.reason),
    status: String(row.status) as ComplianceHold["status"],
    decidedBy: row.decided_by ? String(row.decided_by) : null,
    decisionNote: row.decision_note ? String(row.decision_note) : null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    decidedAt: row.decided_at
      ? row.decided_at instanceof Date
        ? row.decided_at.toISOString()
        : String(row.decided_at)
      : null,
  };
}

function mapAuditRow(row: Record<string, unknown>): AuditEvent {
  return {
    seq: Number(row.seq),
    id: String(row.id),
    tenantId: String(row.tenant_id),
    actorId: String(row.actor_id),
    actorRole: String(row.actor_role),
    action: String(row.action),
    resourceType: String(row.resource_type),
    resourceId: String(row.resource_id),
    payloadRedacted:
      typeof row.payload_redacted_json === "string"
        ? (JSON.parse(row.payload_redacted_json) as Record<string, unknown>)
        : ((row.payload_redacted_json as Record<string, unknown>) ?? {}),
    prevHash: String(row.prev_hash),
    entryHash: String(row.entry_hash),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export class ComplianceService {
  public readonly crypto: PiiCryptoService;
  private readonly highValueThresholdMinor: bigint;

  constructor(options: { crypto?: PiiCryptoService; highValueThresholdMinor?: bigint } = {}) {
    this.crypto = options.crypto ?? new PiiCryptoService();
    this.highValueThresholdMinor =
      options.highValueThresholdMinor ?? BigInt(process.env.AML_HOLD_THRESHOLD_MINOR ?? "1000000"); // $10,000.00
  }

  /**
   * Synchronous KYC/AML checkpoint evaluated before dispatching funds to partner rails.
   */
  screenTransfer(input: ScreeningInput): ScreeningResult {
    const haystack = `${input.counterpartyName ?? ""} ${input.description ?? ""}`.toLowerCase();

    for (const term of SANCTIONS_WATCHLIST_TERMS) {
      if (haystack.includes(term)) {
        return {
          action: "HOLD",
          riskScore: 95,
          ruleCode: "AML_SANCTIONS_MATCH",
          reason: "Counterparty or memo matched simulated sanctions/PEP screening watchlist",
        };
      }
    }

    if (input.amountMinor >= this.highValueThresholdMinor) {
      return {
        action: "HOLD",
        riskScore: 72,
        ruleCode: "AML_HIGH_VALUE_THRESHOLD",
        reason: `Transfer amount (${input.amountMinor.toString()} ${input.currency} minor units) requires manual compliance sign-off`,
      };
    }

    // Structuring heuristic: repeated amounts just below threshold (e.g. $9,500–$9,999.99)
    const structuringFloor = (this.highValueThresholdMinor * 95n) / 100n;
    if (input.amountMinor >= structuringFloor && input.amountMinor < this.highValueThresholdMinor) {
      return {
        action: "HOLD",
        riskScore: 68,
        ruleCode: "AML_STRUCTURING_HEURISTIC",
        reason: "Transfer amount sits in the 95%-99.9% threshold band (potential structuring pattern)",
      };
    }

    return {
      action: "ALLOW",
      riskScore: 10,
      ruleCode: null,
      reason: null,
    };
  }

  async createHold(
    tx: SqlExecutor,
    input: {
      tenantId: string;
      transferId: string;
      ruleCode: string;
      riskScore: number;
      reason: string;
    },
  ): Promise<ComplianceHold> {
    const id = newId("hold");
    const createdAt = nowIso();
    await tx.execute(
      `INSERT INTO compliance_holds (
        id, tenant_id, transfer_id, rule_code, risk_score, reason, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'OPEN', ?)`,
      [id, input.tenantId, input.transferId, input.ruleCode, input.riskScore, input.reason, createdAt],
    );
    return this.getHoldById(tx, id);
  }

  async getHoldById(tx: SqlExecutor, holdId: string): Promise<ComplianceHold> {
    const row = await tx.queryOne<Record<string, unknown>>(
      "SELECT * FROM compliance_holds WHERE id = ?",
      [holdId],
    );
    if (!row) throw new NotFoundError("HOLD_NOT_FOUND", `Compliance hold '${holdId}' not found`);
    return mapHoldRow(row);
  }

  async listHolds(tx: SqlExecutor, tenantId: string | null, status?: string): Promise<ComplianceHold[]> {
    if (tenantId && status) {
      const rows = await tx.query<Record<string, unknown>>(
        "SELECT * FROM compliance_holds WHERE tenant_id = ? AND status = ? ORDER BY created_at DESC",
        [tenantId, status],
      );
      return rows.map(mapHoldRow);
    }
    if (tenantId) {
      const rows = await tx.query<Record<string, unknown>>(
        "SELECT * FROM compliance_holds WHERE tenant_id = ? ORDER BY created_at DESC",
        [tenantId],
      );
      return rows.map(mapHoldRow);
    }
    if (status) {
      const rows = await tx.query<Record<string, unknown>>(
        "SELECT * FROM compliance_holds WHERE status = ? ORDER BY created_at DESC",
        [status],
      );
      return rows.map(mapHoldRow);
    }
    const rows = await tx.query<Record<string, unknown>>(
      "SELECT * FROM compliance_holds ORDER BY created_at DESC",
    );
    return rows.map(mapHoldRow);
  }

  async resolveHold(
    tx: SqlExecutor,
    holdId: string,
    decision: "APPROVED" | "REJECTED",
    actorId: string,
    note: string,
  ): Promise<ComplianceHold> {
    if (!note.trim()) {
      throw new ValidationError("Decision note is required for auditability");
    }
    const hold = await this.getHoldById(tx, holdId);
    if (hold.status !== "OPEN") {
      throw new ConflictError("HOLD_ALREADY_DECIDED", `Compliance hold '${holdId}' is already ${hold.status}`);
    }
    await tx.execute(
      `UPDATE compliance_holds
       SET status = ?, decided_by = ?, decision_note = ?, decided_at = ?
       WHERE id = ?`,
      [decision, actorId, note.trim(), nowIso(), holdId],
    );
    return this.getHoldById(tx, holdId);
  }

  async storeEncryptedPii(
    tx: SqlExecutor,
    input: {
      tenantId: string;
      subjectType: string;
      subjectId: string;
      fieldName: string;
      plaintext: string;
    },
  ): Promise<{ id: string; keyId: string; blindIndexHex: string }> {
    const env = this.crypto.encrypt(input.plaintext);
    const blindIndexHex = this.crypto.blindIndex(input.plaintext);
    const id = newId("pii");
    const createdAt = nowIso();

    const sql =
      tx.dialect === "postgres"
        ? `INSERT INTO pii_records (
            id, tenant_id, subject_type, subject_id, field_name, key_id,
            ciphertext_b64, iv_b64, auth_tag_b64, blind_index_hex, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (tenant_id, subject_type, subject_id, field_name)
          DO UPDATE SET key_id = EXCLUDED.key_id, ciphertext_b64 = EXCLUDED.ciphertext_b64,
            iv_b64 = EXCLUDED.iv_b64, auth_tag_b64 = EXCLUDED.auth_tag_b64,
            blind_index_hex = EXCLUDED.blind_index_hex`
        : `INSERT OR REPLACE INTO pii_records (
            id, tenant_id, subject_type, subject_id, field_name, key_id,
            ciphertext_b64, iv_b64, auth_tag_b64, blind_index_hex, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

    await tx.execute(sql, [
      id,
      input.tenantId,
      input.subjectType,
      input.subjectId,
      input.fieldName,
      env.keyId,
      env.ciphertextB64,
      env.ivB64,
      env.authTagB64,
      blindIndexHex,
      createdAt,
    ]);

    return { id, keyId: env.keyId, blindIndexHex };
  }

  private computeAuditHash(prevHash: string, event: {
    id: string;
    tenantId: string;
    actorId: string;
    actorRole: string;
    action: string;
    resourceType: string;
    resourceId: string;
    payloadRedacted: Record<string, unknown>;
    createdAt: string;
  }): string {
    return sha256Hex(`${prevHash}|${canonicalJson(event)}`);
  }

  /**
   * Appends a redacted, SHA-256 hash-chained audit record.
   */
  async recordAudit(
    tx: SqlExecutor,
    input: {
      tenantId: string;
      actorId: string;
      actorRole: string;
      action: string;
      resourceType: string;
      resourceId: string;
      payload: Record<string, unknown>;
    },
  ): Promise<AuditEvent> {
    const latest = await tx.queryOne<{ entry_hash: string }>(
      "SELECT entry_hash FROM audit_events ORDER BY seq DESC LIMIT 1",
    );
    const prevHash = latest?.entry_hash ?? GENESIS_HASH;
    const id = newId("aud");
    const createdAt = nowIso();
    const payloadRedacted = redactPii(input.payload) as Record<string, unknown>;
    const entryHash = this.computeAuditHash(prevHash, {
      id,
      tenantId: input.tenantId,
      actorId: input.actorId,
      actorRole: input.actorRole,
      action: input.action,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      payloadRedacted,
      createdAt,
    });

    await tx.execute(
      `INSERT INTO audit_events (
        id, tenant_id, actor_id, actor_role, action, resource_type, resource_id,
        payload_redacted_json, prev_hash, entry_hash, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.tenantId,
        input.actorId,
        input.actorRole,
        input.action,
        input.resourceType,
        input.resourceId,
        JSON.stringify(payloadRedacted),
        prevHash,
        entryHash,
        createdAt,
      ],
    );

    const inserted = await tx.queryOne<Record<string, unknown>>(
      "SELECT * FROM audit_events WHERE id = ?",
      [id],
    );
    return mapAuditRow(inserted!);
  }

  async listAuditEvents(
    tx: SqlExecutor,
    tenantId: string | null,
    limit = 100,
  ): Promise<AuditEvent[]> {
    const safeLimit = Math.min(Math.max(limit, 1), 500);
    const rows = tenantId
      ? await tx.query<Record<string, unknown>>(
          "SELECT * FROM audit_events WHERE tenant_id = ? ORDER BY seq DESC LIMIT ?",
          [tenantId, safeLimit],
        )
      : await tx.query<Record<string, unknown>>(
          "SELECT * FROM audit_events ORDER BY seq DESC LIMIT ?",
          [safeLimit],
        );
    return rows.map(mapAuditRow);
  }

  /**
   * Cryptographically verifies the integrity of the entire append-only audit hash chain.
   */
  async verifyAuditChain(tx: SqlExecutor): Promise<{
    valid: boolean;
    checkedCount: number;
    brokenAtSeq: number | null;
    reason: string | null;
  }> {
    const rows = await tx.query<Record<string, unknown>>(
      "SELECT * FROM audit_events ORDER BY seq ASC",
    );
    let expectedPrev = GENESIS_HASH;
    for (const row of rows) {
      const ev = mapAuditRow(row);
      if (ev.prevHash !== expectedPrev) {
        return {
          valid: false,
          checkedCount: rows.length,
          brokenAtSeq: ev.seq,
          reason: `prev_hash mismatch at seq=${ev.seq}`,
        };
      }
      const recomputed = this.computeAuditHash(ev.prevHash, {
        id: ev.id,
        tenantId: ev.tenantId,
        actorId: ev.actorId,
        actorRole: ev.actorRole,
        action: ev.action,
        resourceType: ev.resourceType,
        resourceId: ev.resourceId,
        payloadRedacted: ev.payloadRedacted,
        createdAt: ev.createdAt,
      });
      if (recomputed !== ev.entryHash) {
        return {
          valid: false,
          checkedCount: rows.length,
          brokenAtSeq: ev.seq,
          reason: `entry_hash mismatch at seq=${ev.seq}`,
        };
      }
      expectedPrev = ev.entryHash;
    }
    return { valid: true, checkedCount: rows.length, brokenAtSeq: null, reason: null };
  }
}
