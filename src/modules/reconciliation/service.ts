import { newId, nowIso, sha256Hex } from "../../domain/canonical.js";
import { ConflictError, NotFoundError, ValidationError } from "../../domain/errors.js";
import { assertValidCurrency, parsePositiveMinorUnits } from "../../domain/money.js";
import type {
  AuthPrincipal,
  RailId,
  RailSettlementRecord,
  ReconClassification,
  ReconciliationException,
  ReconciliationRun,
  ReconExceptionStatus,
  ReconSeverity,
} from "../../domain/types.js";
import type { SqlExecutor } from "../../infrastructure/db/types.js";
import { ComplianceService } from "../compliance/service.js";
import { LedgerService } from "../ledger/service.js";

function mapRunRow(row: Record<string, unknown>): ReconciliationRun {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    rail: String(row.rail) as RailId,
    statementRef: String(row.statement_ref),
    slaMinutes: Number(row.sla_minutes),
    totalRailRecords: Number(row.total_rail_records),
    matchedCount: Number(row.matched_count),
    exceptionCount: Number(row.exception_count),
    status: String(row.status) as ReconciliationRun["status"],
    triggeredBy: String(row.triggered_by),
    startedAt: row.started_at instanceof Date ? row.started_at.toISOString() : String(row.started_at),
    completedAt: row.completed_at
      ? row.completed_at instanceof Date
        ? row.completed_at.toISOString()
        : String(row.completed_at)
      : null,
  };
}

function mapExceptionRow(row: Record<string, unknown>): ReconciliationException {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    tenantId: String(row.tenant_id),
    rail: String(row.rail) as RailId,
    classification: String(row.classification) as ReconClassification,
    severity: String(row.severity) as ReconSeverity,
    transferId: row.transfer_id ? String(row.transfer_id) : null,
    externalRef: row.external_ref ? String(row.external_ref) : null,
    expectedAmountMinor:
      row.expected_amount_minor !== null && row.expected_amount_minor !== undefined
        ? String(row.expected_amount_minor)
        : null,
    actualAmountMinor:
      row.actual_amount_minor !== null && row.actual_amount_minor !== undefined
        ? String(row.actual_amount_minor)
        : null,
    currency: row.currency ? String(row.currency).trim() : null,
    details: String(row.details),
    status: String(row.status) as ReconExceptionStatus,
    resolutionNote: row.resolution_note ? String(row.resolution_note) : null,
    adjustmentEntryId: row.adjustment_entry_id ? String(row.adjustment_entry_id) : null,
    resolvedBy: row.resolved_by ? String(row.resolved_by) : null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    resolvedAt: row.resolved_at
      ? row.resolved_at instanceof Date
        ? row.resolved_at.toISOString()
        : String(row.resolved_at)
      : null,
  };
}

export interface RunReconciliationInput {
  rail: RailId;
  statementRef: string;
  slaMinutes?: number;
  records: RailSettlementRecord[];
  nowEpochMs?: number;
}

export interface ReconciliationRunResult {
  run: ReconciliationRun;
  exceptions: ReconciliationException[];
}

export class ReconciliationService {
  constructor(
    private readonly ledger: LedgerService,
    private readonly compliance: ComplianceService,
  ) {}

  async runReconciliation(
    tx: SqlExecutor,
    principal: AuthPrincipal,
    input: RunReconciliationInput,
  ): Promise<ReconciliationRunResult> {
    if (!input.statementRef.trim()) {
      throw new ValidationError("statementRef is required");
    }
    if (!Array.isArray(input.records)) {
      throw new ValidationError("records must be an array");
    }

    const runId = newId("recon");
    const startedAt = nowIso();
    const slaMinutes = input.slaMinutes ?? 30;
    const nowMs = input.nowEpochMs ?? Date.now();

    await tx.execute(
      `INSERT INTO reconciliation_runs (
        id, tenant_id, rail, statement_ref, sla_minutes, total_rail_records,
        matched_count, exception_count, status, triggered_by, started_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 'RUNNING', ?, ?)`,
      [
        runId,
        principal.tenantId,
        input.rail,
        input.statementRef.trim(),
        slaMinutes,
        input.records.length,
        principal.sub,
        startedAt,
      ],
    );

    // Load internal transfers for this tenant & rail
    const internalRows = await tx.query<Record<string, unknown>>(
      `SELECT id, rail_reference, amount_minor, currency, status, updated_at
       FROM transfers
       WHERE tenant_id = ? AND selected_rail = ?`,
      [principal.tenantId, input.rail],
    );

    const byRailRef = new Map<string, Record<string, unknown>>();
    const byTransferId = new Map<string, Record<string, unknown>>();
    for (const row of internalRows) {
      byTransferId.set(String(row.id), row);
      if (row.rail_reference) {
        byRailRef.set(String(row.rail_reference), row);
      }
    }

    // Track previously seen external refs across historical runs on this rail
    const priorRefsRows = await tx.query<{ external_ref: string }>(
      `SELECT DISTINCT external_ref FROM reconciliation_statement_lines
       WHERE tenant_id = ? AND rail = ?`,
      [principal.tenantId, input.rail],
    );
    const seenExternalRefs = new Set<string>(priorRefsRows.map((r) => r.external_ref));
    const matchedTransferIds = new Set<string>();
    const exceptions: ReconciliationException[] = [];
    let matchedCount = 0;

    const recordException = async (spec: {
      classification: ReconClassification;
      severity: ReconSeverity;
      transferId: string | null;
      externalRef: string | null;
      expectedAmountMinor: string | null;
      actualAmountMinor: string | null;
      currency: string | null;
      details: string;
    }) => {
      const excId = newId("rexc");
      await tx.execute(
        `INSERT INTO reconciliation_exceptions (
          id, run_id, tenant_id, rail, classification, severity, transfer_id, external_ref,
          expected_amount_minor, actual_amount_minor, currency, details, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?)`,
        [
          excId,
          runId,
          principal.tenantId,
          input.rail,
          spec.classification,
          spec.severity,
          spec.transferId,
          spec.externalRef,
          spec.expectedAmountMinor,
          spec.actualAmountMinor,
          spec.currency,
          spec.details,
          nowIso(),
        ],
      );
      const inserted = await tx.queryOne<Record<string, unknown>>(
        "SELECT * FROM reconciliation_exceptions WHERE id = ?",
        [excId],
      );
      if (inserted) exceptions.push(mapExceptionRow(inserted));
    };

    for (const rec of input.records) {
      const amountMinor = parsePositiveMinorUnits(rec.amountMinor, "record.amountMinor");
      const currency = assertValidCurrency(rec.currency);
      const externalRef = rec.externalRef.trim();
      if (!externalRef) {
        throw new ValidationError("Each settlement record must include externalRef");
      }

      const rawFingerprint = sha256Hex(
        `${input.rail}|${externalRef}|${rec.transferId ?? ""}|${amountMinor.toString()}|${currency}|${rec.railStatus}|${rec.valueDate}`,
      );

      // Step 1: Persist immutable settlement line
      await tx.execute(
        `INSERT INTO reconciliation_statement_lines (
          id, run_id, tenant_id, rail, external_ref, transfer_id, amount_minor,
          currency, rail_status, value_date, raw_fingerprint, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          newId("rline"),
          runId,
          principal.tenantId,
          input.rail,
          externalRef,
          rec.transferId ?? null,
          amountMinor,
          currency,
          rec.railStatus,
          rec.valueDate,
          rawFingerprint,
          nowIso(),
        ],
      );

      // Step 2: Duplicate detection (within batch or across prior batches)
      if (seenExternalRefs.has(externalRef)) {
        await recordException({
          classification: "DUPLICATE_RAIL_ENTRY",
          severity: "CRITICAL",
          transferId: rec.transferId ?? null,
          externalRef,
          expectedAmountMinor: null,
          actualAmountMinor: amountMinor.toString(),
          currency,
          details: `Partner rail emitted duplicate settlement reference '${externalRef}'`,
        });
        continue;
      }
      seenExternalRefs.add(externalRef);

      // Step 3: Match internal transfer by rail reference or explicit transferId
      const match =
        byRailRef.get(externalRef) ?? (rec.transferId ? byTransferId.get(rec.transferId) : undefined);

      if (!match) {
        await recordException({
          classification: "MISSING_IN_LEDGER",
          severity: "HIGH",
          transferId: rec.transferId ?? null,
          externalRef,
          expectedAmountMinor: null,
          actualAmountMinor: amountMinor.toString(),
          currency,
          details: `Orphan rail settlement '${externalRef}' has no matching internal transfer`,
        });
        continue;
      }

      const transferId = String(match.id);
      matchedTransferIds.add(transferId);

      const expectedCurrency = String(match.currency).trim();
      const expectedAmount = BigInt(String(match.amount_minor));
      const internalStatus = String(match.status);

      if (currency !== expectedCurrency) {
        await recordException({
          classification: "CURRENCY_MISMATCH",
          severity: "CRITICAL",
          transferId,
          externalRef,
          expectedAmountMinor: expectedAmount.toString(),
          actualAmountMinor: amountMinor.toString(),
          currency,
          details: `Currency mismatch: ledger=${expectedCurrency}, rail=${currency}`,
        });
        continue;
      }

      if (amountMinor !== expectedAmount) {
        await recordException({
          classification: "AMOUNT_MISMATCH",
          severity: "HIGH",
          transferId,
          externalRef,
          expectedAmountMinor: expectedAmount.toString(),
          actualAmountMinor: amountMinor.toString(),
          currency,
          details: `Amount mismatch: expected ${expectedAmount.toString()} minor units, rail reported ${amountMinor.toString()}`,
        });
        continue;
      }

      if (
        (rec.railStatus === "SETTLED" && (internalStatus === "FAILED" || internalStatus === "REVERSED")) ||
        (rec.railStatus === "FAILED" && internalStatus === "SETTLED")
      ) {
        await recordException({
          classification: "STATE_DIVERGENCE",
          severity: "CRITICAL",
          transferId,
          externalRef,
          expectedAmountMinor: expectedAmount.toString(),
          actualAmountMinor: amountMinor.toString(),
          currency,
          details: `State divergence: internal status=${internalStatus}, partner rail status=${rec.railStatus}`,
        });
        continue;
      }

      matchedCount += 1;
    }

    // Step 4: Detect stuck internal transfers missing from partner rail past SLA window
    const slaMs = slaMinutes * 60_000;
    for (const row of internalRows) {
      const transferId = String(row.id);
      const status = String(row.status);
      if (status !== "SUBMITTED" && status !== "TIMEOUT_UNKNOWN" && status !== "PENDING_RAIL") {
        continue;
      }
      if (matchedTransferIds.has(transferId)) continue;

      const updatedMs = new Date(
        row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
      ).getTime();
      if (nowMs - updatedMs >= slaMs) {
        await recordException({
          classification: "MISSING_ON_RAIL",
          severity: status === "TIMEOUT_UNKNOWN" ? "CRITICAL" : "MEDIUM",
          transferId,
          externalRef: row.rail_reference ? String(row.rail_reference) : null,
          expectedAmountMinor: String(row.amount_minor),
          actualAmountMinor: null,
          currency: String(row.currency).trim(),
          details: `Transfer stuck in '${status}' beyond ${slaMinutes}m SLA with no partner settlement record`,
        });
      }
    }

    await tx.execute(
      `UPDATE reconciliation_runs
       SET matched_count = ?, exception_count = ?, status = 'COMPLETED', completed_at = ?
       WHERE id = ?`,
      [matchedCount, exceptions.length, nowIso(), runId],
    );

    await this.compliance.recordAudit(tx, {
      tenantId: principal.tenantId,
      actorId: principal.sub,
      actorRole: principal.role,
      action: "RECONCILIATION_RUN_COMPLETED",
      resourceType: "RECONCILIATION_RUN",
      resourceId: runId,
      payload: {
        rail: input.rail,
        statementRef: input.statementRef,
        totalRailRecords: input.records.length,
        matchedCount,
        exceptionCount: exceptions.length,
      },
    });

    const runRow = await tx.queryOne<Record<string, unknown>>(
      "SELECT * FROM reconciliation_runs WHERE id = ?",
      [runId],
    );
    return { run: mapRunRow(runRow!), exceptions };
  }

  async resolveException(
    tx: SqlExecutor,
    principal: AuthPrincipal,
    exceptionId: string,
    input: {
      status: Exclude<ReconExceptionStatus, "OPEN">;
      note: string;
      adjustment?: {
        debitAccountId: string;
        creditAccountId: string;
        amountMinor: string | number | bigint;
        currency: string;
        description: string;
      };
    },
  ): Promise<ReconciliationException> {
    if (!input.note.trim()) {
      throw new ValidationError("Resolution note is required");
    }
    const exc = await this.getExceptionById(tx, exceptionId);
    if (exc.status !== "OPEN" && exc.status !== "ACKNOWLEDGED" && exc.status !== "ESCALATED") {
      throw new ConflictError(
        "EXCEPTION_ALREADY_CLOSED",
        `Reconciliation exception '${exceptionId}' is already closed (${exc.status})`,
      );
    }

    let adjustmentEntryId: string | null = null;
    if (input.status === "ADJUSTMENT_POSTED") {
      if (!input.adjustment) {
        throw new ValidationError("adjustment postings are required when status is ADJUSTMENT_POSTED");
      }
      const entry = await this.ledger.postJournalEntry(tx, {
        tenantId: exc.tenantId,
        reference: `ADJ-${exc.id}`,
        description: input.adjustment.description,
        entryType: "ADJUSTMENT",
        postedBy: principal.sub,
        enforceNoOverdraft: false,
        metadata: { reconciliationExceptionId: exc.id },
        postings: [
          {
            accountId: input.adjustment.debitAccountId,
            direction: "DEBIT",
            amountMinor: input.adjustment.amountMinor,
            currency: input.adjustment.currency,
          },
          {
            accountId: input.adjustment.creditAccountId,
            direction: "CREDIT",
            amountMinor: input.adjustment.amountMinor,
            currency: input.adjustment.currency,
          },
        ],
      });
      adjustmentEntryId = entry.id;
    }

    await tx.execute(
      `UPDATE reconciliation_exceptions
       SET status = ?, resolution_note = ?, adjustment_entry_id = COALESCE(?, adjustment_entry_id),
           resolved_by = ?, resolved_at = ?
       WHERE id = ?`,
      [input.status, input.note.trim(), adjustmentEntryId, principal.sub, nowIso(), exceptionId],
    );

    await this.compliance.recordAudit(tx, {
      tenantId: exc.tenantId,
      actorId: principal.sub,
      actorRole: principal.role,
      action: "RECONCILIATION_EXCEPTION_RESOLVED",
      resourceType: "RECONCILIATION_EXCEPTION",
      resourceId: exc.id,
      payload: { status: input.status, note: input.note, adjustmentEntryId },
    });

    return this.getExceptionById(tx, exceptionId);
  }

  async getExceptionById(tx: SqlExecutor, id: string): Promise<ReconciliationException> {
    const row = await tx.queryOne<Record<string, unknown>>(
      "SELECT * FROM reconciliation_exceptions WHERE id = ?",
      [id],
    );
    if (!row) {
      throw new NotFoundError("EXCEPTION_NOT_FOUND", `Reconciliation exception '${id}' not found`);
    }
    return mapExceptionRow(row);
  }

  async listRuns(tx: SqlExecutor, tenantId: string | null): Promise<ReconciliationRun[]> {
    const rows = tenantId
      ? await tx.query<Record<string, unknown>>(
          "SELECT * FROM reconciliation_runs WHERE tenant_id = ? ORDER BY started_at DESC LIMIT 50",
          [tenantId],
        )
      : await tx.query<Record<string, unknown>>(
          "SELECT * FROM reconciliation_runs ORDER BY started_at DESC LIMIT 50",
        );
    return rows.map(mapRunRow);
  }

  async listExceptions(
    tx: SqlExecutor,
    tenantId: string | null,
    status?: string,
  ): Promise<ReconciliationException[]> {
    if (tenantId && status) {
      const rows = await tx.query<Record<string, unknown>>(
        "SELECT * FROM reconciliation_exceptions WHERE tenant_id = ? AND status = ? ORDER BY created_at DESC LIMIT 100",
        [tenantId, status],
      );
      return rows.map(mapExceptionRow);
    }
    if (tenantId) {
      const rows = await tx.query<Record<string, unknown>>(
        "SELECT * FROM reconciliation_exceptions WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 100",
        [tenantId],
      );
      return rows.map(mapExceptionRow);
    }
    const rows = await tx.query<Record<string, unknown>>(
      "SELECT * FROM reconciliation_exceptions ORDER BY created_at DESC LIMIT 100",
    );
    return rows.map(mapExceptionRow);
  }
}
