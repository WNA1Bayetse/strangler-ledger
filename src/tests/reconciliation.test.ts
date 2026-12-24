import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SqliteDatabaseClient } from "../infrastructure/db/sqlite-store.js";
import { AuthService } from "../modules/auth/service.js";
import { ComplianceService } from "../modules/compliance/service.js";
import { LedgerService } from "../modules/ledger/service.js";
import { OutboxService } from "../modules/outbox/service.js";
import { LegacyCoreRailAdapter, ModernPartnerRailAdapter } from "../modules/rails/adapters.js";
import { StranglerRailRouter } from "../modules/rails/router.js";
import { ReconciliationService } from "../modules/reconciliation/service.js";
import { TransferService } from "../modules/transfers/service.js";
import { OutboxWorker } from "../worker/outbox-worker.js";

describe("Reconciliation Engine — Anomaly Detection & Exception Resolution", () => {
  it("flags mismatches, currency divergences, duplicates, orphans, and stuck SLA transfers", async () => {
    const db = new SqliteDatabaseClient(":memory:");
    await db.migrate();
    try {
      const ledger = new LedgerService();
      const outbox = new OutboxService();
      const compliance = new ComplianceService();
      const router = new StranglerRailRouter(
        new LegacyCoreRailAdapter(),
        new ModernPartnerRailAdapter(),
      );
      const transfers = new TransferService(ledger, outbox, compliance, router);
      const recon = new ReconciliationService(ledger, compliance);
      const worker = new OutboxWorker(db, outbox, transfers);
      const auth = new AuthService({ jwtSecret: "test-secret-key-at-least-32-bytes-long-7777" });
      const analyst = auth.issueToken({
        sub: "recon@acme.test",
        tenantId: "tenant_acme",
        role: "recon_analyst",
      }).principal;

      await db.withTransaction((tx) =>
        router.updateConfig(tx, { mode: "MODERN_ONLY", updatedBy: "admin" }),
      );

      const treasury = await db.withTransaction((tx) =>
        ledger.createAccount(tx, {
          tenantId: "tenant_acme",
          code: "1000-TREASURY-USD",
          name: "Treasury",
          accountType: "ASSET",
          currency: "USD",
          allowOverdraft: true,
        }),
      );
      const clearing = await db.withTransaction((tx) =>
        ledger.createAccount(tx, {
          tenantId: "tenant_acme",
          code: "2100-CLEARING-USD",
          name: "Clearing",
          accountType: "LIABILITY",
          currency: "USD",
          allowOverdraft: true,
        }),
      );
      const feeExpense = await db.withTransaction((tx) =>
        ledger.createAccount(tx, {
          tenantId: "tenant_acme",
          code: "5000-RAIL-FEE-USD",
          name: "Partner Rail Fees",
          accountType: "EXPENSE",
          currency: "USD",
          allowOverdraft: true,
        }),
      );
      const alice = await db.withTransaction((tx) =>
        ledger.createAccount(tx, {
          tenantId: "tenant_acme",
          code: "2000-ALICE-USD",
          name: "Alice",
          accountType: "LIABILITY",
          currency: "USD",
        }),
      );
      const bob = await db.withTransaction((tx) =>
        ledger.createAccount(tx, {
          tenantId: "tenant_acme",
          code: "2001-BOB-USD",
          name: "Bob",
          accountType: "LIABILITY",
          currency: "USD",
        }),
      );
      await db.withTransaction((tx) =>
        ledger.postJournalEntry(tx, {
          tenantId: "tenant_acme",
          reference: "SEED-1",
          description: "Seed Alice",
          entryType: "OPENING",
          postedBy: "system",
          postings: [
            { accountId: treasury.id, direction: "DEBIT", amountMinor: 500_000n },
            { accountId: alice.id, direction: "CREDIT", amountMinor: 500_000n },
          ],
        }),
      );

      const tMatched = await db.withTransaction((tx) =>
        transfers.initiateTransfer(tx, analyst, "idem-recon-match-1", {
          sourceAccountId: alice.id,
          destinationAccountId: bob.id,
          clearingAccountId: clearing.id,
          amountMinor: "10000",
          currency: "USD",
          description: "Matched transfer",
        }),
      );
      const tAmount = await db.withTransaction((tx) =>
        transfers.initiateTransfer(tx, analyst, "idem-recon-amt-1", {
          sourceAccountId: alice.id,
          destinationAccountId: bob.id,
          clearingAccountId: clearing.id,
          amountMinor: "20000",
          currency: "USD",
          description: "Amount mismatch transfer",
        }),
      );
      const tCurr = await db.withTransaction((tx) =>
        transfers.initiateTransfer(tx, analyst, "idem-recon-curr-1", {
          sourceAccountId: alice.id,
          destinationAccountId: bob.id,
          clearingAccountId: clearing.id,
          amountMinor: "30000",
          currency: "USD",
          description: "Currency mismatch transfer",
        }),
      );
      await db.withTransaction((tx) =>
        transfers.initiateTransfer(tx, analyst, "idem-recon-stuck-1", {
          sourceAccountId: alice.id,
          destinationAccountId: bob.id,
          clearingAccountId: clearing.id,
          amountMinor: "40000",
          currency: "USD",
          description: "Stuck transfer",
        }),
      );

      await worker.runOnce();

      const m = await transfers.getTransferById(db, tMatched.body.transfer.id);
      const a = await transfers.getTransferById(db, tAmount.body.transfer.id);
      const c = await transfers.getTransferById(db, tCurr.body.transfer.id);

      const run = await db.withTransaction((tx) =>
        recon.runReconciliation(tx, analyst, {
          rail: "MODERN_PARTNER",
          statementRef: "STMT-2026-12-24-001",
          slaMinutes: 30,
          nowEpochMs: Date.now() + 60 * 60_000, // advance clock 60m to trigger stuck SLA
          records: [
            {
              externalRef: m.railReference!,
              transferId: m.id,
              amountMinor: "10000",
              currency: "USD",
              railStatus: "SETTLED",
              valueDate: "2026-12-24",
            },
            {
              // Duplicate of matched ref
              externalRef: m.railReference!,
              transferId: m.id,
              amountMinor: "10000",
              currency: "USD",
              railStatus: "SETTLED",
              valueDate: "2026-12-24",
            },
            {
              // Fee deducted on rail ($197.50 vs $200.00)
              externalRef: a.railReference!,
              transferId: a.id,
              amountMinor: "19750",
              currency: "USD",
              railStatus: "SETTLED",
              valueDate: "2026-12-24",
            },
            {
              // Wrong currency
              externalRef: c.railReference!,
              transferId: c.id,
              amountMinor: "30000",
              currency: "EUR",
              railStatus: "SETTLED",
              valueDate: "2026-12-24",
            },
            {
              // Orphan entry not in ledger
              externalRef: "MPR-ORPHAN-99999",
              transferId: null,
              amountMinor: "5000",
              currency: "USD",
              railStatus: "SETTLED",
              valueDate: "2026-12-24",
            },
          ],
        }),
      );

      assert.equal(run.run.matchedCount, 1);
      const classes = run.exceptions.map((e) => e.classification).sort();
      assert.deepEqual(classes, [
        "AMOUNT_MISMATCH",
        "CURRENCY_MISMATCH",
        "DUPLICATE_RAIL_ENTRY",
        "MISSING_IN_LEDGER",
        "MISSING_ON_RAIL",
      ]);

      // Resolve AMOUNT_MISMATCH by posting a balanced fee adjustment entry
      const amtExc = run.exceptions.find((e) => e.classification === "AMOUNT_MISMATCH")!;
      const resolved = await db.withTransaction((tx) =>
        recon.resolveException(tx, analyst, amtExc.id, {
          status: "ADJUSTMENT_POSTED",
          note: "Book $2.50 unexpected partner wire fee",
          adjustment: {
            debitAccountId: feeExpense.id,
            creditAccountId: clearing.id,
            amountMinor: "250",
            currency: "USD",
            description: "Partner rail fee adjustment",
          },
        }),
      );
      assert.equal(resolved.status, "ADJUSTMENT_POSTED");
      assert.ok(resolved.adjustmentEntryId);

      // Verify trial balance stays strictly zero after adjustment
      const tb = await ledger.getTrialBalance(db, "tenant_acme");
      assert.equal(tb[0]?.isBalanced, true);
    } finally {
      await db.close();
    }
  });
});
