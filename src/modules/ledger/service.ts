import { newId, nowIso } from "../../domain/canonical.js";
import { ConflictError, NotFoundError, UnprocessableError, ValidationError } from "../../domain/errors.js";
import {
  assertValidCurrency,
  deriveNormalBalance,
  formatMinorUnits,
  parsePositiveMinorUnits,
  type AccountType,
  type PostingDirection,
} from "../../domain/money.js";
import type {
  Account,
  DerivedBalance,
  EntryType,
  JournalEntry,
  Posting,
  TrialBalanceRow,
} from "../../domain/types.js";
import type { SqlExecutor } from "../../infrastructure/db/types.js";

export interface CreateAccountInput {
  id?: string;
  tenantId: string;
  code: string;
  name: string;
  accountType: AccountType;
  currency: string;
  allowOverdraft?: boolean;
  metadata?: Record<string, unknown>;
}

export interface PostingDraft {
  accountId: string;
  direction: PostingDirection;
  amountMinor: string | number | bigint;
  currency?: string;
}

export interface PostJournalEntryInput {
  tenantId: string;
  reference: string;
  description: string;
  entryType?: EntryType;
  reversesEntryId?: string | null;
  idempotencyKey?: string | null;
  metadata?: Record<string, unknown>;
  postedBy: string;
  postings: PostingDraft[];
  enforceNoOverdraft?: boolean;
}

const VALID_ACCOUNT_TYPES = new Set<AccountType>(["ASSET", "LIABILITY", "EQUITY", "REVENUE", "EXPENSE"]);

function mapAccountRow(row: Record<string, unknown>): Account {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    code: String(row.code),
    name: String(row.name),
    accountType: String(row.account_type) as AccountType,
    currency: String(row.currency).trim(),
    status: String(row.status) as Account["status"],
    allowOverdraft: Boolean(row.allow_overdraft === true || row.allow_overdraft === 1),
    metadata:
      typeof row.metadata_json === "string"
        ? (JSON.parse(row.metadata_json) as Record<string, unknown>)
        : ((row.metadata_json as Record<string, unknown>) ?? {}),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

function mapPostingRow(row: Record<string, unknown>): Posting {
  return {
    seq: Number(row.seq),
    id: String(row.id),
    journalEntryId: String(row.journal_entry_id),
    accountId: String(row.account_id),
    tenantId: String(row.tenant_id),
    direction: String(row.direction) as PostingDirection,
    amountMinor: String(row.amount_minor),
    currency: String(row.currency).trim(),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export class LedgerService {
  async createAccount(tx: SqlExecutor, input: CreateAccountInput): Promise<Account> {
    if (!input.code.trim() || !input.name.trim()) {
      throw new ValidationError("Account code and name are required");
    }
    if (!VALID_ACCOUNT_TYPES.has(input.accountType)) {
      throw new ValidationError(`Invalid accountType: ${input.accountType}`);
    }
    const currency = assertValidCurrency(input.currency);
    const id = input.id ?? newId("acct");
    const createdAt = nowIso();
    const metadataJson = JSON.stringify(input.metadata ?? {});

    try {
      await tx.execute(
        `INSERT INTO accounts (
          id, tenant_id, code, name, account_type, currency, status, allow_overdraft, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`,
        [
          id,
          input.tenantId,
          input.code.trim().toUpperCase(),
          input.name.trim(),
          input.accountType,
          currency,
          Boolean(input.allowOverdraft),
          metadataJson,
          createdAt,
        ],
      );
    } catch (err) {
      const msg = (err as Error).message ?? "";
      if (msg.includes("UNIQUE") || msg.includes("duplicate key")) {
        throw new ConflictError(
          "ACCOUNT_ALREADY_EXISTS",
          `Account code '${input.code}' already exists for tenant '${input.tenantId}'`,
        );
      }
      throw err;
    }

    return this.getAccountById(tx, id);
  }

  async getAccountById(tx: SqlExecutor, accountId: string): Promise<Account> {
    const row = await tx.queryOne<Record<string, unknown>>(
      "SELECT * FROM accounts WHERE id = ?",
      [accountId],
    );
    if (!row) {
      throw new NotFoundError("ACCOUNT_NOT_FOUND", `Account '${accountId}' not found`);
    }
    return mapAccountRow(row);
  }

  async listAccounts(tx: SqlExecutor, tenantId: string | null): Promise<Account[]> {
    const rows = tenantId
      ? await tx.query<Record<string, unknown>>(
          "SELECT * FROM accounts WHERE tenant_id = ? ORDER BY created_at ASC, code ASC",
          [tenantId],
        )
      : await tx.query<Record<string, unknown>>(
          "SELECT * FROM accounts ORDER BY tenant_id ASC, code ASC",
        );
    return rows.map(mapAccountRow);
  }

  /**
   * Derives the authoritative account balance directly from append-only postings.
   * Never reads a mutable balance column.
   */
  async getDerivedBalance(
    tx: SqlExecutor,
    accountId: string,
    currencyOverride?: string,
  ): Promise<DerivedBalance> {
    const account = await this.getAccountById(tx, accountId);
    const currency = currencyOverride ? assertValidCurrency(currencyOverride) : account.currency;

    const row = await tx.queryOne<Record<string, unknown>>(
      `SELECT
         COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount_minor ELSE 0 END), 0) AS total_debits,
         COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount_minor ELSE 0 END), 0) AS total_credits,
         COUNT(*) AS posting_count
       FROM postings
       WHERE account_id = ? AND currency = ?`,
      [accountId, currency],
    );

    const totalDebits = BigInt(String(row?.total_debits ?? "0"));
    const totalCredits = BigInt(String(row?.total_credits ?? "0"));
    const postingCount = Number(row?.posting_count ?? 0);
    const balance = deriveNormalBalance(account.accountType, totalDebits, totalCredits);

    return {
      accountId: account.id,
      tenantId: account.tenantId,
      currency,
      accountType: account.accountType,
      totalDebitsMinor: totalDebits.toString(),
      totalCreditsMinor: totalCredits.toString(),
      balanceMinor: balance.toString(),
      formatted: formatMinorUnits(balance, currency),
      postingCount,
      derivedAt: nowIso(),
    };
  }

  /**
   * Posts an immutable balanced double-entry journal entry.
   * Must be invoked inside a database transaction (`db.withTransaction`).
   */
  async postJournalEntry(tx: SqlExecutor, input: PostJournalEntryInput): Promise<JournalEntry> {
    if (!input.reference.trim() || !input.description.trim()) {
      throw new ValidationError("Journal entry reference and description are required");
    }
    if (!Array.isArray(input.postings) || input.postings.length < 2) {
      throw new ValidationError("Double-entry journal requires at least 2 postings");
    }

    const normalizedPostings: Array<{
      account: Account;
      direction: PostingDirection;
      amountMinor: bigint;
      currency: string;
    }> = [];

    const netByCurrency = new Map<string, bigint>();
    const deltaByAccount = new Map<string, { account: Account; debit: bigint; credit: bigint }>();

    // Lock involved accounts in deterministic order on PostgreSQL to prevent deadlocks & lost updates
    const sortedAccountIds = [...new Set(input.postings.map((p) => p.accountId))].sort();
    const accountMap = new Map<string, Account>();

    for (const accountId of sortedAccountIds) {
      const sql =
        tx.dialect === "postgres"
          ? "SELECT * FROM accounts WHERE id = ? FOR UPDATE"
          : "SELECT * FROM accounts WHERE id = ?";
      const row = await tx.queryOne<Record<string, unknown>>(sql, [accountId]);
      if (!row) {
        throw new NotFoundError("ACCOUNT_NOT_FOUND", `Account '${accountId}' not found`);
      }
      const account = mapAccountRow(row);
      if (account.tenantId !== input.tenantId) {
        throw new UnprocessableError(
          "CROSS_TENANT_POSTING_DENIED",
          `Account '${accountId}' does not belong to tenant '${input.tenantId}'`,
        );
      }
      if (account.status !== "ACTIVE") {
        throw new UnprocessableError(
          "ACCOUNT_NOT_ACTIVE",
          `Account '${account.code}' is ${account.status} and cannot accept postings`,
        );
      }
      accountMap.set(accountId, account);
    }

    for (const draft of input.postings) {
      if (draft.direction !== "DEBIT" && draft.direction !== "CREDIT") {
        throw new ValidationError(`Invalid posting direction: ${String(draft.direction)}`);
      }
      const account = accountMap.get(draft.accountId)!;
      const currency = assertValidCurrency(draft.currency ?? account.currency);
      if (currency !== account.currency) {
        throw new ValidationError(
          `Posting currency '${currency}' does not match account '${account.code}' currency '${account.currency}'`,
        );
      }
      const amountMinor = parsePositiveMinorUnits(draft.amountMinor, "posting.amountMinor");

      normalizedPostings.push({ account, direction: draft.direction, amountMinor, currency });

      const currentNet = netByCurrency.get(currency) ?? 0n;
      netByCurrency.set(
        currency,
        draft.direction === "DEBIT" ? currentNet + amountMinor : currentNet - amountMinor,
      );

      const acctDelta = deltaByAccount.get(account.id) ?? { account, debit: 0n, credit: 0n };
      if (draft.direction === "DEBIT") acctDelta.debit += amountMinor;
      else acctDelta.credit += amountMinor;
      deltaByAccount.set(account.id, acctDelta);
    }

    // Double-entry invariant: debits == credits per currency
    for (const [currency, delta] of netByCurrency.entries()) {
      if (delta !== 0n) {
        throw new UnprocessableError(
          "UNBALANCED_JOURNAL_ENTRY",
          `Journal entry is unbalanced for ${currency}: debit-credit delta = ${delta.toString()} minor units`,
          { currency, deltaMinor: delta.toString() },
        );
      }
    }

    // Enforce derived balance sufficiency when overdraft is disallowed
    if (input.enforceNoOverdraft !== false) {
      for (const { account, debit, credit } of deltaByAccount.values()) {
        if (account.allowOverdraft) continue;
        const current = await this.getDerivedBalance(tx, account.id, account.currency);
        const projected =
          BigInt(current.balanceMinor) + deriveNormalBalance(account.accountType, debit, credit);
        if (projected < 0n) {
          throw new UnprocessableError(
            "INSUFFICIENT_FUNDS",
            `Account '${account.code}' has insufficient funds (current=${current.balanceMinor}, projected=${projected.toString()})`,
            {
              accountId: account.id,
              currency: account.currency,
              currentBalanceMinor: current.balanceMinor,
              projectedBalanceMinor: projected.toString(),
            },
          );
        }
      }
    }

    const entryId = newId("je");
    const postedAt = nowIso();
    const entryType: EntryType = input.entryType ?? "STANDARD";

    try {
      await tx.execute(
        `INSERT INTO journal_entries (
          id, tenant_id, reference, description, entry_type, reverses_entry_id,
          idempotency_key, metadata_json, posted_by, posted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          entryId,
          input.tenantId,
          input.reference.trim(),
          input.description.trim(),
          entryType,
          input.reversesEntryId ?? null,
          input.idempotencyKey ?? null,
          JSON.stringify(input.metadata ?? {}),
          input.postedBy,
          postedAt,
        ],
      );
    } catch (err) {
      const msg = (err as Error).message ?? "";
      if (msg.includes("UNIQUE") || msg.includes("duplicate key")) {
        throw new ConflictError(
          "DUPLICATE_JOURNAL_REFERENCE",
          `Journal entry reference '${input.reference}' already exists for tenant '${input.tenantId}'`,
        );
      }
      throw err;
    }

    for (const p of normalizedPostings) {
      await tx.execute(
        `INSERT INTO postings (
          id, journal_entry_id, account_id, tenant_id, direction, amount_minor, currency, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          newId("pst"),
          entryId,
          p.account.id,
          input.tenantId,
          p.direction,
          p.amountMinor,
          p.currency,
          postedAt,
        ],
      );
    }

    return this.getJournalEntryById(tx, entryId);
  }

  /**
   * Reverses an immutable journal entry by posting a compensating mirror entry
   * (every DEBIT becomes CREDIT, every CREDIT becomes DEBIT).
   */
  async reverseJournalEntry(
    tx: SqlExecutor,
    originalEntryId: string,
    actorId: string,
    reason: string,
    idempotencyKey?: string,
  ): Promise<JournalEntry> {
    const original = await this.getJournalEntryById(tx, originalEntryId);
    const existing = await tx.queryOne<{ id: string }>(
      "SELECT id FROM journal_entries WHERE reverses_entry_id = ?",
      [originalEntryId],
    );
    if (existing) {
      throw new ConflictError(
        "ENTRY_ALREADY_REVERSED",
        `Journal entry '${originalEntryId}' was already reversed by '${existing.id}'`,
      );
    }

    return this.postJournalEntry(tx, {
      tenantId: original.tenantId,
      reference: `REV-${original.reference}`,
      description: `Reversal of ${original.reference}: ${reason}`,
      entryType: "REVERSAL",
      reversesEntryId: original.id,
      idempotencyKey: idempotencyKey ?? null,
      postedBy: actorId,
      enforceNoOverdraft: false,
      metadata: { reversedEntryId: original.id, reason },
      postings: original.postings.map((p) => ({
        accountId: p.accountId,
        direction: p.direction === "DEBIT" ? "CREDIT" : "DEBIT",
        amountMinor: p.amountMinor,
        currency: p.currency,
      })),
    });
  }

  async getJournalEntryById(tx: SqlExecutor, entryId: string): Promise<JournalEntry> {
    const row = await tx.queryOne<Record<string, unknown>>(
      "SELECT * FROM journal_entries WHERE id = ?",
      [entryId],
    );
    if (!row) {
      throw new NotFoundError("JOURNAL_ENTRY_NOT_FOUND", `Journal entry '${entryId}' not found`);
    }
    const postingRows = await tx.query<Record<string, unknown>>(
      "SELECT * FROM postings WHERE journal_entry_id = ? ORDER BY seq ASC",
      [entryId],
    );
    return {
      seq: Number(row.seq),
      id: String(row.id),
      tenantId: String(row.tenant_id),
      reference: String(row.reference),
      description: String(row.description),
      entryType: String(row.entry_type) as EntryType,
      reversesEntryId: row.reverses_entry_id ? String(row.reverses_entry_id) : null,
      idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
      metadata:
        typeof row.metadata_json === "string"
          ? (JSON.parse(row.metadata_json) as Record<string, unknown>)
          : ((row.metadata_json as Record<string, unknown>) ?? {}),
      postedBy: String(row.posted_by),
      postedAt: row.posted_at instanceof Date ? row.posted_at.toISOString() : String(row.posted_at),
      postings: postingRows.map(mapPostingRow),
    };
  }

  async listJournalEntries(
    tx: SqlExecutor,
    tenantId: string | null,
    limit = 50,
  ): Promise<JournalEntry[]> {
    const safeLimit = Math.min(Math.max(limit, 1), 200);
    const rows = tenantId
      ? await tx.query<Record<string, unknown>>(
          "SELECT id FROM journal_entries WHERE tenant_id = ? ORDER BY seq DESC LIMIT ?",
          [tenantId, safeLimit],
        )
      : await tx.query<Record<string, unknown>>(
          "SELECT id FROM journal_entries ORDER BY seq DESC LIMIT ?",
          [safeLimit],
        );
    const entries: JournalEntry[] = [];
    for (const r of rows) {
      entries.push(await this.getJournalEntryById(tx, String(r.id)));
    }
    return entries;
  }

  async getTrialBalance(tx: SqlExecutor, tenantId: string | null): Promise<TrialBalanceRow[]> {
    const rows = tenantId
      ? await tx.query<Record<string, unknown>>(
          `SELECT
             currency,
             COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount_minor ELSE 0 END), 0) AS total_debits,
             COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount_minor ELSE 0 END), 0) AS total_credits
           FROM postings
           WHERE tenant_id = ?
           GROUP BY currency
           ORDER BY currency ASC`,
          [tenantId],
        )
      : await tx.query<Record<string, unknown>>(
          `SELECT
             currency,
             COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount_minor ELSE 0 END), 0) AS total_debits,
             COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount_minor ELSE 0 END), 0) AS total_credits
           FROM postings
           GROUP BY currency
           ORDER BY currency ASC`,
        );

    return rows.map((r) => {
      const debits = BigInt(String(r.total_debits ?? "0"));
      const credits = BigInt(String(r.total_credits ?? "0"));
      const delta = debits - credits;
      return {
        currency: String(r.currency).trim(),
        totalDebitsMinor: debits.toString(),
        totalCreditsMinor: credits.toString(),
        netDeltaMinor: delta.toString(),
        isBalanced: delta === 0n,
      };
    });
  }
}
