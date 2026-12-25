import { connectDatabase, disconnectDatabase } from "./config/database.js";
import { logger } from "./infrastructure/logger/logger.js";
import { runRefundWorker } from "./modules/payments/refund.worker.js";

const controller = new AbortController();
let shuttingDown = false;

function requestShutdown(signal: string): void {
  if (shuttingDown) return;

  shuttingDown = true;
  logger.info({ signal }, "Refund worker shutdown requested.");
  controller.abort();
}

process.once("SIGINT", () => requestShutdown("SIGINT"));
process.once("SIGTERM", () => requestShutdown("SIGTERM"));

async function main(): Promise<void> {
  let exitCode = 0;

  try {
    await connectDatabase();
    logger.info("Refund worker connected to MongoDB.");

    await runRefundWorker(controller.signal);
  } catch (error) {
    exitCode = 1;
    logger.error({ err: error }, "Refund worker terminated unexpectedly.");
  } finally {
    try {
      await disconnectDatabase();
      logger.info("Refund worker shutdown complete.");
    } catch (error) {
      exitCode = 1;
      logger.error({ err: error }, "Refund worker database shutdown failed.");
    }

    process.exitCode = exitCode;
  }
}

void main();
'@ | Set-Content -Encoding utf8 .\src\refund-worker.ts'