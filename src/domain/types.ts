import type { AccountType, PostingDirection } from "./money.js";

export type AccountStatus = "ACTIVE" | "FROZEN" | "CLOSED";

export type EntryType =
  | "STANDARD"
  | "TRANSFER_HOLD"
  | "TRANSFER_SETTLE"
  | "TRANSFER_RELEASE"
  | "REVERSAL"
  | "ADJUSTMENT"
  | "FEE"
  | "OPENING";

export type TransferStatus =
  | "INITIATED"
  | "COMPLIANCE_HELD"
  | "PENDING_RAIL"
  | "SUBMITTED"
  | "TIMEOUT_UNKNOWN"
  | "SETTLED"
  | "FAILED"
  | "REVERSED";

export type RailId = "LEGACY_CORE" | "MODERN_PARTNER";
export type RailRoutingMode = "LEGACY_ONLY" | "MODERN_ONLY" | "CANARY_PERCENT" | "SHADOW_DUAL_WRITE";
export type TransferRailMode = "LEGACY" | "MODERN" | "SHADOW_LEGACY_PRIMARY" | "SHADOW_MODERN_PRIMARY";

export type OutboxStatus = "PENDING" | "LEASED" | "PUBLISHED" | "DEAD_LETTER";

export type ReconClassification =
  | "AMOUNT_MISMATCH"
  | "CURRENCY_MISMATCH"
  | "MISSING_IN_LEDGER"
  | "MISSING_ON_RAIL"
  | "DUPLICATE_RAIL_ENTRY"
  | "STATE_DIVERGENCE";

export type ReconSeverity = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
export type ReconExceptionStatus =
  | "OPEN"
  | "ACKNOWLEDGED"
  | "ADJUSTMENT_POSTED"
  | "FALSE_POSITIVE"
  | "ESCALATED";

export type ComplianceHoldStatus = "OPEN" | "APPROVED" | "REJECTED";

export interface Account {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  accountType: AccountType;
  currency: string;
  status: AccountStatus;
  allowOverdraft: boolean;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface DerivedBalance {
  accountId: string;
  tenantId: string;
  currency: string;
  accountType: AccountType;
  totalDebitsMinor: string;
  totalCreditsMinor: string;
  balanceMinor: string;
  formatted: string;
  postingCount: number;
  derivedAt: string;
}

export interface Posting {
  seq: number;
  id: string;
  journalEntryId: string;
  accountId: string;
  tenantId: string;
  direction: PostingDirection;
  amountMinor: string;
  currency: string;
  createdAt: string;
}

export interface JournalEntry {
  seq: number;
  id: string;
  tenantId: string;
  reference: string;
  description: string;
  entryType: EntryType;
  reversesEntryId: string | null;
  idempotencyKey: string | null;
  metadata: Record<string, unknown>;
  postedBy: string;
  postedAt: string;
  postings: Posting[];
}

export interface TrialBalanceRow {
  currency: string;
  totalDebitsMinor: string;
  totalCreditsMinor: string;
  netDeltaMinor: string;
  isBalanced: boolean;
}

export interface Transfer {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  sourceAccountId: string;
  destinationAccountId: string;
  clearingAccountId: string;
  amountMinor: string;
  currency: string;
  status: TransferStatus;
  railMode: TransferRailMode;
  selectedRail: RailId;
  railReference: string | null;
  holdEntryId: string | null;
  settlementEntryId: string | null;
  reversalEntryId: string | null;
  counterpartyNameEnc: string | null;
  counterpartyRefHash: string | null;
  description: string;
  failureReason: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface OutboxEvent {
  id: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  tenantId: string;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string;
  leasedBy: string | null;
  leaseExpiresAt: string | null;
  lastError: string | null;
  createdAt: string;
  publishedAt: string | null;
}

export interface RoutingConfig {
  mode: RailRoutingMode;
  canaryPercent: number;
  shadowPrimary: RailId;
  legacyTimeoutMs: number;
  modernTimeoutMs: number;
  updatedBy: string;
  updatedAt: string;
}

export interface ShadowComparisonLog {
  id: string;
  transferId: string;
  primaryRail: RailId;
  shadowRail: RailId;
  primaryStatus: string;
  shadowStatus: string;
  matched: boolean;
  diffSummary: string | null;
  createdAt: string;
}

export interface RailSettlementRecord {
  externalRef: string;
  transferId: string | null;
  amountMinor: string;
  currency: string;
  railStatus: "SETTLED" | "FAILED" | "REVERSED" | "PENDING";
  valueDate: string;
}

export interface ReconciliationRun {
  id: string;
  tenantId: string;
  rail: RailId;
  statementRef: string;
  slaMinutes: number;
  totalRailRecords: number;
  matchedCount: number;
  exceptionCount: number;
  status: "RUNNING" | "COMPLETED" | "FAILED";
  triggeredBy: string;
  startedAt: string;
  completedAt: string | null;
}

export interface ReconciliationException {
  id: string;
  runId: string;
  tenantId: string;
  rail: RailId;
  classification: ReconClassification;
  severity: ReconSeverity;
  transferId: string | null;
  externalRef: string | null;
  expectedAmountMinor: string | null;
  actualAmountMinor: string | null;
  currency: string | null;
  details: string;
  status: ReconExceptionStatus;
  resolutionNote: string | null;
  adjustmentEntryId: string | null;
  resolvedBy: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface ComplianceHold {
  id: string;
  tenantId: string;
  transferId: string;
  ruleCode: string;
  riskScore: number;
  reason: string;
  status: ComplianceHoldStatus;
  decidedBy: string | null;
  decisionNote: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface AuditEvent {
  seq: number;
  id: string;
  tenantId: string;
  actorId: string;
  actorRole: string;
  action: string;
  resourceType: string;
  resourceId: string;
  payloadRedacted: Record<string, unknown>;
  prevHash: string;
  entryHash: string;
  createdAt: string;
}

export type Role =
  | "treasury_operator"
  | "compliance_officer"
  | "recon_analyst"
  | "auditor_readonly"
  | "service_worker"
  | "platform_admin";

export type Scope =
  | "ledger:read"
  | "ledger:write"
  | "transfers:read"
  | "transfers:write"
  | "recon:read"
  | "recon:write"
  | "compliance:read"
  | "compliance:review"
  | "audit:read"
  | "admin:routing"
  | "platform:cross_tenant";

export interface AuthPrincipal {
  sub: string;
  tenantId: string;
  role: Role;
  scopes: Scope[];
  jti: string;
  iat: number;
  exp: number;
}
