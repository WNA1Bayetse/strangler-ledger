import type { RailId, RailSettlementRecord } from "../../domain/types.js";

export interface RailTransferCommand {
  transferId: string;
  idempotencyKey: string;
  sourceAccountId: string;
  destinationAccountId: string;
  amountMinor: string;
  currency: string;
  description: string;
  shadowDryRun?: boolean;
}

export interface RailSubmissionResult {
  rail: RailId;
  outcome: "SUBMITTED" | "SETTLED" | "FAILED" | "TIMEOUT_UNKNOWN";
  railReference: string | null;
  rawStatus: string;
  failureReason: string | null;
  latencyMs: number;
}

export interface RailHealthStatus {
  rail: RailId;
  healthy: boolean;
  latencyMs: number;
  note: string;
}

/**
 * Anti-Corruption Layer (ACL) boundary separating Ledger Core from external
 * banking/payment partner APIs and legacy core gateways (ADR-0003).
 */
export interface PaymentRailAdapter {
  readonly railId: RailId;
  submitTransfer(command: RailTransferCommand): Promise<RailSubmissionResult>;
  fetchSettlementStatement(windowIso: string): Promise<RailSettlementRecord[]>;
  healthCheck(): Promise<RailHealthStatus>;
}
