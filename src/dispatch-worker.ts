import { connectDatabase, disconnectDatabase } from "./config/database.js";
import { connectRedis, disconnectRedis } from "./config/redis.js";
import { logger } from "./infrastructure/logger/logger.js";
import { processReadyEventBatch } from "./modules/dispatch/dispatch-outbox.worker.js";

const POLL_INTERVAL_MS = 1_000;
const BATCH_SIZE = 50;
const controller = new AbortController();
let shuttingDown = false;

function requestShutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "Dispatch outbox worker shutdown requested.");
  controller.abort();
}

process.once("SIGINT", () => requestShutdown("SIGINT"));
process.once("SIGTERM", () => requestShutdown("SIGTERM"));

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function run() {
  logger.info("Dispatch outbox worker started.");
  while (!controller.signal.aborted) {
    try {
      const result = await processReadyEventBatch(BATCH_SIZE);
      const processed = result.processed + result.retried + result.failed;
      if (processed > 0) logger.info(result, "Dispatch outbox batch completed.");
      if (processed < BATCH_SIZE && !controller.signal.aborted) await sleep(POLL_INTERVAL_MS);
    } catch (error) {
      logger.error({ err: error }, "Dispatch outbox iteration failed.");
      if (!controller.signal.aborted) await sleep(POLL_INTERVAL_MS);
    }
  }
  logger.info("Dispatch outbox worker stopped.");
}

async function main() {
  let exitCode = 0;
  try {
    await connectDatabase();
    await connectRedis();
    await run();
  } catch (error) {
    exitCode = 1;
    logger.error({ err: error }, "Dispatch outbox worker terminated unexpectedly.");
  } finally {
    try { await disconnectRedis(); } catch (error) {
      exitCode = 1;
      logger.error({ err: error }, "Dispatch worker Redis shutdown failed.");
    }
    try { await disconnectDatabase(); } catch (error) {
      exitCode = 1;
      logger.error({ err: error }, "Dispatch worker MongoDB shutdown failed.");
    }
    process.exitCode = exitCode;
  }
}

void main();
