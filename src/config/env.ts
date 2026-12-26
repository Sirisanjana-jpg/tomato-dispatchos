import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"])
    .default("development"),

  PORT: z.coerce.number().int().positive().default(5000),

  MONGODB_URI: z.string().min(1),
  REDIS_URL: z.string().min(1),

  JWT_SECRET: z.string().min(32),

  JWT_ACCESS_EXPIRES_IN: z.string().default("15m"),
  JWT_REFRESH_EXPIRES_IN: z.string().default("7d"),

  PAYMENT_WEBHOOK_SECRET: z.string().min(1),

  ENABLE_EVAL_HOOKS: z.enum(["true", "false"]).default("false"),

  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(3),
  OFFER_TIMEOUT_SECONDS: z.coerce.number().positive().default(30),
  RIDER_OFFLINE_SECONDS: z.coerce.number().positive().default(60),
  LOCATION_PING_INTERVAL_SECONDS: z.coerce.number().positive().default(5),

  OPENAI_API_KEY: z.preprocess(
    (value) => value === "" ? undefined : value,
    z.string().min(1).optional()
  ),
  OPENAI_MODEL: z.string().min(1).default("gpt-5.4-mini"),
  OPENAI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(12000),
  OPENAI_MAX_TOOL_CALLS: z.coerce.number().int().min(1).max(8).default(4)
});

const result = envSchema.safeParse(process.env);

if (!result.success) {
  console.error("Invalid environment configuration:", result.error.flatten());
  process.exit(1);
}

export const env = result.data;

