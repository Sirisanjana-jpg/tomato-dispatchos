
import app from "./app.js";
import { env } from "./config/env.js";
import {
  connectDatabase,
  disconnectDatabase
} from "./config/database.js";
import {
  connectRedis,
  disconnectRedis
} from "./config/redis.js";

async function bootstrap(): Promise<void> {
  try {
    await connectDatabase();
    await connectRedis();

    const server = app.listen(env.PORT, () => {
      console.log(
        `Tomato DispatchOS running on port ${env.PORT}`
      );
    });

    let shuttingDown = false;

    const shutdown = async (signal: string): Promise<void> => {
      if (shuttingDown) return;
      shuttingDown = true;

      console.log(`${signal} received. Shutting down...`);

      server.close(async () => {
        try {
          await Promise.all([
            disconnectDatabase(),
            disconnectRedis()
          ]);

          process.exit(0);
        } catch (error) {
          console.error("Shutdown error:", error);
          process.exit(1);
        }
      });
    };

    process.on("SIGTERM", () => void shutdown("SIGTERM"));
    process.on("SIGINT", () => void shutdown("SIGINT"));

  } catch (error) {
    console.error("Application startup failed:", error);

    await Promise.allSettled([
      disconnectDatabase(),
      disconnectRedis()
    ]);

    process.exit(1);
  }
}

void bootstrap();
