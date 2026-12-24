import { newId, nowIso, sha256Hex } from "../../domain/canonical.js";
import { ValidationError } from "../../domain/errors.js";
import type {
  RailId,
  RailRoutingMode,
  RoutingConfig,
  ShadowComparisonLog,
  TransferRailMode,
} from "../../domain/types.js";
import type { SqlExecutor } from "../../infrastructure/db/types.js";
import type { PaymentRailAdapter, RailSubmissionResult, RailTransferCommand } from "./types.js";

function mapConfigRow(row: Record<string, unknown>): RoutingConfig {
  return {
    mode: String(row.mode) as RailRoutingMode,
    canaryPercent: Number(row.canary_percent),
    shadowPrimary: String(row.shadow_primary) as RailId,
    legacyTimeoutMs: Number(row.legacy_timeout_ms),
    modernTimeoutMs: Number(row.modern_timeout_ms),
    updatedBy: String(row.updated_by),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

export interface RouteDecision {
  selectedRail: RailId;
  shadowRail: RailId | null;
  railMode: TransferRailMode;
}

/**
 * Strangler-Fig router supporting gradual, deterministic cohort migration
 * with zero-downtime rollback to LEGACY_ONLY and shadow dual-write parity logging.
 */
export class StranglerRailRouter {
  constructor(
    private readonly legacyAdapter: PaymentRailAdapter,
    private readonly modernAdapter: PaymentRailAdapter,
  ) {}

  async getConfig(tx: SqlExecutor): Promise<RoutingConfig> {
    const row = await tx.queryOne<Record<string, unknown>>(
      "SELECT * FROM routing_config WHERE id = 1",
    );
    if (!row) {
      return {
        mode: "SHADOW_DUAL_WRITE",
        canaryPercent: 25,
        shadowPrimary: "LEGACY_CORE",
        legacyTimeoutMs: 2500,
        modernTimeoutMs: 1500,
        updatedBy: "system",
        updatedAt: nowIso(),
      };
    }
    return mapConfigRow(row);
  }

  async updateConfig(
    tx: SqlExecutor,
    input: {
      mode: RailRoutingMode;
      canaryPercent?: number;
      shadowPrimary?: RailId;
      updatedBy: string;
    },
  ): Promise<RoutingConfig> {
    const validModes: RailRoutingMode[] = [
      "LEGACY_ONLY",
      "MODERN_ONLY",
      "CANARY_PERCENT",
      "SHADOW_DUAL_WRITE",
    ];
    if (!validModes.includes(input.mode)) {
      throw new ValidationError(`Invalid routing mode: ${input.mode}`);
    }
    const current = await this.getConfig(tx);
    const canaryPercent = input.canaryPercent ?? current.canaryPercent;
    if (!Number.isInteger(canaryPercent) || canaryPercent < 0 || canaryPercent > 100) {
      throw new ValidationError("canaryPercent must be an integer between 0 and 100");
    }
    const shadowPrimary = input.shadowPrimary ?? current.shadowPrimary;

    await tx.execute(
      `UPDATE routing_config
       SET mode = ?, canary_percent = ?, shadow_primary = ?, updated_by = ?, updated_at = ?
       WHERE id = 1`,
      [input.mode, canaryPercent, shadowPrimary, input.updatedBy, nowIso()],
    );
    return this.getConfig(tx);
  }

  decideRoute(config: RoutingConfig, sourceAccountId: string): RouteDecision {
    switch (config.mode) {
      case "LEGACY_ONLY":
        return { selectedRail: "LEGACY_CORE", shadowRail: null, railMode: "LEGACY" };
      case "MODERN_ONLY":
        return { selectedRail: "MODERN_PARTNER", shadowRail: null, railMode: "MODERN" };
      case "SHADOW_DUAL_WRITE":
        if (config.shadowPrimary === "MODERN_PARTNER") {
          return {
            selectedRail: "MODERN_PARTNER",
            shadowRail: "LEGACY_CORE",
            railMode: "SHADOW_MODERN_PRIMARY",
          };
        }
        return {
          selectedRail: "LEGACY_CORE",
          shadowRail: "MODERN_PARTNER",
          railMode: "SHADOW_LEGACY_PRIMARY",
        };
      case "CANARY_PERCENT": {
        // Deterministic account-affinity hashing so an account doesn't flap between rails
        const bucket = Number.parseInt(sha256Hex(sourceAccountId).slice(0, 8), 16) % 100;
        if (bucket < config.canaryPercent) {
          return { selectedRail: "MODERN_PARTNER", shadowRail: null, railMode: "MODERN" };
        }
        return { selectedRail: "LEGACY_CORE", shadowRail: null, railMode: "LEGACY" };
      }
    }
  }

  private adapterFor(rail: RailId): PaymentRailAdapter {
    return rail === "MODERN_PARTNER" ? this.modernAdapter : this.legacyAdapter;
  }

  async dispatch(
    tx: SqlExecutor,
    decision: RouteDecision,
    command: RailTransferCommand,
  ): Promise<{ primary: RailSubmissionResult; shadow: RailSubmissionResult | null }> {
    const primaryAdapter = this.adapterFor(decision.selectedRail);
    const primary = await primaryAdapter.submitTransfer(command);

    let shadow: RailSubmissionResult | null = null;
    if (decision.shadowRail) {
      const shadowAdapter = this.adapterFor(decision.shadowRail);
      try {
        shadow = await shadowAdapter.submitTransfer({ ...command, shadowDryRun: true });
      } catch (err) {
        shadow = {
          rail: decision.shadowRail,
          outcome: "TIMEOUT_UNKNOWN",
          railReference: null,
          rawStatus: "SHADOW_EXCEPTION",
          failureReason: (err as Error).message,
          latencyMs: 0,
        };
      }

      const matched = primary.outcome === shadow.outcome;
      const diffSummary = matched
        ? null
        : `Primary(${primary.rail})=${primary.outcome} vs Shadow(${shadow.rail})=${shadow.outcome}`;

      await tx.execute(
        `INSERT INTO shadow_comparison_logs (
          id, transfer_id, primary_rail, shadow_rail, primary_status, shadow_status,
          matched, diff_summary, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          newId("shd"),
          command.transferId,
          primary.rail,
          shadow.rail,
          primary.outcome,
          shadow.outcome,
          matched,
          diffSummary,
          nowIso(),
        ],
      );
    }

    return { primary, shadow };
  }

  async listShadowLogs(tx: SqlExecutor, limit = 50): Promise<ShadowComparisonLog[]> {
    const rows = await tx.query<Record<string, unknown>>(
      "SELECT * FROM shadow_comparison_logs ORDER BY created_at DESC LIMIT ?",
      [Math.min(Math.max(limit, 1), 200)],
    );
    return rows.map((r) => ({
      id: String(r.id),
      transferId: String(r.transfer_id),
      primaryRail: String(r.primary_rail) as RailId,
      shadowRail: String(r.shadow_rail) as RailId,
      primaryStatus: String(r.primary_status),
      shadowStatus: String(r.shadow_status),
      matched: Boolean(r.matched === true || r.matched === 1),
      diffSummary: r.diff_summary ? String(r.diff_summary) : null,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    }));
  }

  async checkHealth() {
    const [legacy, modern] = await Promise.all([
      this.legacyAdapter.healthCheck(),
      this.modernAdapter.healthCheck(),
    ]);
    return { legacy, modern };
  }
}
