import { Rider } from "./rider.model.js";
import { redis } from "../../config/redis.js";
import { env } from "../../config/env.js";
import { logger } from "../../infrastructure/logger/logger.js";

const RIDER_GEO_KEY = "dispatch:riders:geo";

export async function expireStaleRiders(): Promise<number> {
  const cutoff = new Date(
    Date.now() - env.RIDER_OFFLINE_SECONDS * 1000
  );

  const staleCondition = {
    $or: [
      { lastSeenAt: null },
      { lastSeenAt: { $lte: cutoff } },
      { locationUpdatedAt: null },
      { locationUpdatedAt: { $lte: cutoff } }
    ]
  };

  const staleRiders = await Rider.find({
    status: { $in: ["AVAILABLE", "BUSY"] },
    ...staleCondition
  }).select("_id");

  let expiredCount = 0;

  for (const candidate of staleRiders) {
    const expired = await Rider.findOneAndUpdate(
      {
        _id: candidate._id,
        status: { $in: ["AVAILABLE", "BUSY"] },
        ...staleCondition
      },
      {
        $set: { status: "OFFLINE" }
      },
      { returnDocument: "after" }
    );

    if (!expired) continue;

    expiredCount++;

    try {
      await redis.zRem(
        RIDER_GEO_KEY,
        expired._id.toString()
      );
    } catch (error) {
      logger.error(
        { err: error, riderId: expired._id.toString() },
        "Failed to remove stale rider from Redis GEO."
      );
    }
  }

  if (expiredCount > 0) {
    logger.info(
      { expiredCount },
      "Stale riders marked offline."
    );
  }

  return expiredCount;
}