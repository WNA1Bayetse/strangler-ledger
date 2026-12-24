import { sha256Hex } from "../../domain/canonical.js";
import type { RailSettlementRecord } from "../../domain/types.js";
import type {
  PaymentRailAdapter,
  RailHealthStatus,
  RailSubmissionResult,
  RailTransferCommand,
} from "./types.js";

export interface SimulatedRailBehavior {
  forceTimeout?: boolean;
  forceFail?: boolean;
  autoSettle?: boolean;
}

/**
 * Simulated modern ISO-20022-inspired banking partner API adapter.
 * Deterministic reference derivation ensures safe retries across network blips.
 */
export class ModernPartnerRailAdapter implements PaymentRailAdapter {
  public readonly railId = "MODERN_PARTNER" as const;
  private readonly behavior: SimulatedRailBehavior;

  constructor(behavior: SimulatedRailBehavior = {}) {
    this.behavior = behavior;
  }

  async submitTransfer(command: RailTransferCommand): Promise<RailSubmissionResult> {
    const start = Date.now();
    const deterministicRef = `MPR-${sha256Hex(command.idempotencyKey).slice(0, 12).toUpperCase()}`;

    if (command.description.toLowerCase().includes("[sim:timeout]") || this.behavior.forceTimeout) {
      return {
        rail: this.railId,
        outcome: "TIMEOUT_UNKNOWN",
        railReference: deterministicRef,
        rawStatus: "HTTP_504_GATEWAY_TIMEOUT",
        failureReason: "Upstream partner timed out; reconcile before retrying to avoid double payout",
        latencyMs: Date.now() - start + 1502,
      };
    }

    if (command.description.toLowerCase().includes("[sim:fail]") || this.behavior.forceFail) {
      return {
        rail: this.railId,
        outcome: "FAILED",
        railReference: deterministicRef,
        rawStatus: "ISO20022_RJCT_AC04",
        failureReason: "Beneficiary account closed at partner bank (AC04)",
        latencyMs: Date.now() - start + 115,
      };
    }

    return {
      rail: this.railId,
      outcome: this.behavior.autoSettle ? "SETTLED" : "SUBMITTED",
      railReference: deterministicRef,
      rawStatus: command.shadowDryRun ? "SHADOW_VALIDATED_200" : this.behavior.autoSettle ? "ISO20022_ACSC" : "ISO20022_ACCP",
      failureReason: null,
      latencyMs: Date.now() - start + 84,
    };
  }

  async fetchSettlementStatement(_windowIso: string): Promise<RailSettlementRecord[]> {
    return [];
  }

  async healthCheck(): Promise<RailHealthStatus> {
    return {
      rail: this.railId,
      healthy: !this.behavior.forceTimeout,
      latencyMs: 42,
      note: "Modern partner rail simulator ready",
    };
  }
}

/**
 * Simulated legacy core banking gateway (fixed-width / batch style semantics)
 * translating legacy response codes ("00", "05", "91") into canonical domain states.
 */
export class LegacyCoreRailAdapter implements PaymentRailAdapter {
  public readonly railId = "LEGACY_CORE" as const;
  private readonly behavior: SimulatedRailBehavior;

  constructor(behavior: SimulatedRailBehavior = {}) {
    this.behavior = behavior;
  }

  async submitTransfer(command: RailTransferCommand): Promise<RailSubmissionResult> {
    const start = Date.now();
    const legacyRef = `LEG${sha256Hex(command.idempotencyKey).slice(0, 10).toUpperCase()}`;

    if (command.description.toLowerCase().includes("[sim:legacy-timeout]") || this.behavior.forceTimeout) {
      return {
        rail: this.railId,
        outcome: "TIMEOUT_UNKNOWN",
        railReference: legacyRef,
        rawStatus: "RC=91_SWITCH_UNAVAILABLE",
        failureReason: "Legacy core switch timed out; manual/recon confirmation required",
        latencyMs: Date.now() - start + 2510,
      };
    }

    if (command.description.toLowerCase().includes("[sim:legacy-fail]") || this.behavior.forceFail) {
      return {
        rail: this.railId,
        outcome: "FAILED",
        railReference: legacyRef,
        rawStatus: "RC=05_DO_NOT_HONOR",
        failureReason: "Legacy gateway declined instruction (RC=05)",
        latencyMs: Date.now() - start + 420,
      };
    }

    return {
      rail: this.railId,
      outcome: this.behavior.autoSettle ? "SETTLED" : "SUBMITTED",
      railReference: legacyRef,
      rawStatus: command.shadowDryRun ? "RC=00_SHADOW_OK" : "RC=00_BATCH_QUEUED",
      failureReason: null,
      latencyMs: Date.now() - start + 390,
    };
  }

  async fetchSettlementStatement(_windowIso: string): Promise<RailSettlementRecord[]> {
    return [];
  }

  async healthCheck(): Promise<RailHealthStatus> {
    return {
      rail: this.railId,
      healthy: !this.behavior.forceTimeout,
      latencyMs: 185,
      note: "Legacy core banking adapter simulator ready",
    };
  }
}
