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
import { ConflictError } from "../domain/errors.js";

async function setupStack() {
  const db = new SqliteDatabaseClient(":memory:");
  await db.migrate();
  const ledger = new LedgerService();
  const outbox = new OutboxService();
  const compliance = new ComplianceService();
  const router = new StranglerRailRouter(
    new LegacyCoreRailAdapter(),
    new ModernPartnerRailAdapter(),
  );
  const transfers = new TransferService(ledger, outbox, compliance, router);
  const worker = new OutboxWorker(db, outbox, transfers, "test-worker-1");
  const auth = new AuthService({ jwtSecret: "test-secret-key-at-least-32-bytes-long-9999" });
  const operator = auth.issueToken({
    sub: "op@acme.test",
    tenantId: "tenant_acme",
    role: "treasury_operator",
  }).principal;

  const treasury = await db.withTransaction((tx) =>
    ledger.createAccount(tx, {
      tenantId: "tenant_acme",
      code: "1000-TREASURY-USD",
      name: "Treasury Vault",
      accountType: "ASSET",
      currency: "USD",
      allowOverdraft: true,
    }),
  );
  const clearing = await db.withTransaction((tx) =>
    ledger.createAccount(tx, {
      tenantId: "tenant_acme",
      code: "2100-CLEARING-USD",
      name: "Partner Rail Clearing",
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

  await db.withTransaction((tx) =>
    ledger.postJournalEntry(tx, {
      tenantId: "tenant_acme",
      reference: "INIT-FUND",
      description: "Fund Alice",
      entryType: "OPENING",
      postedBy: "system",
      postings: [
        { accountId: treasury.id, direction: "DEBIT", amountMinor: 200_000n },
        { accountId: alice.id, direction: "CREDIT", amountMinor: 200_000n },
      ],
    }),
  );

  return { db, ledger, outbox, compliance, router, transfers, worker, operator, clearing, alice, bob };
}

describe("Transfers, Outbox Worker & Strangler Rail Adapters", () => {
  it("completes idempotent two-phase hold -> outbox dispatch -> shadow log -> settlement", async () => {
    const { db, ledger, router, transfers, worker, operator, clearing, alice, bob } =
      await setupStack();
    try {
      const req = {
        sourceAccountId: alice.id,
        destinationAccountId: bob.id,
        clearingAccountId: clearing.id,
        amountMinor: "50000",
        currency: "USD",
        description: "Vendor payout",
        counterpartyName: "Acme Supplies Ltd",
      };

      const first = await db.withTransaction((tx) =>
        transfers.initiateTransfer(tx, operator, "idem-txf-0001", req),
      );
      const retry = await db.withTransaction((tx) =>
        transfers.initiateTransfer(tx, operator, "idem-txf-0001", req),
      );

      assert.equal(first.replayed, false);
      assert.equal(retry.replayed, true);
      assert.equal(retry.body.transfer.id, first.body.transfer.id);
      assert.equal(first.body.transfer.status, "PENDING_RAIL");

      // Source immediately debited by hold; clearing holds funds
      assert.equal((await ledger.getDerivedBalance(db, alice.id)).balanceMinor, "150000");
      assert.equal((await ledger.getDerivedBalance(db, clearing.id)).balanceMinor, "50000");
      assert.equal((await ledger.getDerivedBalance(db, bob.id)).balanceMinor, "0");

      // Counterparty PII encrypted at rest (no plaintext leak)
      assert.ok(first.body.transfer.counterpartyNameEnc?.startsWith("enc:"));
      assert.ok(!first.body.transfer.counterpartyNameEnc?.includes("Acme Supplies"));

      // Worker dispatches via SHADOW_DUAL_WRITE
      const tick = await worker.runOnce();
      assert.equal(tick.claimed, 1);
      assert.equal(tick.published, 1);

      const submitted = await transfers.getTransferById(db, first.body.transfer.id);
      assert.equal(submitted.status, "SUBMITTED");
      assert.ok(submitted.railReference);

      const shadowLogs = await router.listShadowLogs(db);
      assert.equal(shadowLogs.length, 1);
      assert.equal(shadowLogs[0]?.matched, true);

      // Final settlement clears suspense account to 0 and credits destination
      await db.withTransaction((tx) => transfers.settleTransfer(tx, submitted.id, "webhook:partner"));
      assert.equal((await ledger.getDerivedBalance(db, clearing.id)).balanceMinor, "0");
      assert.equal((await ledger.getDerivedBalance(db, bob.id)).balanceMinor, "50000");

      // Idempotent duplicate settlement webhook does nothing
      await db.withTransaction((tx) => transfers.settleTransfer(tx, submitted.id, "webhook:partner"));
      assert.equal((await ledger.getDerivedBalance(db, bob.id)).balanceMinor, "50000");

      const tb = await ledger.getTrialBalance(db, "tenant_acme");
      assert.equal(tb[0]?.isBalanced, true);

      // Mutating payload with same key fails loudly
      await assert.rejects(
        () =>
          db.withTransaction((tx) =>
            transfers.initiateTransfer(tx, operator, "idem-txf-0001", {
              ...req,
              amountMinor: "50001",
            }),
          ),
        ConflictError,
      );
    } finally {
      await db.close();
    }
  });

  it("releases hold on rail failure and keeps funds held on TIMEOUT_UNKNOWN", async () => {
    const { db, ledger, router, transfers, worker, operator, clearing, alice, bob } =
      await setupStack();
    try {
      await db.withTransaction((tx) =>
        router.updateConfig(tx, { mode: "MODERN_ONLY", updatedBy: "admin" }),
      );

      const failTxf = await db.withTransaction((tx) =>
        transfers.initiateTransfer(tx, operator, "idem-txf-fail-1", {
          sourceAccountId: alice.id,
          destinationAccountId: bob.id,
          clearingAccountId: clearing.id,
          amountMinor: "25000",
          currency: "USD",
          description: "Bad bank acct [sim:fail]",
        }),
      );
      const timeoutTxf = await db.withTransaction((tx) =>
        transfers.initiateTransfer(tx, operator, "idem-txf-timeout-1", {
          sourceAccountId: alice.id,
          destinationAccountId: bob.id,
          clearingAccountId: clearing.id,
          amountMinor: "10000",
          currency: "USD",
          description: "Slow partner [sim:timeout]",
        }),
      );

      await worker.runOnce();

      assert.equal((await transfers.getTransferById(db, failTxf.body.transfer.id)).status, "FAILED");
      assert.equal((await transfers.getTransferById(db, timeoutTxf.body.transfer.id)).status, "TIMEOUT_UNKNOWN");
      // Failed $250 released; timed-out $100 safely held in clearing
      assert.equal((await ledger.getDerivedBalance(db, alice.id)).balanceMinor, "190000");
      assert.equal((await ledger.getDerivedBalance(db, clearing.id)).balanceMinor, "10000");
    } finally {
      await db.close();
    }
  });

  it("supports deterministic canary routing and outbox DLQ replay", async () => {
    const { db, outbox, router, alice } = await setupStack();
    try {
      const config = await db.withTransaction((tx) =>
        router.updateConfig(tx, { mode: "CANARY_PERCENT", canaryPercent: 50, updatedBy: "admin" }),
      );
      const d1 = router.decideRoute(config, alice.id);
      const d2 = router.decideRoute(config, alice.id);
      assert.equal(d1.selectedRail, d2.selectedRail);

      const evt = await db.withTransaction((tx) =>
        outbox.enqueue(tx, {
          aggregateType: "TRANSFER",
          aggregateId: "txf_dlq",
          eventType: "NOOP_TEST",
          tenantId: "tenant_acme",
          payload: {},
          maxAttempts: 2,
        }),
      );
      const c1 = await db.withTransaction((tx) => outbox.claimBatch(tx, "w1", 10));
      assert.equal(c1.length, 1);
      const s1 = await db.withTransaction((tx) => outbox.markFailed(tx, c1[0]!, "transient error"));
      assert.equal(s1, "PENDING");

      // Simulate attempt reaching maxAttempts
      const s2 = await db.withTransaction((tx) =>
        outbox.markFailed(tx, { ...c1[0]!, attempts: 2 }, "permanent error"),
      );
      assert.equal(s2, "DEAD_LETTER");

      const replayed = await db.withTransaction((tx) => outbox.replayDeadLetter(tx, evt.id));
      assert.equal(replayed, true);
    } finally {
      await db.close();
    }
  });
});
