import { createApiContext, createApiServer } from "../api/server.js";
import { createDatabaseClient } from "../infrastructure/db/factory.js";
import { seedDemoData } from "./seed.js";

async function main() {
  const db = createDatabaseClient();
  await db.migrate();
  await seedDemoData(db);

  const ctx = createApiContext(db);
  const server = createApiServer(ctx);
  const port = Number(process.env.PORT ?? 8080);

  // Run lightweight in-process outbox relay for single-command demo experience
  const timer = setInterval(() => {
    void ctx.worker.runOnce().catch((err) => {
      console.error("[demo-worker] tick error", err);
    });
  }, 1500);

  server.listen(port, "127.0.0.1", () => {
    console.log(`[StranglerLedger] Demo control plane running at http://localhost:${port}`);
    console.log(`[StranglerLedger] DB driver: ${db.dialect}`);
  });

  const shutdown = async () => {
    clearInterval(timer);
    server.close();
    await db.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[demo] fatal error", err);
  process.exit(1);
});
