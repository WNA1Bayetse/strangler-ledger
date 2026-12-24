import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SqliteDatabaseClient } from "../infrastructure/db/sqlite-store.js";
import { AuthService } from "../modules/auth/service.js";
import { ComplianceService } from "../modules/compliance/service.js";
import { LedgerService } from "../modules/ledger/service.js";
import { OutboxService } from "../modules/outbox/service.js";
import { LegacyCoreRailAdapter, ModernPartnerRailAdapter } from "../modules/rails/adapters.js";
import { StranglerRailRouter } from "../modules/rails/router.js";
import { TransferService } from "../modules/transfers/service.js";
import { OutboxWorker } from "../worker/outbox-worker.js";

describe("SQLite ACID Integration — Concurrent Double-Spend Guard", () => {
  it("prevents concurrent overdrafts when multiple transfers race for the same balance", async () => {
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
      const worker = new OutboxWorker(db, outbox, transfers);
      const auth = new AuthService({ jwtSecret: "integration-test-secret-key-32bytes-min" });
      const op = auth.issueToken({
        sub: "race@acme.test",
        tenantId: "tenant_acme",
        role: "treasury_operator",
      }).principal;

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

      // Alice has exactly $100.00
      await db.withTransaction((tx) =>
        ledger.postJournalEntry(tx, {
          tenantId: "tenant_acme",
          reference: "SEED-RACE",
          description: "Fund Alice $100",
          entryType: "OPENING",
          postedBy: "system",
          postings: [
            { accountId: treasury.id, direction: "DEBIT", amountMinor: 10_000n },
            { accountId: alice.id, direction: "CREDIT", amountMinor: 10_000n },
          ],
        }),
      );

      // Fire 5 attempts for $60 each: strictly 1 succeeds, 4 fail INSUFFICIENT_FUNDS
      const results = await Promise.allSettled(
        Array.from({ length: 5 }, (_, i) =>
          db.withTransaction((tx) =>
            transfers.initiateTransfer(tx, op, `idem-race-000${i}`, {
              sourceAccountId: alice.id,
              destinationAccountId: bob.id,
              clearingAccountId: clearing.id,
              amountMinor: "6000",
              currency: "USD",
              description: `Concurrent attempt ${i}`,
            }),
          ),
        ),
      );

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 4);

      await worker.runOnce();
      const aliceBal = await ledger.getDerivedBalance(db, alice.id);
      assert.equal(aliceBal.balanceMinor, "4000");

      const tb = await ledger.getTrialBalance(db, "tenant_acme");
      assert.equal(tb[0]?.isBalanced, true);
    } finally {
      await db.close();
    }
  });
});
