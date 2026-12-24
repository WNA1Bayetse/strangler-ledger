import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SqliteDatabaseClient } from "../infrastructure/db/sqlite-store.js";
import { AuthService } from "../modules/auth/service.js";
import { PiiCryptoService, redactPii } from "../modules/compliance/crypto.js";
import { ComplianceService } from "../modules/compliance/service.js";
import { LedgerService } from "../modules/ledger/service.js";
import { OutboxService } from "../modules/outbox/service.js";
import { LegacyCoreRailAdapter, ModernPartnerRailAdapter } from "../modules/rails/adapters.js";
import { StranglerRailRouter } from "../modules/rails/router.js";
import { TransferService } from "../modules/transfers/service.js";

describe("Compliance, PII Encryption, Redaction & Hash-Chained Audit", () => {
  it("encrypts/decrypts PII with AES-256-GCM envelopes, generates deterministic blind index, and redacts sensitive logs", () => {
    const crypto = new PiiCryptoService({
      masterKey: "unit-test-master-key-very-strong-32chars",
      blindIndexSecret: "unit-test-blind-index-secret-value",
    });

    const env = crypto.encrypt("GB82WEST12345698765432");
    const token = crypto.serializeEnvelope(env);
    assert.ok(!token.includes("GB82WEST"));
    assert.equal(crypto.decryptToken(token), "GB82WEST12345698765432");

    assert.equal(crypto.blindIndex("Alice@Example.com"), crypto.blindIndex("alice@example.com"));

    const redacted = redactPii({
      counterpartyName: "Secret Corp",
      email: "user@example.com",
      memo: "Refund for card 4111 1111 1111 1234 sent to bob@test.org",
      amountMinor: "5000",
    }) as Record<string, string>;

    assert.equal(redacted.counterpartyName, "[REDACTED]");
    assert.equal(redacted.email, "[REDACTED]");
    assert.ok(redacted.memo?.includes("****-****-****-1234"));
    assert.ok(redacted.memo?.includes("[REDACTED_EMAIL]"));
    assert.equal(redacted.amountMinor, "5000");
  });

  it("holds sanctioned & structuring transfers, releases on reject, and keeps audit chain valid", async () => {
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
      const auth = new AuthService({ jwtSecret: "test-secret-key-at-least-32-bytes-long-5555" });
      const operator = auth.issueToken({
        sub: "op@acme.test",
        tenantId: "tenant_acme",
        role: "treasury_operator",
      }).principal;
      const officer = auth.issueToken({
        sub: "aml@acme.test",
        tenantId: "tenant_acme",
        role: "compliance_officer",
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
      await db.withTransaction((tx) =>
        ledger.postJournalEntry(tx, {
          tenantId: "tenant_acme",
          reference: "SEED-AML",
          description: "Fund Alice",
          entryType: "OPENING",
          postedBy: "system",
          postings: [
            { accountId: treasury.id, direction: "DEBIT", amountMinor: 2_000_000n },
            { accountId: alice.id, direction: "CREDIT", amountMinor: 2_000_000n },
          ],
        }),
      );

      // Sanctions hit -> held
      const held = await db.withTransaction((tx) =>
        transfers.initiateTransfer(tx, operator, "idem-aml-sanc-1", {
          sourceAccountId: alice.id,
          destinationAccountId: bob.id,
          clearingAccountId: clearing.id,
          amountMinor: "5000",
          currency: "USD",
          counterpartyName: "OFAC_TEST Entity",
        }),
      );
      assert.equal(held.body.transfer.status, "COMPLIANCE_HELD");
      assert.ok(held.body.complianceHoldId);

      // Structuring band ($9,800 vs $10,000 threshold) -> held
      const struct = await db.withTransaction((tx) =>
        transfers.initiateTransfer(tx, operator, "idem-aml-struct-1", {
          sourceAccountId: alice.id,
          destinationAccountId: bob.id,
          clearingAccountId: clearing.id,
          amountMinor: "980000",
          currency: "USD",
          counterpartyName: "Regular Corp",
        }),
      );
      assert.equal(struct.body.transfer.status, "COMPLIANCE_HELD");

      // Rejecting sanctions hold releases clearing funds back to Alice
      const rejected = await db.withTransaction((tx) =>
        transfers.applyComplianceDecision(
          tx,
          officer,
          held.body.complianceHoldId!,
          "REJECTED",
          "Confirmed watchlist match",
        ),
      );
      assert.equal(rejected.status, "REVERSED");

      // Approving structuring hold queues transfer for rail dispatch
      const approved = await db.withTransaction((tx) =>
        transfers.applyComplianceDecision(
          tx,
          officer,
          struct.body.complianceHoldId!,
          "APPROVED",
          "Verified invoice documentation",
        ),
      );
      assert.equal(approved.status, "PENDING_RAIL");

      // Audit chain is valid and contains zero plaintext counterparty names
      const verification = await compliance.verifyAuditChain(db);
      assert.equal(verification.valid, true);
      assert.ok(verification.checkedCount >= 4);

      const events = await compliance.listAuditEvents(db, "tenant_acme");
      assert.ok(!JSON.stringify(events).includes("OFAC_TEST Entity"));

      // Immutability enforced on audit_events
      await assert.rejects(
        () => db.execute("DELETE FROM audit_events"),
        /append-only/i,
      );
    } finally {
      await db.close();
    }
  });
});
