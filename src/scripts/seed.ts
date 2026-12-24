import { pathToFileURL } from "node:url";
import { createApiContext } from "../api/server.js";
import { createDatabaseClient } from "../infrastructure/db/factory.js";
import type { DatabaseClient } from "../infrastructure/db/types.js";

export async function seedDemoData(db: DatabaseClient): Promise<void> {
  const ctx = createApiContext(db);
  const tenantId = "tenant_acme";

  const existing = await ctx.ledger.listAccounts(db, tenantId);
  if (existing.length > 0) {
    return; // Idempotent seed
  }

  const admin = ctx.auth.issueToken({
    sub: "alice.treasury@acme.test",
    tenantId,
    role: "platform_admin",
  }).principal;

  const treasury = await db.withTransaction((tx) =>
    ctx.ledger.createAccount(tx, {
      tenantId,
      code: "1000-TREASURY-USD",
      name: "Partner Settlement Vault",
      accountType: "ASSET",
      currency: "USD",
      allowOverdraft: true,
    }),
  );
  const clearing = await db.withTransaction((tx) =>
    ctx.ledger.createAccount(tx, {
      tenantId,
      code: "2100-CLEARING-USD",
      name: "Rail Clearing Suspense",
      accountType: "LIABILITY",
      currency: "USD",
      allowOverdraft: true,
    }),
  );
  const feeExpense = await db.withTransaction((tx) =>
    ctx.ledger.createAccount(tx, {
      tenantId,
      code: "5000-RAIL-FEES-USD",
      name: "Partner Rail Wire Fees",
      accountType: "EXPENSE",
      currency: "USD",
      allowOverdraft: true,
    }),
  );
  const merchant = await db.withTransaction((tx) =>
    ctx.ledger.createAccount(tx, {
      tenantId,
      code: "2000-MERCHANT-OPS",
      name: "Northwind Operating Wallet",
      accountType: "LIABILITY",
      currency: "USD",
    }),
  );
  const supplier = await db.withTransaction((tx) =>
    ctx.ledger.createAccount(tx, {
      tenantId,
      code: "2001-VENDOR-POOL",
      name: "Approved Vendor Settlement",
      accountType: "LIABILITY",
      currency: "USD",
    }),
  );

  // Initial funding ($250,000.00)
  await db.withTransaction((tx) =>
    ctx.ledger.postJournalEntry(tx, {
      tenantId,
      reference: "OPENING-FUND-2026",
      description: "Opening partner bank reserve deposit",
      entryType: "OPENING",
      postedBy: admin.sub,
      postings: [
        { accountId: treasury.id, direction: "DEBIT", amountMinor: 25_000_000n },
        { accountId: merchant.id, direction: "CREDIT", amountMinor: 25_000_000n },
      ],
    }),
  );

  // Normal settled transfer
  const t1 = await db.withTransaction((tx) =>
    ctx.transfers.initiateTransfer(tx, admin, "seed-idem-txf-settled-001", {
      sourceAccountId: merchant.id,
      destinationAccountId: supplier.id,
      clearingAccountId: clearing.id,
      amountMinor: "450000",
      currency: "USD",
      description: "Invoice INV-2026-8841 settlement",
      counterpartyName: "Contoso Cloud Hosting",
    }),
  );
  // Transfer with fee discrepancy on statement
  const t2 = await db.withTransaction((tx) =>
    ctx.transfers.initiateTransfer(tx, admin, "seed-idem-txf-mismatch-002", {
      sourceAccountId: merchant.id,
      destinationAccountId: supplier.id,
      clearingAccountId: clearing.id,
      amountMinor: "125000",
      currency: "USD",
      description: "Cross-border supplier payout",
      counterpartyName: "EuroLogistics GmbH",
    }),
  );
  // Compliance-held structuring transfer
  await db.withTransaction((tx) =>
    ctx.transfers.initiateTransfer(tx, admin, "seed-idem-txf-hold-003", {
      sourceAccountId: merchant.id,
      destinationAccountId: supplier.id,
      clearingAccountId: clearing.id,
      amountMinor: "985000",
      currency: "USD",
      description: "Urgent payout near threshold",
      counterpartyName: "Apex Advisory Partners",
    }),
  );

  await ctx.worker.runOnce();

  const tr1 = await ctx.transfers.getTransferById(db, t1.body.transfer.id);
  const tr2 = await ctx.transfers.getTransferById(db, t2.body.transfer.id);

  await db.withTransaction((tx) => ctx.transfers.settleTransfer(tx, tr1.id, "seed:partner-webhook"));

  // Run an initial reconciliation batch with injected mismatch, duplicate & orphan
  await db.withTransaction((tx) =>
    ctx.recon.runReconciliation(tx, admin, {
      rail: tr1.selectedRail,
      statementRef: "CAMT053-2026-12-24-AM",
      slaMinutes: 30,
      records: [
        {
          externalRef: tr1.railReference!,
          transferId: tr1.id,
          amountMinor: "450000",
          currency: "USD",
          railStatus: "SETTLED",
          valueDate: "2026-12-24",
        },
        {
          externalRef: tr2.railReference!,
          transferId: tr2.id,
          amountMinor: "124750",
          currency: "USD",
          railStatus: "SETTLED",
          valueDate: "2026-12-24",
        },
        {
          externalRef: tr1.railReference!,
          transferId: tr1.id,
          amountMinor: "450000",
          currency: "USD",
          railStatus: "SETTLED",
          valueDate: "2026-12-24",
        },
        {
          externalRef: "LEG-ORPHAN-7721",
          transferId: null,
          amountMinor: "8900",
          currency: "USD",
          railStatus: "SETTLED",
          valueDate: "2026-12-24",
        },
      ],
    }),
  );

  // Record a tiny sample fee expense entry so chart of accounts looks lively
  await db.withTransaction((tx) =>
    ctx.ledger.postJournalEntry(tx, {
      tenantId,
      reference: "FEE-BATCH-2026-12",
      description: "Monthly partner API platform fee",
      entryType: "FEE",
      postedBy: admin.sub,
      postings: [
        { accountId: feeExpense.id, direction: "DEBIT", amountMinor: 1500n },
        { accountId: clearing.id, direction: "CREDIT", amountMinor: 1500n },
      ],
    }),
  );
}

async function main() {
  const db = createDatabaseClient();
  try {
    await db.migrate();
    await seedDemoData(db);
    console.log(`[seed] demo dataset ready (driver=${db.dialect})`);
  } finally {
    await db.close();
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  main().catch((err) => {
    console.error("[seed] failed", err);
    process.exit(1);
  });
}
