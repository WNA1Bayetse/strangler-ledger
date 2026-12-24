import { pathToFileURL } from "node:url";
import { createDatabaseClient } from "../infrastructure/db/factory.js";
import type { DatabaseClient } from "../infrastructure/db/types.js";
import { ComplianceService } from "../modules/compliance/service.js";
import { LedgerService } from "../modules/ledger/service.js";
import { OutboxService } from "../modules/outbox/service.js";
import { LegacyCoreRailAdapter, ModernPartnerRailAdapter } from "../modules/rails/adapters.js";
import { StranglerRailRouter } from "../modules/rails/router.js";
import { TransferService } from "../modules/transfers/service.js";

export interface OutboxTickSummary {
  claimed: number;
  published: number;
  retried: number;
  deadLettered: number;
  skippedDuplicate: number;
}

export class OutboxWorker {
  constructor(
    private readonly db: DatabaseClient,
    private readonly outbox: OutboxService,
    private readonly transfers: TransferService,
    private readonly workerId: string = `worker-${process.pid}`,
  ) {}

  async runOnce(batchSize = 20): Promise<OutboxTickSummary> {
    const claimed = await this.db.withTransaction((tx) =>
      this.outbox.claimBatch(tx, this.workerId, batchSize),
    );

    const summary: OutboxTickSummary = {
      claimed: claimed.length,
      published: 0,
      retried: 0,
      deadLettered: 0,
      skippedDuplicate: 0,
    };

    for (const event of claimed) {
      try {
        const result = await this.db.withTransaction(async (tx) => {
          const isNew = await this.outbox.markConsumerProcessed(
            tx,
            "rail-dispatch-consumer",
            event.id,
          );
          if (!isNew) {
            await this.outbox.markPublished(tx, event.id);
            return "DUPLICATE" as const;
          }

          if (event.eventType === "TRANSFER_SUBMIT_REQUESTED") {
            const transferId = String(event.payload.transferId ?? "");
            if (!transferId) {
              throw new Error("Missing transferId in TRANSFER_SUBMIT_REQUESTED payload");
            }
            await this.transfers.dispatchPendingTransfer(tx, transferId);
          }

          await this.outbox.markPublished(tx, event.id);
          return "PUBLISHED" as const;
        });

        if (result === "DUPLICATE") summary.skippedDuplicate += 1;
        else summary.published += 1;
      } catch (err) {
        const nextStatus = await this.db.withTransaction((tx) =>
          this.outbox.markFailed(tx, event, (err as Error).message),
        );
        if (nextStatus === "DEAD_LETTER") summary.deadLettered += 1;
        else summary.retried += 1;
      }
    }

    return summary;
  }
}

async function main() {
  const db = createDatabaseClient();
  await db.migrate();
  const ledger = new LedgerService();
  const outbox = new OutboxService();
  const compliance = new ComplianceService();
  const router = new StranglerRailRouter(
    new LegacyCoreRailAdapter(),
    new ModernPartnerRailAdapter(),
  );
  const transfers = new TransferService(ledger, outbox, compliance, router);
  const worker = new OutboxWorker(db, outbox, transfers);
  const intervalMs = Number(process.env.OUTBOX_POLL_INTERVAL_MS ?? 1000);

  console.log(`[outbox-worker] started (driver=${db.dialect}, interval=${intervalMs}ms)`);
  let running = true;
  const stop = () => {
    running = false;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  while (running) {
    const res = await worker.runOnce();
    if (res.claimed > 0) {
      console.log("[outbox-worker] processed batch", res);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  await db.close();
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  main().catch((err) => {
    console.error("[outbox-worker] fatal error", err);
    process.exit(1);
  });
}
