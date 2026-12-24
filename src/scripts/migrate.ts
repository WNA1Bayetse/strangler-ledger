import { createDatabaseClient } from "../infrastructure/db/factory.js";

async function main() {
  const db = createDatabaseClient();
  try {
    await db.migrate();
    console.log(`[migrate] migrations applied successfully (driver=${db.dialect})`);
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error("[migrate] failed", err);
  process.exit(1);
});
