
import { createClient } from "redis";
import { env } from "./env.js";

export const redis = createClient({
  url: env.REDIS_URL,
  socket: {
    reconnectStrategy(retries) {
      if (retries > 10) {
        return new Error("Redis reconnect limit exceeded");
      }

      return Math.min(retries * 250, 3000);
    }
  }
});

redis.on("error", (error) => {
  console.error("Redis connection error:", error.message);
});

redis.on("ready", () => {
  console.log("Redis is ready");
});

export async function connectRedis(): Promise<void> {
  if (!redis.isOpen) {
    await redis.connect();
  }

  if (!redis.isReady) {
    throw new Error("Redis connection is not ready");
  }
}

export async function disconnectRedis(): Promise<void> {
  if (redis.isOpen) {
    await redis.quit();
  }
}
