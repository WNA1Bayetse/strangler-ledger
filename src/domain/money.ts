import { ValidationError } from "./errors.js";

const ISO_CURRENCY_RE = /^[A-Z]{3}$/;

export type AccountType = "ASSET" | "LIABILITY" | "EQUITY" | "REVENUE" | "EXPENSE";
export type PostingDirection = "DEBIT" | "CREDIT";

export function assertValidCurrency(currency: string): string {
  const normalized = currency.trim().toUpperCase();
  if (!ISO_CURRENCY_RE.test(normalized)) {
    throw new ValidationError(`Invalid ISO 4217 currency code: "${currency}"`);
  }
  return normalized;
}

/**
 * Strictly parses positive integer minor units (e.g., cents).
 * Rejects floating-point numbers, negative numbers, zero, and unsafe strings.
 */
export function parsePositiveMinorUnits(input: unknown, field = "amountMinor"): bigint {
  if (typeof input === "bigint") {
    if (input <= 0n) {
      throw new ValidationError(`${field} must be a positive integer in minor units`);
    }
    return input;
  }
  if (typeof input === "number") {
    if (!Number.isSafeInteger(input) || input <= 0) {
      throw new ValidationError(`${field} must be a positive safe integer in minor units (no decimals/floats)`);
    }
    return BigInt(input);
  }
  if (typeof input === "string" && /^[1-9]\d*$/.test(input.trim())) {
    return BigInt(input.trim());
  }
  throw new ValidationError(`${field} must be a positive integer string or safe integer in minor units`);
}

export function formatMinorUnits(amountMinor: bigint, currency: string): string {
  const sign = amountMinor < 0n ? "-" : "";
  const abs = amountMinor < 0n ? -amountMinor : amountMinor;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, "0");
  return `${sign}${currency} ${whole.toString()}.${frac}`;
}

/**
 * Accounting normal balance calculation from cumulative debits and credits.
 * ASSET / EXPENSE: normal debit balance (debits - credits)
 * LIABILITY / EQUITY / REVENUE: normal credit balance (credits - debits)
 */
export function deriveNormalBalance(
  accountType: AccountType,
  totalDebitsMinor: bigint,
  totalCreditsMinor: bigint,
): bigint {
  if (accountType === "ASSET" || accountType === "EXPENSE") {
    return totalDebitsMinor - totalCreditsMinor;
  }
  return totalCreditsMinor - totalDebitsMinor;
}

export function isCreditNormal(accountType: AccountType): boolean {
  return accountType === "LIABILITY" || accountType === "EQUITY" || accountType === "REVENUE";
}
