import { newId, nowIso } from "../../domain/canonical.js";
import { ConflictError, NotFoundError, ValidationError } from "../../domain/errors.js";
import { assertValidCurrency, parsePositiveMinorUnits } from "../../domain/money.js";
import type { AuthPrincipal, Transfer, TransferStatus } from "../../domain/types.js";
import type { SqlExecutor } from "../../infrastructure/db/types.js";
import { ComplianceService } from "../compliance/service.js";
import { LedgerService } from "../ledger/service.js";
import { assertIdempotencyKey, executeIdempotent, type IdempotentResult } from "../outbox/idempotency.js";
import { OutboxService } from "../outbox/service.js";
import { StranglerRailRouter } from "../rails/router.js";

export interface InitiateTransferInput {
  sourceAccountId: string;
  destinationAccountId: string;
  clearingAccountId: string;
  amountMinor: string | number | bigint;
  currency: string;
  description?: string;
  counterpartyName?: string;
}

function mapTransferRow(row: Record<string, unknown>): Transfer {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    idempotencyKey: String(row.idempotency_key),
    sourceAccountId: String(row.source_account_id),
    destinationAccountId: String(row.destination_account_id),
    clearingAccountId: String(row.clearing_account_id),
    amountMinor: String(row.amount_minor),
    currency: String(row.currency).trim(),
    status: String(row.status) as TransferStatus,
    railMode: String(row.rail_mode) as Transfer["railMode"],
    selectedRail: String(row.selected_rail) as Transfer["selectedRail"],
    railReference: row.rail_reference ? String(row.rail_reference) : null,
    holdEntryId: row.hold_entry_id ? String(row.hold_entry_id) : null,
    settlementEntryId: row.settlement_entry_id ? String(row.settlement_entry_id) : null,
    reversalEntryId: row.reversal_entry_id ? String(row.reversal_entry_id) : null,
    counterpartyNameEnc: row.counterparty_name_enc ? String(row.counterparty_name_enc) : null,
    counterpartyRefHash: row.counterparty_ref_hash ? String(row.counterparty_ref_hash) : null,
    description: String(row.description ?? ""),
    failureReason: row.failure_reason ? String(row.failure_reason) : null,
    createdBy: String(row.created_by),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

export class TransferService {
  constructor(
    private readonly ledger: LedgerService,
    private readonly outbox: OutboxService,
    private readonly compliance: ComplianceService,
    private readonly router: StranglerRailRouter,
  ) {}

  /**
   * Atomically initiates an idempotent two-phase transfer:
   *  1. Enforces Idempotency-Key + request hash conflict check
   *  2. Encrypts counterparty PII (AES-256-GCM) + blind index
   *  3. Posts HOLD journal entry (DR Source, CR Clearing) preventing double-spend
   *  4. Evaluates KYC/AML checkpoint → either COMPLIANCE_HELD or PENDING_RAIL
   *  5. Enqueues transactional outbox event for async partner-rail dispatch
   *  6. Appends redacted hash-chained audit event
   */
  async initiateTransfer(
    tx: SqlExecutor,
    principal: AuthPrincipal,
    idempotencyKeyRaw: string | undefined,
    input: InitiateTransferInput,
  ): Promise<IdempotentResult<{ transfer: Transfer; complianceHoldId: string | null }>> {
    const idempotencyKey = assertIdempotencyKey(idempotencyKeyRaw);
    const currency = assertValidCurrency(input.currency);
    const amountMinor = parsePositiveMinorUnits(input.amountMinor, "amountMinor");
    if (input.sourceAccountId === input.destinationAccountId) {
      throw new ValidationError("Source and destination accounts must differ");
    }

    return executeIdempotent(
      tx,
      {
        tenantId: principal.tenantId,
        endpoint: "POST /api/v1/transfers",
        idempotencyKey,
        requestBody: {
          sourceAccountId: input.sourceAccountId,
          destinationAccountId: input.destinationAccountId,
          clearingAccountId: input.clearingAccountId,
          amountMinor: amountMinor.toString(),
          currency,
          description: input.description ?? "",
          counterpartyName: input.counterpartyName ?? "",
        },
      },
      async () => {
        const transferId = newId("txf");
        const now = nowIso();
        const routingConfig = await this.router.getConfig(tx);
        const decision = this.router.decideRoute(routingConfig, input.sourceAccountId);

        // Two-phase clearing hold prevents concurrent double-spend while awaiting rail settlement
        const holdEntry = await this.ledger.postJournalEntry(tx, {
          tenantId: principal.tenantId,
          reference: `HOLD-${transferId}`,
          description: `Clearing hold for transfer ${transferId}`,
          entryType: "TRANSFER_HOLD",
          idempotencyKey,
          postedBy: principal.sub,
          metadata: { transferId, selectedRail: decision.selectedRail },
          postings: [
            { accountId: input.sourceAccountId, direction: "DEBIT", amountMinor, currency },
            { accountId: input.clearingAccountId, direction: "CREDIT", amountMinor, currency },
          ],
        });

        const counterpartyNameEnc = input.counterpartyName
          ? this.compliance.crypto.encryptToToken(input.counterpartyName)
          : null;
        const counterpartyRefHash = input.counterpartyName
          ? this.compliance.crypto.blindIndex(input.counterpartyName)
          : null;

        const screening = this.compliance.screenTransfer({
          tenantId: principal.tenantId,
          amountMinor,
          currency,
          ...(input.counterpartyName !== undefined ? { counterpartyName: input.counterpartyName } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
        });

        const initialStatus: TransferStatus =
          screening.action === "HOLD" ? "COMPLIANCE_HELD" : "PENDING_RAIL";

        await tx.execute(
          `INSERT INTO transfers (
            id, tenant_id, idempotency_key, source_account_id, destination_account_id,
            clearing_account_id, amount_minor, currency, status, rail_mode, selected_rail,
            hold_entry_id, counterparty_name_enc, counterparty_ref_hash, description,
            created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            transferId,
            principal.tenantId,
            idempotencyKey,
            input.sourceAccountId,
            input.destinationAccountId,
            input.clearingAccountId,
            amountMinor,
            currency,
            initialStatus,
            decision.railMode,
            decision.selectedRail,
            holdEntry.id,
            counterpartyNameEnc,
            counterpartyRefHash,
            (input.description ?? "").trim(),
            principal.sub,
            now,
            now,
          ],
        );

        if (input.counterpartyName) {
          await this.compliance.storeEncryptedPii(tx, {
            tenantId: principal.tenantId,
            subjectType: "TRANSFER",
            subjectId: transferId,
            fieldName: "counterparty_name",
            plaintext: input.counterpartyName,
          });
        }

        let complianceHoldId: string | null = null;
        if (screening.action === "HOLD") {
          const hold = await this.compliance.createHold(tx, {
            tenantId: principal.tenantId,
            transferId,
            ruleCode: screening.ruleCode ?? "AML_MANUAL_REVIEW",
            riskScore: screening.riskScore,
            reason: screening.reason ?? "Flagged for manual compliance review",
          });
          complianceHoldId = hold.id;
        } else {
          await this.outbox.enqueue(tx, {
            aggregateType: "TRANSFER",
            aggregateId: transferId,
            eventType: "TRANSFER_SUBMIT_REQUESTED",
            tenantId: principal.tenantId,
            payload: { transferId },
          });
        }

        await this.compliance.recordAudit(tx, {
          tenantId: principal.tenantId,
          actorId: principal.sub,
          actorRole: principal.role,
          action: screening.action === "HOLD" ? "TRANSFER_HELD_FOR_COMPLIANCE" : "TRANSFER_INITIATED",
          resourceType: "TRANSFER",
          resourceId: transferId,
          payload: {
            sourceAccountId: input.sourceAccountId,
            destinationAccountId: input.destinationAccountId,
            amountMinor: amountMinor.toString(),
            currency,
            selectedRail: decision.selectedRail,
            railMode: decision.railMode,
            counterpartyName: input.counterpartyName ?? null,
            riskScore: screening.riskScore,
            complianceHoldId,
          },
        });

        const transfer = await this.getTransferById(tx, transferId);
        return {
          statusCode: 202,
          body: { transfer, complianceHoldId },
        };
      },
    );
  }

  /**
   * Resolves a compliance hold; APPROVE enqueues rail dispatch, REJECT posts
   * a compensating release entry returning funds from clearing to source.
   */
  async applyComplianceDecision(
    tx: SqlExecutor,
    principal: AuthPrincipal,
    holdId: string,
    decision: "APPROVED" | "REJECTED",
    note: string,
  ): Promise<Transfer> {
    const hold = await this.compliance.resolveHold(tx, holdId, decision, principal.sub, note);
    const transfer = await this.getTransferById(tx, hold.transferId);
    if (transfer.status !== "COMPLIANCE_HELD") {
      throw new ConflictError(
        "INVALID_TRANSFER_STATE",
        `Transfer '${transfer.id}' is in state '${transfer.status}', expected 'COMPLIANCE_HELD'`,
      );
    }

    if (decision === "APPROVED") {
      await tx.execute(
        "UPDATE transfers SET status = 'PENDING_RAIL', updated_at = ? WHERE id = ?",
        [nowIso(), transfer.id],
      );
      await this.outbox.enqueue(tx, {
        aggregateType: "TRANSFER",
        aggregateId: transfer.id,
        eventType: "TRANSFER_SUBMIT_REQUESTED",
        tenantId: transfer.tenantId,
        payload: { transferId: transfer.id, approvedHoldId: hold.id },
      });
    } else {
      const releaseEntry = await this.ledger.postJournalEntry(tx, {
        tenantId: transfer.tenantId,
        reference: `REL-${transfer.id}`,
        description: `Release hold after compliance rejection (${hold.id})`,
        entryType: "TRANSFER_RELEASE",
        reversesEntryId: transfer.holdEntryId,
        postedBy: principal.sub,
        enforceNoOverdraft: false,
        postings: [
          {
            accountId: transfer.clearingAccountId,
            direction: "DEBIT",
            amountMinor: transfer.amountMinor,
            currency: transfer.currency,
          },
          {
            accountId: transfer.sourceAccountId,
            direction: "CREDIT",
            amountMinor: transfer.amountMinor,
            currency: transfer.currency,
          },
        ],
      });
      await tx.execute(
        `UPDATE transfers
         SET status = 'REVERSED', reversal_entry_id = ?, failure_reason = ?, updated_at = ?
         WHERE id = ?`,
        [releaseEntry.id, `Compliance rejected: ${note}`, nowIso(), transfer.id],
      );
    }

    await this.compliance.recordAudit(tx, {
      tenantId: transfer.tenantId,
      actorId: principal.sub,
      actorRole: principal.role,
      action: decision === "APPROVED" ? "COMPLIANCE_HOLD_APPROVED" : "COMPLIANCE_HOLD_REJECTED",
      resourceType: "TRANSFER",
      resourceId: transfer.id,
      payload: { holdId, note },
    });

    return this.getTransferById(tx, transfer.id);
  }

  /**
   * Dispatches a PENDING_RAIL transfer through the StranglerRailRouter.
   * Called by the outbox relay worker with consumer idempotency.
   */
  async dispatchPendingTransfer(tx: SqlExecutor, transferId: string): Promise<Transfer> {
    const transfer = await this.getTransferById(tx, transferId);
    if (transfer.status !== "PENDING_RAIL") {
      return transfer; // Already processed or held; idempotent no-op
    }

    const decision =
      transfer.railMode === "SHADOW_LEGACY_PRIMARY"
        ? {
            selectedRail: "LEGACY_CORE" as const,
            shadowRail: "MODERN_PARTNER" as const,
            railMode: transfer.railMode,
          }
        : transfer.railMode === "SHADOW_MODERN_PRIMARY"
          ? {
              selectedRail: "MODERN_PARTNER" as const,
              shadowRail: "LEGACY_CORE" as const,
              railMode: transfer.railMode,
            }
          : {
              selectedRail: transfer.selectedRail,
              shadowRail: null,
              railMode: transfer.railMode,
            };

    const { primary } = await this.router.dispatch(tx, decision, {
      transferId: transfer.id,
      idempotencyKey: transfer.idempotencyKey,
      sourceAccountId: transfer.sourceAccountId,
      destinationAccountId: transfer.destinationAccountId,
      amountMinor: transfer.amountMinor,
      currency: transfer.currency,
      description: transfer.description,
    });

    if (primary.outcome === "SETTLED") {
      const settleEntry = await this.ledger.postJournalEntry(tx, {
        tenantId: transfer.tenantId,
        reference: `STL-${transfer.id}`,
        description: `Settlement via ${primary.rail} (${primary.railReference ?? "n/a"})`,
        entryType: "TRANSFER_SETTLE",
        postedBy: "worker:outbox",
        enforceNoOverdraft: false,
        postings: [
          {
            accountId: transfer.clearingAccountId,
            direction: "DEBIT",
            amountMinor: transfer.amountMinor,
            currency: transfer.currency,
          },
          {
            accountId: transfer.destinationAccountId,
            direction: "CREDIT",
            amountMinor: transfer.amountMinor,
            currency: transfer.currency,
          },
        ],
      });
      await tx.execute(
        `UPDATE transfers
         SET status = 'SETTLED', rail_reference = ?, settlement_entry_id = ?, updated_at = ?
         WHERE id = ?`,
        [primary.railReference, settleEntry.id, nowIso(), transfer.id],
      );
    } else if (primary.outcome === "FAILED") {
      const releaseEntry = await this.ledger.postJournalEntry(tx, {
        tenantId: transfer.tenantId,
        reference: `FAIL-REL-${transfer.id}`,
        description: `Auto-release hold after rail decline (${primary.rawStatus})`,
        entryType: "TRANSFER_RELEASE",
        reversesEntryId: transfer.holdEntryId,
        postedBy: "worker:outbox",
        enforceNoOverdraft: false,
        postings: [
          {
            accountId: transfer.clearingAccountId,
            direction: "DEBIT",
            amountMinor: transfer.amountMinor,
            currency: transfer.currency,
          },
          {
            accountId: transfer.sourceAccountId,
            direction: "CREDIT",
            amountMinor: transfer.amountMinor,
            currency: transfer.currency,
          },
        ],
      });
      await tx.execute(
        `UPDATE transfers
         SET status = 'FAILED', rail_reference = ?, reversal_entry_id = ?, failure_reason = ?, updated_at = ?
         WHERE id = ?`,
        [primary.railReference, releaseEntry.id, primary.failureReason, nowIso(), transfer.id],
      );
    } else {
      // SUBMITTED or TIMEOUT_UNKNOWN: keep funds safely held in clearing until settled/reconciled!
      await tx.execute(
        `UPDATE transfers
         SET status = ?, rail_reference = ?, failure_reason = ?, updated_at = ?
         WHERE id = ?`,
        [primary.outcome, primary.railReference, primary.failureReason, nowIso(), transfer.id],
      );
    }

    await this.compliance.recordAudit(tx, {
      tenantId: transfer.tenantId,
      actorId: "worker:outbox",
      actorRole: "service_worker",
      action: `TRANSFER_${primary.outcome}`,
      resourceType: "TRANSFER",
      resourceId: transfer.id,
      payload: {
        rail: primary.rail,
        railReference: primary.railReference,
        rawStatus: primary.rawStatus,
        latencyMs: primary.latencyMs,
      },
    });

    return this.getTransferById(tx, transfer.id);
  }

  /**
   * Explicitly marks a SUBMITTED or TIMEOUT_UNKNOWN transfer as settled
   * (e.g. from partner webhook or operator reconciliation confirmation).
   */
  async settleTransfer(
    tx: SqlExecutor,
    transferId: string,
    actorId: string,
    railReference?: string,
  ): Promise<Transfer> {
    const transfer = await this.getTransferById(tx, transferId);
    if (transfer.status === "SETTLED") {
      return transfer; // Idempotent webhook handling
    }
    if (transfer.status !== "SUBMITTED" && transfer.status !== "TIMEOUT_UNKNOWN") {
      throw new ConflictError(
        "INVALID_SETTLEMENT_STATE",
        `Cannot settle transfer '${transferId}' in status '${transfer.status}'`,
      );
    }

    const settleEntry = await this.ledger.postJournalEntry(tx, {
      tenantId: transfer.tenantId,
      reference: `STL-${transfer.id}`,
      description: `Partner settlement confirmed (${railReference ?? transfer.railReference ?? transfer.id})`,
      entryType: "TRANSFER_SETTLE",
      postedBy: actorId,
      enforceNoOverdraft: false,
      postings: [
        {
          accountId: transfer.clearingAccountId,
          direction: "DEBIT",
          amountMinor: transfer.amountMinor,
          currency: transfer.currency,
        },
        {
          accountId: transfer.destinationAccountId,
          direction: "CREDIT",
          amountMinor: transfer.amountMinor,
          currency: transfer.currency,
        },
      ],
    });

    await tx.execute(
      `UPDATE transfers
       SET status = 'SETTLED', rail_reference = COALESCE(?, rail_reference),
           settlement_entry_id = ?, failure_reason = NULL, updated_at = ?
       WHERE id = ?`,
      [railReference ?? null, settleEntry.id, nowIso(), transfer.id],
    );

    return this.getTransferById(tx, transfer.id);
  }

  async getTransferById(tx: SqlExecutor, transferId: string): Promise<Transfer> {
    const row = await tx.queryOne<Record<string, unknown>>(
      "SELECT * FROM transfers WHERE id = ?",
      [transferId],
    );
    if (!row) {
      throw new NotFoundError("TRANSFER_NOT_FOUND", `Transfer '${transferId}' not found`);
    }
    return mapTransferRow(row);
  }

  async listTransfers(tx: SqlExecutor, tenantId: string | null, limit = 50): Promise<Transfer[]> {
    const safeLimit = Math.min(Math.max(limit, 1), 200);
    const rows = tenantId
      ? await tx.query<Record<string, unknown>>(
          "SELECT * FROM transfers WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?",
          [tenantId, safeLimit],
        )
      : await tx.query<Record<string, unknown>>(
          "SELECT * FROM transfers ORDER BY created_at DESC LIMIT ?",
          [safeLimit],
        );
    return rows.map(mapTransferRow);
  }
}
