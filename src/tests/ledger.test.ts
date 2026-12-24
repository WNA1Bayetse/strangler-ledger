import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SqliteDatabaseClient } from "../infrastructure/db/sqlite-store.js";
import { LedgerService } from "../modules/ledger/service.js";
import { executeIdempotent } from "../modules/outbox/idempotency.js";
import { ConflictError, UnprocessableError, ValidationError } from "../domain/errors.js";

async function setupLedger() {
  const db = new SqliteDatabaseClient(":memory:");
  await db.migrate();
  const ledger = new LedgerService();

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
  const alice = await db.withTransaction((tx) =>
    ledger.createAccount(tx, {
      tenantId: "tenant_acme",
      code: "2000-ALICE-USD",
      name: "Alice Wallet",
      accountType: "LIABILITY",
      currency: "USD",
    }),
  );
  const bob = await db.withTransaction((tx) =>
    ledger.createAccount(tx, {
      tenantId: "tenant_acme",
      code: "2001-BOB-USD",
      name: "Bob Wallet",
      accountType: "LIABILITY",
      currency: "USD",
    }),
  );

  // Fund Alice with $1,000.00 (DR Treasury, CR Alice Liability)
  await db.withTransaction((tx) =>
    ledger.postJournalEntry(tx, {
      tenantId: "tenant_acme",
      reference: "FUND-ALICE-1",
      description: "Initial deposit funding for Alice",
      entryType: "OPENING",
      postedBy: "system",
      postings: [
        { accountId: treasury.id, direction: "DEBIT", amountMinor: 100_000n },
        { accountId: alice.id, direction: "CREDIT", amountMinor: 100_000n },
      ],
    }),
  );

  return { db, ledger, treasury, alice, bob };
}

describe("Ledger Core — Double-Entry & Immutability", () => {
  it("derives balances strictly from append-only postings and maintains zero trial balance", async () => {
    const { db, ledger, alice, bob } = await setupLedger();
    try {
      await db.withTransaction((tx) =>
        ledger.postJournalEntry(tx, {
          tenantId: "tenant_acme",
          reference: "PAY-1",
          description: "Alice pays Bob $250.50",
          postedBy: "op_1",
          postings: [
            { accountId: alice.id, direction: "DEBIT", amountMinor: 25_050n },
            { accountId: bob.id, direction: "CREDIT", amountMinor: 25_050n },
          ],
        }),
      );

      const aliceBal = await ledger.getDerivedBalance(db, alice.id);
      const bobBal = await ledger.getDerivedBalance(db, bob.id);
      assert.equal(aliceBal.balanceMinor, "74950");
      assert.equal(aliceBal.formatted, "USD 749.50");
      assert.equal(bobBal.balanceMinor, "25050");

      const tb = await ledger.getTrialBalance(db, "tenant_acme");
      assert.equal(tb.length, 1);
      assert.equal(tb[0]?.isBalanced, true);
      assert.equal(tb[0]?.netDeltaMinor, "0");

      // Verify schema has NO mutable balance column on accounts
      const cols = await db.query<{ name: string }>("PRAGMA table_info(accounts)");
      const colNames = cols.map((c) => c.name.toLowerCase());
      assert.ok(!colNames.includes("balance"));
      assert.ok(!colNames.includes("balance_minor"));
    } finally {
      await db.close();
    }
  });

  it("rejects unbalanced journal entries and floating-point amounts", async () => {
    const { db, ledger, alice, bob } = await setupLedger();
    try {
      await assert.rejects(
        () =>
          db.withTransaction((tx) =>
            ledger.postJournalEntry(tx, {
              tenantId: "tenant_acme",
              reference: "BAD-UNBAL",
              description: "Unbalanced entry",
              postedBy: "op_1",
              postings: [
                { accountId: alice.id, direction: "DEBIT", amountMinor: 1000n },
                { accountId: bob.id, direction: "CREDIT", amountMinor: 999n },
              ],
            }),
          ),
        UnprocessableError,
      );

      await assert.rejects(
        () =>
          db.withTransaction((tx) =>
            ledger.postJournalEntry(tx, {
              tenantId: "tenant_acme",
              reference: "BAD-FLOAT",
              description: "Floating point rejected",
              postedBy: "op_1",
              postings: [
                { accountId: alice.id, direction: "DEBIT", amountMinor: 10.5 },
                { accountId: bob.id, direction: "CREDIT", amountMinor: 10.5 },
              ],
            }),
          ),
        ValidationError,
      );
    } finally {
      await db.close();
    }
  });

  it("enforces database-level immutability on journal_entries and postings", async () => {
    const { db, ledger, alice } = await setupLedger();
    try {
      await assert.rejects(
        () => db.execute("UPDATE journal_entries SET description = 'tampered'"),
        /append-only/i,
      );
      await assert.rejects(
        () => db.execute("DELETE FROM postings"),
        /append-only/i,
      );
      const aliceBal = await ledger.getDerivedBalance(db, alice.id);
      assert.equal(aliceBal.balanceMinor, "100000");
    } finally {
      await db.close();
    }
  });

  it("prevents overdraft and supports compensating reversal entries", async () => {
    const { db, ledger, alice, bob } = await setupLedger();
    try {
      await assert.rejects(
        () =>
          db.withTransaction((tx) =>
            ledger.postJournalEntry(tx, {
              tenantId: "tenant_acme",
              reference: "OVERDRAFT-1",
              description: "Exceeds Alice balance",
              postedBy: "op_1",
              postings: [
                { accountId: alice.id, direction: "DEBIT", amountMinor: 150_000n },
                { accountId: bob.id, direction: "CREDIT", amountMinor: 150_000n },
              ],
            }),
          ),
        (err: unknown) => err instanceof UnprocessableError && err.code === "INSUFFICIENT_FUNDS",
      );

      const original = await db.withTransaction((tx) =>
        ledger.postJournalEntry(tx, {
          tenantId: "tenant_acme",
          reference: "PAY-REV-SRC",
          description: "Payment to be reversed",
          postedBy: "op_1",
          postings: [
            { accountId: alice.id, direction: "DEBIT", amountMinor: 30_000n },
            { accountId: bob.id, direction: "CREDIT", amountMinor: 30_000n },
          ],
        }),
      );

      await db.withTransaction((tx) =>
        ledger.reverseJournalEntry(tx, original.id, "op_2", "Customer dispute"),
      );

      assert.equal((await ledger.getDerivedBalance(db, alice.id)).balanceMinor, "100000");
      assert.equal((await ledger.getDerivedBalance(db, bob.id)).balanceMinor, "0");

      await assert.rejects(
        () =>
          db.withTransaction((tx) =>
            ledger.reverseJournalEntry(tx, original.id, "op_2", "Double reversal"),
          ),
        ConflictError,
      );
    } finally {
      await db.close();
    }
  });

  it("enforces strict idempotency replay and detects payload-mutation conflicts", async () => {
    const { db, ledger, alice, bob } = await setupLedger();
    try {
      const payload = { from: alice.id, to: bob.id, amountMinor: "12500", currency: "USD" };

      const first = await db.withTransaction((tx) =>
        executeIdempotent(
          tx,
          {
            tenantId: "tenant_acme",
            endpoint: "POST /api/v1/ledger/entries",
            idempotencyKey: "idem-ledger-001",
            requestBody: payload,
          },
          async () => {
            const entry = await ledger.postJournalEntry(tx, {
              tenantId: "tenant_acme",
              reference: "IDEM-1",
              description: "Idempotent posting",
              idempotencyKey: "idem-ledger-001",
              postedBy: "op_1",
              postings: [
                { accountId: alice.id, direction: "DEBIT", amountMinor: 12_500n },
                { accountId: bob.id, direction: "CREDIT", amountMinor: 12_500n },
              ],
            });
            return { statusCode: 201, body: entry };
          },
        ),
      );

      const second = await db.withTransaction((tx) =>
        executeIdempotent<{ id: string }>(
          tx,
          {
            tenantId: "tenant_acme",
            endpoint: "POST /api/v1/ledger/entries",
            idempotencyKey: "idem-ledger-001",
            requestBody: payload,
          },
          async () => {
            throw new Error("Should never execute on replay");
          },
        ),
      );

      assert.equal(first.replayed, false);
      assert.equal(second.replayed, true);
      assert.equal(second.body.id, first.body.id);
      assert.equal((await ledger.getDerivedBalance(db, bob.id)).balanceMinor, "12500");

      await assert.rejects(
        () =>
          db.withTransaction((tx) =>
            executeIdempotent(
              tx,
              {
                tenantId: "tenant_acme",
                endpoint: "POST /api/v1/ledger/entries",
                idempotencyKey: "idem-ledger-001",
                requestBody: { ...payload, amountMinor: "99999" },
              },
              async () => ({ statusCode: 201, body: {} }),
            ),
          ),
        (err: unknown) =>
          err instanceof ConflictError && err.code === "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH",
      );
    } finally {
      await db.close();
    }
  });
});
