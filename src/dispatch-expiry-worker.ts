
import {
  connectDatabase,
  disconnectDatabase
} from "./config/database.js";

import { logger } from "./infrastructure/logger/logger.js";
import {
  expireDispatchOffers
} from "./modules/dispatch/dispatch-expiry.service.js";

const POLL_INTERVAL_MS = 1_000;
const BATCH_SIZE = 100;

const controller = new AbortController();
let shuttingDown = false;

function requestShutdown(signal: string): void {
  if (shuttingDown) return;

  shuttingDown = true;

  logger.info(
    { signal },
    "Dispatch expiry worker shutdown requested."
  );

  controller.abort();
}

process.once("SIGINT", () => requestShutdown("SIGINT"));
process.once("SIGTERM", () => requestShutdown("SIGTERM"));

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function run(): Promise<void> {
  logger.info("Dispatch expiry worker started.");

  while (!controller.signal.aborted) {
    try {
      const result = await expireDispatchOffers(BATCH_SIZE);

      if (result.scanned > 0) {
        logger.info(
          {
            scanned: result.scanned,
            expired: result.expired,
            requeuedOrders: result.requeuedOrders
          },
          "Dispatch expiry iteration completed."
        );
      }

      // Drain another batch immediately when the current batch is full.
      if (
        result.scanned < BATCH_SIZE &&
        !controller.signal.aborted
      ) {
        await sleep(POLL_INTERVAL_MS);
      }
    } catch (error) {
      logger.error(
        { err: error },
        "Dispatch expiry iteration failed."
      );

      if (!controller.signal.aborted) {
        await sleep(POLL_INTERVAL_MS);
      }
    }
  }

  logger.info("Dispatch expiry worker stopped.");
}

async function main(): Promise<void> {
  let exitCode = 0;

  try {
    await connectDatabase();

    logger.info(
      "Dispatch expiry worker connected to MongoDB."
    );

    await run();
  } catch (error) {
    exitCode = 1;

    logger.error(
      { err: error },
      "Dispatch expiry worker terminated unexpectedly."
    );
  } finally {
    try {
      await disconnectDatabase();

      logger.info(
        "Dispatch expiry worker database shutdown complete."
      );
    } catch (error) {
      exitCode = 1;

      logger.error(
        { err: error },
        "Dispatch expiry worker database shutdown failed."
      );
    }

    process.exitCode = exitCode;
  }
}

void main();
'@ | Set-Content -Encoding utf8 .\src\dispatch-expiry-worker.ts'