import { ipKeyGenerator, rateLimit, type ClientRateLimitInfo, type Options, type Store } from "express-rate-limit";
import { redis } from "../config/redis.js";

const INCREMENT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
return { count, ttl }
`;

const DECREMENT_SCRIPT = `
local count = redis.call('DECR', KEYS[1])
if count <= 0 then redis.call('DEL', KEYS[1]); return 0 end
return count
`;

class RedisRateLimitStore implements Store {
  localKeys = false;
  private windowMs = 60_000;

  constructor(private readonly keyPrefix: string) {}

  init(options: Options) {
    this.windowMs = options.windowMs;
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    if (!redis.isReady) throw new Error("Redis is unavailable for shared rate limiting.");
    const result = await redis.sendCommand([
      "EVAL", INCREMENT_SCRIPT, "1", `${this.keyPrefix}${key}`, String(this.windowMs)
    ]) as Array<string | number>;
    const totalHits = Number(result[0]);
    const ttl = Number(result[1]);
    return {
      totalHits,
      resetTime: new Date(Date.now() + Math.max(0, ttl))
    };
  }

  async decrement(key: string): Promise<void> {
    if (!redis.isReady) return;
    await redis.sendCommand(["EVAL", DECREMENT_SCRIPT, "1", `${this.keyPrefix}${key}`]);
  }

  async resetKey(key: string): Promise<void> {
    if (!redis.isReady) return;
    await redis.del(`${this.keyPrefix}${key}`);
  }
}

function limiter(prefix: string, windowMs: number, limit: number) {
  return rateLimit({
    windowMs,
    limit,
    store: new RedisRateLimitStore(`tomato:ratelimit:${prefix}:`),
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => req.auth?.userId ?? ipKeyGenerator(req.ip ?? ""),
    handler: (_req, res) => {
      res.status(429).json({
        success: false,
        error: {
          code: "RATE_LIMIT_EXCEEDED",
          message: "Too many requests. Please retry later."
        }
      });
    }
  });
}

// Shared Redis-backed limits work across API replicas. Rider location allows
// at least six pings per 30-second window, preserving five-second updates.
export const authRateLimit = limiter("auth", 15 * 60_000, 30);
export const orderCreateRateLimit = limiter("orders", 60_000, 60);
export const riderLocationRateLimit = limiter("rider-location", 30_000, 60);
export const supportRateLimit = limiter("support", 60_000, 30);
export const paymentWebhookRateLimit = limiter("payment-webhook", 60_000, 300);
export const trackingRateLimit = limiter("tracking", 60_000, 30);
