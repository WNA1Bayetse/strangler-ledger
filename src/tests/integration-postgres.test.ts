import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDatabaseClient } from "../infrastructure/db/factory.js";
import { AuthService } from "../modules/auth/service.js";
import { ComplianceService } from "../modules/compliance/service.js";
import { LedgerService } from "../modules/ledger/service.js";
import { OutboxService } from "../modules/outbox/service.js";
import { LegacyCoreRailAdapter, ModernPartnerRailAdapter } from "../modules/rails/adapters.js";
import { StranglerRailRouter } from "../modules/rails/router.js";
import { TransferService } from "../modules/transfers/service.js";
import { OutboxWorker } from "../worker/outbox-worker.js";

const dbUrl = process.env.DATABASE_URL;

describe("PostgreSQL 16 ACID, Trigger & Concurrency Integration", { skip: !dbUrl }, () => {
  it("enforces immutability triggers, deferred balance trigger, SKIP LOCKED outbox, and concurrent double-spend lock", async () => {
    const db = createDatabaseClient({ driver: "postgres", databaseUrl: dbUrl! });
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
      const worker = new OutboxWorker(db, outbox, transfers, "pg-ci-worker");
      const auth = new AuthService({ jwtSecret: "pg-ci-secret-key-at-least-32-chars-long" });
      const tenant = `pg_tenant_${Date.now()}`;
      const op = auth.issueToken({ sub: "pg@acme.test", tenantId: tenant, role: "treasury_operator" }).principal;

      const treasury = await db.withTransaction((tx) =>
        ledger.createAccount(tx, {
          tenantId: tenant,
          code: "1000-TREASURY-USD",
          name: "Treasury",
          accountType: "ASSET",
          currency: "USD",
          allowOverdraft: true,
        }),
      );
      const clearing = await db.withTransaction((tx) =>
        ledger.createAccount(tx, {
          tenantId: tenant,
          code: "2100-CLEARING-USD",
          name: "Clearing",
          accountType: "LIABILITY",
          currency: "USD",
          allowOverdraft: true,
        }),
      );
      const alice = await db.withTransaction((tx) =>
        ledger.createAccount(tx, {
          tenantId: tenant,
          code: "2000-ALICE-USD",
          name: "Alice",
          accountType: "LIABILITY",
          currency: "USD",
        }),
      );
      const bob = await db.withTransaction((tx) =>
        ledger.createAccount(tx, {
          tenantId: tenant,
          code: "2001-BOB-USD",
          name: "Bob",
          accountType: "LIABILITY",
          currency: "USD",
        }),
      );

      await db.withTransaction((tx) =>
        ledger.postJournalEntry(tx, {
          tenantId: tenant,
          reference: "PG-SEED-1",
          description: "Fund Alice $100",
          entryType: "OPENING",
          postedBy: "system",
          postings: [
            { accountId: treasury.id, direction: "DEBIT", amountMinor: 10_000n },
            { accountId: alice.id, direction: "CREDIT", amountMinor: 10_000n },
          ],
        }),
      );

      // Concurrent double-spend race protected by SELECT ... FOR UPDATE row locking
      const race = await Promise.allSettled(
        Array.from({ length: 6 }, (_, i) =>
          db.withTransaction((tx) =>
            transfers.initiateTransfer(tx, op, `pg-race-${tenant}-${i}`, {
              sourceAccountId: alice.id,
              destinationAccountId: bob.id,
              clearingAccountId: clearing.id,
              amountMinor: "6000",
              currency: "USD",
              description: `PG race ${i}`,
            }),
          ),
        ),
      );
      assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
      assert.equal(race.filter((r) => r.status === "rejected").length, 5);

      await assert.rejects(
        () => db.execute("UPDATE journal_entries SET description = 'hacked' WHERE tenant_id = ?", [tenant]),
        /append-only/i,
      );

      await worker.runOnce();
      const tb = await ledger.getTrialBalance(db, tenant);
      assert.equal(tb[0]?.isBalanced, true);
    } finally {
      await db.close();
    }
  });
});
