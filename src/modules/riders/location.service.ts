import { Rider } from "./rider.model.js";
import { redis } from "../../config/redis.js";
import { AppError } from "../../shared/errors/app-error.js";
import { logger } from "../../infrastructure/logger/logger.js";
import type { RiderLocationInput } from "./location.validation.js";

const RIDER_GEO_KEY = "dispatch:riders:geo";

export async function updateRiderLocation(
  userId: string,
  input: RiderLocationInput
) {
  const now = new Date();

  const rider = await Rider.findOneAndUpdate(
    {
      userId,
      status: { $ne: "SUSPENDED" },
      locationSequence: { $lt: input.sequence }
    },
    {
      $set: {
        location: {
          lat: input.latitude,
          lng: input.longitude
        },
        locationUpdatedAt: now,
        lastSeenAt: now,
        locationSequence: input.sequence
      }
    },
    {
      returnDocument: "after",
      runValidators: true
    }
  );

  if (!rider) {
    const existing = await Rider.findOne({ userId }).select(
      "_id status locationSequence"
    );

    if (!existing) {
      throw new AppError(
        404,
        "RIDER_PROFILE_NOT_FOUND",
        "Create your rider profile before sending location updates."
      );
    }

    if (existing.status === "SUSPENDED") {
      throw new AppError(
        403,
        "RIDER_SUSPENDED",
        "A suspended rider cannot send location updates."
      );
    }

    throw new AppError(
      409,
      "STALE_LOCATION_UPDATE",
      "Location sequence must be greater than the last accepted sequence."
    );
  }

  let indexedInRedis = false;

  try {
    await redis.geoAdd(RIDER_GEO_KEY, {
      longitude: input.longitude,
      latitude: input.latitude,
      member: rider._id.toString()
    });

    indexedInRedis = true;
  } catch (error) {
    logger.error(
      { err: error, riderId: rider._id.toString() },
      "Failed to update rider Redis GEO index."
    );
  }

  return { rider, indexedInRedis };
}
'@ | Set-Content -Encoding utf8 .\src\modules\riders\location.service.ts'