import { connectDatabase, disconnectDatabase } from "./config/database.js";
import { connectRedis, disconnectRedis } from "./config/redis.js";
import { logger } from "./infrastructure/logger/logger.js";
import { expireStaleRiders } from "./modules/riders/rider-presence.service.js";

const POLL_INTERVAL_MS = 10_000;
const controller = new AbortController();
let shuttingDown = false;

function requestShutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "Rider presence worker shutdown requested.");
  controller.abort();
}

process.once("SIGINT", () => requestShutdown("SIGINT"));
process.once("SIGTERM", () => requestShutdown("SIGTERM"));

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function run(): Promise<void> {
  logger.info("Rider presence worker started.");

  while (!controller.signal.aborted) {
    try {
      await expireStaleRiders();
    } catch (error) {
      logger.error({ err: error }, "Rider presence cleanup iteration failed.");
    }

    if (!controller.signal.aborted) {
      await sleep(POLL_INTERVAL_MS);
    }
  }
}

async function main(): Promise<void> {
  let exitCode = 0;

  try {
    await connectDatabase();
    await connectRedis();
    logger.info("Rider presence worker connected.");
    await run();
  } catch (error) {
    exitCode = 1;
    logger.error({ err: error }, "Rider presence worker terminated.");
  } finally {
    try {
      await disconnectRedis();
      await disconnectDatabase();
      logger.info("Rider presence worker shutdown complete.");
    } catch (error) {
      exitCode = 1;
      logger.error({ err: error }, "Worker cleanup failed.");
    }

    process.exitCode = exitCode;
  }
}

void main();
