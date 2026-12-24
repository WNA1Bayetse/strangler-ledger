import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SqliteDatabaseClient } from "../infrastructure/db/sqlite-store.js";
import {
  AuthService,
  RateLimiter,
  assertScope,
  assertTenantAccess,
} from "../modules/auth/service.js";
import { ForbiddenError, RateLimitError, UnauthorizedError } from "../domain/errors.js";

describe("Auth, RBAC, IDOR/BOLA, Replay & Rate Limiting", () => {
  const auth = new AuthService({
    jwtSecret: "test-secret-key-at-least-32-bytes-long-1234",
    defaultTtlSeconds: 300,
    replayWindowSeconds: 60,
  });

  it("issues and verifies short-lived HS256 JWTs and blocks expired or revoked tokens", async () => {
    const db = new SqliteDatabaseClient(":memory:");
    await db.migrate();
    try {
      const now = Math.floor(Date.now() / 1000);
      const { token, principal } = auth.issueToken({
        sub: "alice@acme.test",
        tenantId: "tenant_acme",
        role: "treasury_operator",
        ttlSeconds: 120,
        nowEpochSec: now,
      });

      const verified = await auth.verifyToken(db, token, now + 60);
      assert.equal(verified.sub, "alice@acme.test");
      assert.equal(verified.tenantId, "tenant_acme");

      await assert.rejects(
        () => auth.verifyToken(db, token, now + 121),
        (err: unknown) => err instanceof UnauthorizedError && err.code === "TOKEN_EXPIRED",
      );

      await auth.revokeToken(db, principal.jti, principal.exp, "manual logout");
      await assert.rejects(
        () => auth.verifyToken(db, token, now + 30),
        (err: unknown) => err instanceof UnauthorizedError && err.code === "TOKEN_REVOKED",
      );
    } finally {
      await db.close();
    }
  });

  it("enforces least-privilege scopes and prevents scope escalation", () => {
    assert.throws(
      () =>
        auth.issueToken({
          sub: "auditor@acme.test",
          tenantId: "tenant_acme",
          role: "auditor_readonly",
          requestedScopes: ["transfers:write"],
        }),
      ForbiddenError,
    );

    const { principal } = auth.issueToken({
      sub: "auditor@acme.test",
      tenantId: "tenant_acme",
      role: "auditor_readonly",
    });

    assert.doesNotThrow(() => assertScope(principal, "ledger:read"));
    assert.throws(() => assertScope(principal, "transfers:write"), ForbiddenError);
  });

  it("blocks cross-tenant IDOR/BOLA probes", () => {
    const { principal } = auth.issueToken({
      sub: "op@tenant-a.test",
      tenantId: "tenant_a",
      role: "treasury_operator",
    });

    assert.doesNotThrow(() => assertTenantAccess(principal, "tenant_a"));
    assert.throws(
      () => assertTenantAccess(principal, "tenant_b"),
      (err: unknown) => err instanceof ForbiddenError && err.code === "CROSS_TENANT_ACCESS_DENIED",
    );

    const admin = auth.issueToken({
      sub: "admin@platform.test",
      tenantId: "platform",
      role: "platform_admin",
    }).principal;
    assert.doesNotThrow(() => assertTenantAccess(admin, "tenant_b"));
  });

  it("detects replayed nonces and enforces rate limiting", async () => {
    const db = new SqliteDatabaseClient(":memory:");
    await db.migrate();
    try {
      const ts = String(Math.floor(Date.now() / 1000));
      const nonce = "nonce-1234567890-abcdef";
      await auth.verifyReplayHeaders(db, "op_1", ts, nonce, true);
      await assert.rejects(
        () => auth.verifyReplayHeaders(db, "op_1", ts, nonce, true),
        (err: unknown) => err instanceof UnauthorizedError && err.code === "REPLAY_DETECTED",
      );

      const limiter = new RateLimiter(2, 10_000);
      assert.equal(limiter.consume("ip:1", 1000).remaining, 1);
      assert.equal(limiter.consume("ip:1", 2000).remaining, 0);
      assert.throws(() => limiter.consume("ip:1", 3000), RateLimitError);
      assert.equal(limiter.consume("ip:1", 12_000).remaining, 1);
    } finally {
      await db.close();
    }
  });
});
