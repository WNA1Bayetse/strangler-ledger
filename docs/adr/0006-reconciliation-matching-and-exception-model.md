# ADR-0006: Reconciliation Matching & Exception Resolution Model

- **Status:** Accepted
- **Date:** 2026-12-24
- **Owners:** Reconciliation & Treasury Ops Team

## Context

Partner-rail acknowledgements never prove final settlement. Settlement files (ISO 20022 camt.053, ACH NACHA returns, card acquirer batches, banking webhooks) routinely contain delayed postings, duplicate rows, fee deductions, FX rounding differences, or orphan debits missing from the internal ledger.

## Decision

1. Treat partner settlement statements as **external untrusted input** parsed into canonical `RailSettlementRecord` entries and persisted immutably per `reconciliation_runs` batch.
2. Run deterministic multi-step matching against internal transfers and ledger postings:
   - **Step 1 (Duplicate rail detection):** Detect repeated `(rail, external_ref)` entries within the same batch or against prior settled batches → flag `DUPLICATE_RAIL_ENTRY`.
   - **Step 2 (Reference match):** Match on `rail_reference` (primary) or `transfer_id` (secondary).
   - **Step 3 (Value/currency/state verification):**
     - Exact amount + currency + expected state → `MATCHED`
     - Currency mismatch → `CURRENCY_MISMATCH`
     - Amount mismatch (e.g. unexpected rail fee / partial settlement) → `AMOUNT_MISMATCH`
     - Rail settled while internal transfer is failed/reversed → `STATE_DIVERGENCE`
   - **Step 4 (Orphan rail entry):** Rail record with no internal transfer → `MISSING_IN_LEDGER`
   - **Step 5 (Stuck internal transfer):** Internal `SUBMITTED` / `PENDING_RAIL` transfer older than `slaMinutes` with no matching rail settlement → `MISSING_ON_RAIL` (stuck state).
3. Every non-`MATCHED` classification creates an immutable `reconciliation_exceptions` record with severity (`LOW`, `MEDIUM`, `HIGH`, `CRITICAL`) and explicit resolution actions (`ACKNOWLEDGE`, `ADJUSTMENT_POSTED`, `FALSE_POSITIVE`, `ESCALATED`).
4. **Never auto-mutate history:** Adjustments post new compensating double-entry journal entries referencing the exception ID (e.g. debit `FEE_EXPENSE`, credit `PARTNER_CLEARING`).

## Consequences

- **Positive:** Silent balance leakage, double settlements, and stuck payouts surface automatically before T+1 close.
- **Negative:** Exact reference matching alone cannot auto-pair corrupted vendor references; operators resolve those via the exception workflow.
