import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AppError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError } from "../domain/errors.js";
import type { AuthPrincipal, RailId, RailRoutingMode, RailSettlementRecord, ReconExceptionStatus, Role } from "../domain/types.js";
import { createDatabaseClient } from "../infrastructure/db/factory.js";
import type { DatabaseClient } from "../infrastructure/db/types.js";
import { AuthService, RateLimiter, assertScope, assertTenantAccess } from "../modules/auth/service.js";
import { redactPii } from "../modules/compliance/crypto.js";
import { ComplianceService } from "../modules/compliance/service.js";
import { LedgerService } from "../modules/ledger/service.js";
import { executeIdempotent } from "../modules/outbox/idempotency.js";
import { OutboxService } from "../modules/outbox/service.js";
import { LegacyCoreRailAdapter, ModernPartnerRailAdapter } from "../modules/rails/adapters.js";
import { StranglerRailRouter } from "../modules/rails/router.js";
import { ReconciliationService } from "../modules/reconciliation/service.js";
import { TransferService } from "../modules/transfers/service.js";
import { OutboxWorker } from "../worker/outbox-worker.js";

const __dirname = resolve(fileURLToPath(import.meta.url), "..");
const UI_PUBLIC_DIR = resolve(__dirname, "../../apps/operator-ui/public");
const COMPLIANCE_MAP_PATH = resolve(__dirname, "../../config/compliance-controls.json");
const MAX_BODY_BYTES = 1_048_576; // 1 MiB

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'",
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, extraHeaders?: Record<string, string>): void {
  setSecurityHeaders(res);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  }
  const serialized = JSON.stringify(body, (_key, val) => (typeof val === "bigint" ? val.toString() : val));
  res.writeHead(statusCode);
  res.end(serialized);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new ValidationError("Request payload exceeds 1 MiB limit");
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ValidationError("JSON request body must be an object");
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new ValidationError("Invalid JSON request body");
  }
}

export interface ApiContext {
  db: DatabaseClient;
  auth: AuthService;
  limiter: RateLimiter;
  ledger: LedgerService;
  outbox: OutboxService;
  compliance: ComplianceService;
  router: StranglerRailRouter;
  transfers: TransferService;
  recon: ReconciliationService;
  worker: OutboxWorker;
}

export function createApiContext(db: DatabaseClient, options: { jwtSecret?: string } = {}): ApiContext {
  const jwtSecret =
    options.jwtSecret ?? process.env.JWT_SECRET ?? "dev-only-jwt-secret-must-override-in-prod-32b";
  const auth = new AuthService({ jwtSecret });
  const limiter = new RateLimiter(Number(process.env.RATE_LIMIT_MAX ?? 240), 60_000);
  const ledger = new LedgerService();
  const outbox = new OutboxService();
  const compliance = new ComplianceService();
  const router = new StranglerRailRouter(
    new LegacyCoreRailAdapter(),
    new ModernPartnerRailAdapter(),
  );
  const transfers = new TransferService(ledger, outbox, compliance, router);
  const recon = new ReconciliationService(ledger, compliance);
  const worker = new OutboxWorker(db, outbox, transfers);
  return { db, auth, limiter, ledger, outbox, compliance, router, transfers, recon, worker };
}

function getHeader(req: IncomingMessage, name: string): string | undefined {
  const val = req.headers[name.toLowerCase()];
  if (Array.isArray(val)) return val[0];
  return val;
}

function isCrossTenant(principal: AuthPrincipal): boolean {
  return principal.scopes.includes("platform:cross_tenant");
}

function serveStaticUi(pathname: string, res: ServerResponse): boolean {
  const target = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const resolved = resolve(UI_PUBLIC_DIR, target);
  if (!resolved.startsWith(UI_PUBLIC_DIR + sep) && resolved !== resolve(UI_PUBLIC_DIR, "index.html")) {
    return false;
  }
  try {
    const data = readFileSync(resolved);
    setSecurityHeaders(res);
    res.setHeader("Content-Type", MIME_TYPES[extname(resolved)] ?? "application/octet-stream");
    res.writeHead(200);
    res.end(data);
    return true;
  } catch {
    return false;
  }
}

export function createApiServer(ctx: ApiContext): Server {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = url.pathname;
    const method = (req.method ?? "GET").toUpperCase();

    try {
      // Public liveness / readiness probes
      if (method === "GET" && pathname === "/healthz") {
        sendJson(res, 200, { status: "ok", service: "strangler-ledger", time: new Date().toISOString() });
        return;
      }
      if (method === "GET" && pathname === "/readyz") {
        const dbOk = await ctx.db.ping();
        const rails = await ctx.router.checkHealth();
        sendJson(res, dbOk ? 200 : 503, { status: dbOk ? "ready" : "degraded", dbOk, rails });
        return;
      }

      // Rate limit per remote address
      const clientIp = req.socket.remoteAddress ?? "unknown";
      const rate = ctx.limiter.consume(`ip:${clientIp}`);
      res.setHeader("X-RateLimit-Limit", String(rate.limit));
      res.setHeader("X-RateLimit-Remaining", String(rate.remaining));

      // Dev/sandbox token issuer (disabled if ENABLE_DEMO_TOKEN_ENDPOINT=false in prod)
      if (method === "POST" && pathname === "/api/v1/auth/token") {
        if (process.env.ENABLE_DEMO_TOKEN_ENDPOINT === "false") {
          throw new ForbiddenError("ENDPOINT_DISABLED", "Demo token endpoint disabled; use corporate IdP OIDC");
        }
        const body = await readJsonBody(req);
        const issued = ctx.auth.issueToken({
          sub: String(body.sub ?? "operator@acme.test"),
          tenantId: String(body.tenantId ?? "tenant_acme"),
          role: String(body.role ?? "platform_admin") as Role,
          ...(typeof body.ttlSeconds === "number" ? { ttlSeconds: body.ttlSeconds } : {}),
        });
        sendJson(res, 200, issued);
        return;
      }

      // Static Operator UI assets
      if (method === "GET" && !pathname.startsWith("/api/")) {
        if (serveStaticUi(pathname, res)) return;
        throw new NotFoundError("ROUTE_NOT_FOUND", `Route '${pathname}' not found`);
      }

      // All remaining /api/v1/* endpoints require a valid short-lived Bearer JWT
      const authHeader = getHeader(req, "authorization");
      if (!authHeader?.startsWith("Bearer ")) {
        throw new UnauthorizedError("MISSING_BEARER_TOKEN", "Authorization: Bearer <jwt> header is required");
      }
      const token = authHeader.slice("Bearer ".length).trim();
      const principal = await ctx.auth.verifyToken(ctx.db, token);

      // Optional timestamp + nonce replay guard (enforced if provided)
      await ctx.auth.verifyReplayHeaders(
        ctx.db,
        principal.sub,
        getHeader(req, "x-request-timestamp"),
        getHeader(req, "x-request-nonce"),
        false,
      );

      // Token revocation endpoint
      if (method === "POST" && pathname === "/api/v1/auth/revoke") {
        await ctx.auth.revokeToken(ctx.db, principal.jti, principal.exp, "principal_logout");
        sendJson(res, 200, { revoked: true, jti: principal.jti });
        return;
      }

      // Compliance mapping metadata
      if (method === "GET" && pathname === "/api/v1/compliance/frameworks") {
        assertScope(principal, "compliance:read");
        const raw = readFileSync(COMPLIANCE_MAP_PATH, "utf8");
        sendJson(res, 200, JSON.parse(raw));
        return;
      }

      // Overview snapshot for Operator UI
      if (method === "GET" && pathname === "/api/v1/overview") {
        assertScope(principal, "ledger:read");
        const scopeTenant = isCrossTenant(principal) ? null : principal.tenantId;
        const [accounts, trialBalance, transfers, holds, exceptions, outboxEvents, routingConfig, shadowLogs, auditVerification] =
          await Promise.all([
            ctx.ledger.listAccounts(ctx.db, scopeTenant),
            ctx.ledger.getTrialBalance(ctx.db, scopeTenant),
            ctx.transfers.listTransfers(ctx.db, scopeTenant, 25),
            ctx.compliance.listHolds(ctx.db, scopeTenant),
            ctx.recon.listExceptions(ctx.db, scopeTenant),
            ctx.outbox.listEvents(ctx.db, 25),
            ctx.router.getConfig(ctx.db),
            ctx.router.listShadowLogs(ctx.db, 20),
            ctx.compliance.verifyAuditChain(ctx.db),
          ]);

        const balances = [];
        for (const acct of accounts) {
          balances.push({
            account: acct,
            balance: await ctx.ledger.getDerivedBalance(ctx.db, acct.id),
          });
        }

        sendJson(res, 200, {
          principal: { sub: principal.sub, tenantId: principal.tenantId, role: principal.role, scopes: principal.scopes },
          trialBalance,
          accounts: balances,
          transfers,
          holds,
          exceptions,
          outboxEvents,
          routingConfig,
          shadowLogs,
          auditVerification,
        });
        return;
      }

      // Accounts
      if (method === "GET" && pathname === "/api/v1/accounts") {
        assertScope(principal, "ledger:read");
        const accounts = await ctx.ledger.listAccounts(
          ctx.db,
          isCrossTenant(principal) ? null : principal.tenantId,
        );
        sendJson(res, 200, { accounts });
        return;
      }

      if (method === "POST" && pathname === "/api/v1/accounts") {
        assertScope(principal, "ledger:write");
        const body = await readJsonBody(req);
        const tenantId = isCrossTenant(principal) && typeof body.tenantId === "string" ? body.tenantId : principal.tenantId;
        const acct = await ctx.db.withTransaction((tx) =>
          ctx.ledger.createAccount(tx, {
            tenantId,
            code: String(body.code ?? ""),
            name: String(body.name ?? ""),
            accountType: String(body.accountType ?? "LIABILITY") as "ASSET" | "LIABILITY" | "EQUITY" | "REVENUE" | "EXPENSE",
            currency: String(body.currency ?? "USD"),
            allowOverdraft: Boolean(body.allowOverdraft),
          }),
        );
        sendJson(res, 201, { account: acct });
        return;
      }

      const balMatch = /^\/api\/v1\/accounts\/([^/]+)\/balance$/.exec(pathname);
      if (method === "GET" && balMatch) {
        assertScope(principal, "ledger:read");
        const acct = await ctx.ledger.getAccountById(ctx.db, balMatch[1]!);
        assertTenantAccess(principal, acct.tenantId);
        const balance = await ctx.ledger.getDerivedBalance(ctx.db, acct.id);
        sendJson(res, 200, { balance });
        return;
      }

      // Ledger entries & trial balance
      if (method === "GET" && pathname === "/api/v1/ledger/entries") {
        assertScope(principal, "ledger:read");
        const entries = await ctx.ledger.listJournalEntries(
          ctx.db,
          isCrossTenant(principal) ? null : principal.tenantId,
          Number(url.searchParams.get("limit") ?? 50),
        );
        sendJson(res, 200, { entries });
        return;
      }

      if (method === "POST" && pathname === "/api/v1/ledger/entries") {
        assertScope(principal, "ledger:write");
        const body = await readJsonBody(req);
        const idemKey = getHeader(req, "idempotency-key") ?? "";
        const result = await ctx.db.withTransaction((tx) =>
          executeIdempotent(
            tx,
            {
              tenantId: principal.tenantId,
              endpoint: "POST /api/v1/ledger/entries",
              idempotencyKey: idemKey,
              requestBody: body,
            },
            async () => {
              const entry = await ctx.ledger.postJournalEntry(tx, {
                tenantId: principal.tenantId,
                reference: String(body.reference ?? ""),
                description: String(body.description ?? ""),
                idempotencyKey: idemKey,
                postedBy: principal.sub,
                postings: Array.isArray(body.postings)
                  ? (body.postings as Array<{ accountId: string; direction: "DEBIT" | "CREDIT"; amountMinor: string; currency?: string }>)
                  : [],
              });
              return { statusCode: 201, body: { entry } };
            },
          ),
        );
        sendJson(res, result.statusCode, result.body, {
          "Idempotent-Replayed": String(result.replayed),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/v1/ledger/trial-balance") {
        assertScope(principal, "ledger:read");
        const trialBalance = await ctx.ledger.getTrialBalance(
          ctx.db,
          isCrossTenant(principal) ? null : principal.tenantId,
        );
        sendJson(res, 200, { trialBalance });
        return;
      }

      // Transfers
      if (method === "GET" && pathname === "/api/v1/transfers") {
        assertScope(principal, "transfers:read");
        const transfers = await ctx.transfers.listTransfers(
          ctx.db,
          isCrossTenant(principal) ? null : principal.tenantId,
        );
        sendJson(res, 200, { transfers });
        return;
      }

      if (method === "POST" && pathname === "/api/v1/transfers") {
        assertScope(principal, "transfers:write");
        const body = await readJsonBody(req);
        const result = await ctx.db.withTransaction((tx) =>
          ctx.transfers.initiateTransfer(tx, principal, getHeader(req, "idempotency-key"), {
            sourceAccountId: String(body.sourceAccountId ?? ""),
            destinationAccountId: String(body.destinationAccountId ?? ""),
            clearingAccountId: String(body.clearingAccountId ?? ""),
            amountMinor: String(body.amountMinor ?? ""),
            currency: String(body.currency ?? "USD"),
            ...(typeof body.description === "string" ? { description: body.description } : {}),
            ...(typeof body.counterpartyName === "string" ? { counterpartyName: body.counterpartyName } : {}),
          }),
        );
        // Opportunistically tick outbox once in demo/single-node mode if requested
        if (body.processOutboxNow === true) {
          await ctx.worker.runOnce();
        }
        sendJson(res, result.statusCode, result.body, {
          "Idempotent-Replayed": String(result.replayed),
        });
        return;
      }

      const settleMatch = /^\/api\/v1\/transfers\/([^/]+)\/settle$/.exec(pathname);
      if (method === "POST" && settleMatch) {
        assertScope(principal, "transfers:write");
        const existing = await ctx.transfers.getTransferById(ctx.db, settleMatch[1]!);
        assertTenantAccess(principal, existing.tenantId);
        const transfer = await ctx.db.withTransaction((tx) =>
          ctx.transfers.settleTransfer(tx, existing.id, principal.sub),
        );
        sendJson(res, 200, { transfer });
        return;
      }

      // Routing configuration (Strangler control switch)
      if (method === "GET" && pathname === "/api/v1/routing") {
        assertScope(principal, "transfers:read");
        const config = await ctx.router.getConfig(ctx.db);
        const shadowLogs = await ctx.router.listShadowLogs(ctx.db, 30);
        sendJson(res, 200, { config, shadowLogs });
        return;
      }

      if (method === "PUT" && pathname === "/api/v1/routing") {
        assertScope(principal, "admin:routing");
        const body = await readJsonBody(req);
        const config = await ctx.db.withTransaction(async (tx) => {
          const updated = await ctx.router.updateConfig(tx, {
            mode: String(body.mode) as RailRoutingMode,
            ...(typeof body.canaryPercent === "number" ? { canaryPercent: body.canaryPercent } : {}),
            ...(typeof body.shadowPrimary === "string" ? { shadowPrimary: body.shadowPrimary as RailId } : {}),
            updatedBy: principal.sub,
          });
          await ctx.compliance.recordAudit(tx, {
            tenantId: principal.tenantId,
            actorId: principal.sub,
            actorRole: principal.role,
            action: "ROUTING_CONFIG_UPDATED",
            resourceType: "ROUTING_CONFIG",
            resourceId: "global",
            payload: updated as unknown as Record<string, unknown>,
          });
          return updated;
        });
        sendJson(res, 200, { config });
        return;
      }

      // Outbox worker manual tick / DLQ replay
      if (method === "POST" && pathname === "/api/v1/outbox/process") {
        assertScope(principal, "transfers:write");
        const summary = await ctx.worker.runOnce();
        sendJson(res, 200, { summary });
        return;
      }

      // Reconciliation runs & exceptions
      if (method === "GET" && pathname === "/api/v1/reconciliation/runs") {
        assertScope(principal, "recon:read");
        const runs = await ctx.recon.listRuns(ctx.db, isCrossTenant(principal) ? null : principal.tenantId);
        const exceptions = await ctx.recon.listExceptions(ctx.db, isCrossTenant(principal) ? null : principal.tenantId);
        sendJson(res, 200, { runs, exceptions });
        return;
      }

      if (method === "POST" && pathname === "/api/v1/reconciliation/runs") {
        assertScope(principal, "recon:write");
        const body = await readJsonBody(req);
        const result = await ctx.db.withTransaction((tx) =>
          ctx.recon.runReconciliation(tx, principal, {
            rail: String(body.rail ?? "MODERN_PARTNER") as RailId,
            statementRef: String(body.statementRef ?? `STMT-${Date.now()}`),
            slaMinutes: typeof body.slaMinutes === "number" ? body.slaMinutes : 30,
            records: Array.isArray(body.records) ? (body.records as RailSettlementRecord[]) : [],
          }),
        );
        sendJson(res, 201, result);
        return;
      }

      const excResolveMatch = /^\/api\/v1\/reconciliation\/exceptions\/([^/]+)\/resolve$/.exec(pathname);
      if (method === "POST" && excResolveMatch) {
        assertScope(principal, "recon:write");
        const existing = await ctx.recon.getExceptionById(ctx.db, excResolveMatch[1]!);
        assertTenantAccess(principal, existing.tenantId);
        const body = await readJsonBody(req);
        const updated = await ctx.db.withTransaction((tx) =>
          ctx.recon.resolveException(tx, principal, existing.id, {
            status: String(body.status ?? "ACKNOWLEDGED") as Exclude<ReconExceptionStatus, "OPEN">,
            note: String(body.note ?? "Resolved via Operator UI"),
          }),
        );
        sendJson(res, 200, { exception: updated });
        return;
      }

      // Compliance holds
      if (method === "GET" && pathname === "/api/v1/compliance/holds") {
        assertScope(principal, "compliance:read");
        const holds = await ctx.compliance.listHolds(ctx.db, isCrossTenant(principal) ? null : principal.tenantId);
        sendJson(res, 200, { holds });
        return;
      }

      const holdDecisionMatch = /^\/api\/v1\/compliance\/holds\/([^/]+)\/decision$/.exec(pathname);
      if (method === "POST" && holdDecisionMatch) {
        assertScope(principal, "compliance:review");
        const existing = await ctx.compliance.getHoldById(ctx.db, holdDecisionMatch[1]!);
        assertTenantAccess(principal, existing.tenantId);
        const body = await readJsonBody(req);
        const decision = String(body.decision ?? "REJECTED") as "APPROVED" | "REJECTED";
        const transfer = await ctx.db.withTransaction((tx) =>
          ctx.transfers.applyComplianceDecision(
            tx,
            principal,
            existing.id,
            decision,
            String(body.note ?? "Reviewed by compliance officer"),
          ),
        );
        sendJson(res, 200, { transfer });
        return;
      }

      // Audit chain inspection & verification
      if (method === "GET" && pathname === "/api/v1/audit/events") {
        assertScope(principal, "audit:read");
        const events = await ctx.compliance.listAuditEvents(
          ctx.db,
          isCrossTenant(principal) ? null : principal.tenantId,
          100,
        );
        sendJson(res, 200, { events });
        return;
      }

      if (method === "GET" && pathname === "/api/v1/audit/verify") {
        assertScope(principal, "audit:read");
        const verification = await ctx.compliance.verifyAuditChain(ctx.db);
        sendJson(res, 200, verification);
        return;
      }

      throw new NotFoundError("ROUTE_NOT_FOUND", `Endpoint ${method} ${pathname} not found`);
    } catch (err) {
      if (err instanceof AppError) {
        sendJson(res, err.statusCode, {
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        });
        return;
      }
      console.error("[api] unhandled error", redactPii({ method, pathname, message: (err as Error).message }));
      sendJson(res, 500, {
        error: { code: "INTERNAL_ERROR", message: "An internal error occurred" },
      });
    }
  });

  return server;
}

async function main() {
  const db = createDatabaseClient();
  await db.migrate();
  const ctx = createApiContext(db);
  const server = createApiServer(ctx);
  const port = Number(process.env.PORT ?? 8080);
  const host = process.env.HOST ?? "0.0.0.0";

  server.listen(port, host, () => {
    console.log(`[strangler-ledger] API & Operator UI listening on http://${host}:${port} (driver=${db.dialect})`);
  });

  const shutdown = async () => {
    server.close();
    await db.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  main().catch((err) => {
    console.error("[api] fatal startup error", err);
    process.exit(1);
  });
}
