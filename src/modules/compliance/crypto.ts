import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync } from "node:crypto";

export interface EncryptedEnvelope {
  keyId: string;
  ivB64: string;
  authTagB64: string;
  ciphertextB64: string;
}

const SENSITIVE_KEY_RE =
  /(password|secret|token|authorization|pan|cardnumber|cvv|cvc|ssn|taxid|iban|accountnumber|routingnumber|email|phone|dob|birthdate|counterpartyname|apikey)/i;

/**
 * Field-level AES-256-GCM envelope encryption + deterministic HMAC blind index
 * for PII boundaries (ADR-0004, PCI DSS v4.0 Req 3.5, GDPR Art. 32).
 */
export class PiiCryptoService {
  private readonly keys = new Map<string, Buffer>();
  private readonly activeKeyId: string;
  private readonly blindIndexKey: Buffer;

  constructor(options: { masterKey?: string; activeKeyId?: string; blindIndexSecret?: string } = {}) {
    const master = options.masterKey ?? process.env.PII_MASTER_KEY ?? "dev-only-pii-master-key-change-in-prod-32b";
    this.activeKeyId = options.activeKeyId ?? process.env.PII_ACTIVE_KEY_ID ?? "kek-v1";
    const blindSecret =
      options.blindIndexSecret ?? process.env.PII_BLIND_INDEX_KEY ?? "dev-only-blind-index-secret-change-in-prod";

    const derived = scryptSync(master, `strangler-ledger:${this.activeKeyId}`, 32);
    this.keys.set(this.activeKeyId, derived);
    this.blindIndexKey = scryptSync(blindSecret, "strangler-ledger:blind-index", 32);
  }

  encrypt(plaintext: string): EncryptedEnvelope {
    const key = this.keys.get(this.activeKeyId);
    if (!key) throw new Error(`Unknown encryption keyId: ${this.activeKeyId}`);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return {
      keyId: this.activeKeyId,
      ivB64: iv.toString("base64"),
      authTagB64: authTag.toString("base64"),
      ciphertextB64: ciphertext.toString("base64"),
    };
  }

  serializeEnvelope(env: EncryptedEnvelope): string {
    return `enc:${env.keyId}:${env.ivB64}:${env.authTagB64}:${env.ciphertextB64}`;
  }

  encryptToToken(plaintext: string): string {
    return this.serializeEnvelope(this.encrypt(plaintext));
  }

  decrypt(env: EncryptedEnvelope): string {
    const key = this.keys.get(env.keyId);
    if (!key) {
      throw new Error(`Decryption key '${env.keyId}' not loaded`);
    }
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(env.ivB64, "base64"));
    decipher.setAuthTag(Buffer.from(env.authTagB64, "base64"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(env.ciphertextB64, "base64")),
      decipher.final(),
    ]);
    return plaintext.toString("utf8");
  }

  decryptToken(token: string): string {
    const parts = token.split(":");
    if (parts.length !== 5 || parts[0] !== "enc") {
      throw new Error("Invalid encrypted envelope token format");
    }
    const [, keyId, ivB64, authTagB64, ciphertextB64] = parts as [string, string, string, string, string];
    return this.decrypt({ keyId, ivB64, authTagB64, ciphertextB64 });
  }

  /**
   * Deterministic HMAC-SHA256 blind index allowing exact-match compliance lookups
   * without storing or indexing plaintext PII.
   */
  blindIndex(normalizedValue: string): string {
    return createHmac("sha256", this.blindIndexKey)
      .update(normalizedValue.trim().toLowerCase(), "utf8")
      .digest("hex");
  }
}

/**
 * Recursively masks PII, secrets, PAN/IBAN, and token fields before audit persistence
 * or structured log emission.
 */
export function redactPii(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[TRUNCATED]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    // Mask potential card PAN sequences (13-19 digits) and emails embedded in strings
    let masked = value.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[REDACTED_EMAIL]");
    masked = masked.replace(/\b(?:\d[ -]*?){13,19}\b/g, (m) => {
      const digits = m.replace(/\D/g, "");
      return digits.length >= 13 && digits.length <= 19 ? `****-****-****-${digits.slice(-4)}` : m;
    });
    return masked;
  }
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map((item) => redactPii(item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactPii(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}
