import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { nowIso } from "../../domain/canonical.js";
import {
  ForbiddenError,
  RateLimitError,
  UnauthorizedError,
  ValidationError,
} from "../../domain/errors.js";
import type { AuthPrincipal, Role, Scope } from "../../domain/types.js";
import type { SqlExecutor } from "../../infrastructure/db/types.js";

export const ROLE_SCOPES: Record<Role, readonly Scope[]> = {
  treasury_operator: [
    "ledger:read",
    "ledger:write",
    "transfers:read",
    "transfers:write",
    "recon:read",
    "compliance:read",
  ],
  compliance_officer: [
    "ledger:read",
    "transfers:read",
    "compliance:read",
    "compliance:review",
    "audit:read",
  ],
  recon_analyst: [
    "ledger:read",
    "ledger:write",
    "transfers:read",
    "recon:read",
    "recon:write",
    "audit:read",
  ],
  auditor_readonly: [
    "ledger:read",
    "transfers:read",
    "recon:read",
    "compliance:read",
    "audit:read",
  ],
  service_worker: [
    "ledger:read",
    "ledger:write",
    "transfers:read",
    "transfers:write",
    "recon:read",
  ],
  platform_admin: [
    "ledger:read",
    "ledger:write",
    "transfers:read",
    "transfers:write",
    "recon:read",
    "recon:write",
    "compliance:read",
    "compliance:review",
    "audit:read",
    "admin:routing",
    "platform:cross_tenant",
  ],
};

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function base64UrlDecode(input: string): string {
  const padded = input.replaceAll("-", "+").replaceAll("_", "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + "=".repeat(padLen), "base64").toString("utf8");
}

export interface AuthServiceOptions {
  jwtSecret: string;
  issuer?: string;
  audience?: string;
  defaultTtlSeconds?: number;
  maxTtlSeconds?: number;
  replayWindowSeconds?: number;
}

interface JwtPayload extends AuthPrincipal {
  iss: string;
  aud: string;
}

export class AuthService {
  private readonly secret: string;
  private readonly issuer: string;
  private readonly audience: string;
  private readonly defaultTtlSeconds: number;
  private readonly maxTtlSeconds: number;
  private readonly replayWindowSeconds: number;

  constructor(options: AuthServiceOptions) {
    if (!options.jwtSecret || options.jwtSecret.length < 24) {
      throw new Error("JWT secret must be at least 24 characters long");
    }
    this.secret = options.jwtSecret;
    this.issuer = options.issuer ?? "strangler-ledger";
    this.audience = options.audience ?? "strangler-ledger-api";
    this.defaultTtlSeconds = options.defaultTtlSeconds ?? 900; // 15 minutes
    this.maxTtlSeconds = options.maxTtlSeconds ?? 900;
    this.replayWindowSeconds = options.replayWindowSeconds ?? 300; // 5 minutes
  }

  private sign(data: string): string {
    return base64UrlEncode(createHmac("sha256", this.secret).update(data, "utf8").digest());
  }

  issueToken(input: {
    sub: string;
    tenantId: string;
    role: Role;
    requestedScopes?: Scope[];
    ttlSeconds?: number;
    nowEpochSec?: number;
  }): { token: string; principal: AuthPrincipal; expiresIn: number } {
    if (!input.sub.trim() || !input.tenantId.trim()) {
      throw new ValidationError("Token subject and tenantId are required");
    }
    const allowedScopes = ROLE_SCOPES[input.role];
    if (!allowedScopes) {
      throw new ValidationError(`Unknown role: ${input.role}`);
    }

    const scopes: Scope[] = input.requestedScopes
      ? input.requestedScopes.filter((s) => allowedScopes.includes(s))
      : [...allowedScopes];

    if (input.requestedScopes && scopes.length !== input.requestedScopes.length) {
      throw new ForbiddenError(
        "SCOPE_ESCALATION_DENIED",
        `Requested scopes exceed least-privilege grant for role '${input.role}'`,
      );
    }

    const ttl = Math.min(Math.max(input.ttlSeconds ?? this.defaultTtlSeconds, 30), this.maxTtlSeconds);
    const now = input.nowEpochSec ?? Math.floor(Date.now() / 1000);
    const jti = randomBytes(16).toString("hex");

    const payload: JwtPayload = {
      iss: this.issuer,
      aud: this.audience,
      sub: input.sub.trim(),
      tenantId: input.tenantId.trim(),
      role: input.role,
      scopes,
      jti,
      iat: now,
      exp: now + ttl,
    };

    const headerB64 = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const payloadB64 = base64UrlEncode(JSON.stringify(payload));
    const sig = this.sign(`${headerB64}.${payloadB64}`);

    return {
      token: `${headerB64}.${payloadB64}.${sig}`,
      principal: {
        sub: payload.sub,
        tenantId: payload.tenantId,
        role: payload.role,
        scopes: payload.scopes,
        jti: payload.jti,
        iat: payload.iat,
        exp: payload.exp,
      },
      expiresIn: ttl,
    };
  }

  async verifyToken(
    db: SqlExecutor,
    token: string,
    nowEpochSec: number = Math.floor(Date.now() / 1000),
  ): Promise<AuthPrincipal> {
    const parts = token.split(".");
    if (parts.length !== 3) {
      throw new UnauthorizedError("INVALID_TOKEN", "Malformed JWT");
    }
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

    const expectedSig = this.sign(`${headerB64}.${payloadB64}`);
    const sigBuf = Buffer.from(sigB64, "utf8");
    const expectedBuf = Buffer.from(expectedSig, "utf8");
    if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
      throw new UnauthorizedError("INVALID_SIGNATURE", "JWT signature verification failed");
    }

    let header: { alg?: string; typ?: string };
    let payload: Partial<JwtPayload>;
    try {
      header = JSON.parse(base64UrlDecode(headerB64)) as { alg?: string; typ?: string };
      payload = JSON.parse(base64UrlDecode(payloadB64)) as Partial<JwtPayload>;
    } catch {
      throw new UnauthorizedError("INVALID_TOKEN", "Unable to decode JWT payload");
    }

    if (header.alg !== "HS256" || header.typ !== "JWT") {
      throw new UnauthorizedError("INVALID_ALG", "Only HS256 JWT tokens are accepted");
    }
    if (payload.iss !== this.issuer || payload.aud !== this.audience) {
      throw new UnauthorizedError("INVALID_CLAIMS", "JWT issuer or audience mismatch");
    }
    if (
      typeof payload.sub !== "string" ||
      typeof payload.tenantId !== "string" ||
      typeof payload.role !== "string" ||
      typeof payload.jti !== "string" ||
      typeof payload.iat !== "number" ||
      typeof payload.exp !== "number" ||
      !Array.isArray(payload.scopes)
    ) {
      throw new UnauthorizedError("INVALID_CLAIMS", "Missing required JWT claims");
    }
    if (payload.exp <= nowEpochSec) {
      throw new UnauthorizedError("TOKEN_EXPIRED", "Access token has expired; request a new short-lived token");
    }
    if (payload.iat > nowEpochSec + 30) {
      throw new UnauthorizedError("TOKEN_NOT_YET_VALID", "JWT iat is in the future");
    }

    const revoked = await db.queryOne<{ jti: string }>(
      "SELECT jti FROM revoked_tokens WHERE jti = ?",
      [payload.jti],
    );
    if (revoked) {
      throw new UnauthorizedError("TOKEN_REVOKED", "Access token has been revoked");
    }

    return {
      sub: payload.sub,
      tenantId: payload.tenantId,
      role: payload.role as Role,
      scopes: payload.scopes as Scope[],
      jti: payload.jti,
      iat: payload.iat,
      exp: payload.exp,
    };
  }

  async revokeToken(db: SqlExecutor, jti: string, expEpochSec: number, reason: string): Promise<void> {
    const expiresAt = new Date(expEpochSec * 1000).toISOString();
    const sql =
      db.dialect === "postgres"
        ? "INSERT INTO revoked_tokens (jti, revoked_at, expires_at, reason) VALUES (?, ?, ?, ?) ON CONFLICT (jti) DO NOTHING"
        : "INSERT OR IGNORE INTO revoked_tokens (jti, revoked_at, expires_at, reason) VALUES (?, ?, ?, ?)";
    await db.execute(sql, [jti, nowIso(), expiresAt, reason]);
  }

  /**
   * Enforces request timestamp + nonce replay protection for sensitive endpoints
   * whenever clients supply X-Request-Timestamp / X-Request-Nonce headers.
   */
  async verifyReplayHeaders(
    db: SqlExecutor,
    actorId: string,
    timestampHeader: string | undefined,
    nonceHeader: string | undefined,
    required = false,
  ): Promise<void> {
    if (!timestampHeader && !nonceHeader) {
      if (required) {
        throw new UnauthorizedError(
          "REPLAY_HEADERS_REQUIRED",
          "X-Request-Timestamp and X-Request-Nonce headers are required",
        );
      }
      return;
    }
    if (!timestampHeader || !nonceHeader) {
      throw new UnauthorizedError(
        "REPLAY_HEADERS_INCOMPLETE",
        "Both X-Request-Timestamp and X-Request-Nonce must be provided together",
      );
    }

    const reqEpochSec = Number(timestampHeader);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(reqEpochSec) || Math.abs(nowSec - reqEpochSec) > this.replayWindowSeconds) {
      throw new UnauthorizedError(
        "REQUEST_TIMESTAMP_EXPIRED",
        `Request timestamp is outside the ${this.replayWindowSeconds}s replay window`,
      );
    }
    if (nonceHeader.trim().length < 12 || nonceHeader.length > 128) {
      throw new ValidationError("X-Request-Nonce must be 12-128 characters");
    }

    const expiresAt = new Date((nowSec + this.replayWindowSeconds) * 1000).toISOString();
    const insertSql =
      db.dialect === "postgres"
        ? "INSERT INTO request_nonces (actor_id, nonce, seen_at, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT (actor_id, nonce) DO NOTHING"
        : "INSERT OR IGNORE INTO request_nonces (actor_id, nonce, seen_at, expires_at) VALUES (?, ?, ?, ?)";
    const res = await db.execute(insertSql, [actorId, nonceHeader.trim(), nowIso(), expiresAt]);
    if (res.rowCount === 0) {
      throw new UnauthorizedError("REPLAY_DETECTED", "Request nonce has already been used");
    }
  }
}

export function assertScope(principal: AuthPrincipal, required: Scope): void {
  if (!principal.scopes.includes(required)) {
    throw new ForbiddenError(
      "INSUFFICIENT_SCOPE",
      `Missing required scope '${required}' for role '${principal.role}'`,
    );
  }
}

/**
 * IDOR/BOLA protection: callers may only access resources owned by their tenant
 * unless explicitly granted `platform:cross_tenant`.
 */
export function assertTenantAccess(principal: AuthPrincipal, resourceTenantId: string): void {
  if (principal.tenantId === resourceTenantId) {
    return;
  }
  if (principal.scopes.includes("platform:cross_tenant")) {
    return;
  }
  throw new ForbiddenError(
    "CROSS_TENANT_ACCESS_DENIED",
    "Principal is not authorized to access resources belonging to another tenant",
  );
}

/**
 * Fixed/sliding window in-memory rate limiter keyed by client/principal identity.
 * In multi-replica deployments, swap backing store for Redis sliding-window Lua script.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, number[]>();

  constructor(
    private readonly maxRequests: number = 120,
    private readonly windowMs: number = 60_000,
  ) {}

  consume(key: string, nowMs: number = Date.now()): { remaining: number; limit: number } {
    const cutoff = nowMs - this.windowMs;
    const prev = this.buckets.get(key) ?? [];
    const active = prev.filter((ts) => ts > cutoff);
    if (active.length >= this.maxRequests) {
      this.buckets.set(key, active);
      throw new RateLimitError();
    }
    active.push(nowMs);
    this.buckets.set(key, active);
    return { remaining: this.maxRequests - active.length, limit: this.maxRequests };
  }
}
