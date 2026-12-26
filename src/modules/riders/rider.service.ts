import mongoose from "mongoose";
import { Rider } from "./rider.model.js";
import { User } from "../auth/user.model.js";
import { AppError } from "../../shared/errors/app-error.js";

const DEFAULT_RIDER_CAPACITY = 2;

function validateUserId(userId: string): void {
  if (!mongoose.Types.ObjectId.isValid(userId)) {
    throw new AppError(400, "INVALID_USER_ID", "User ID is invalid.");
  }
}

async function requireRiderUser(userId: string) {
  validateUserId(userId);

  const user = await User.findOne({
    _id: userId,
    role: "RIDER",
    isActive: true
  }).select("_id role isActive");

  if (!user) {
    throw new AppError(
      403,
      "RIDER_ACCOUNT_REQUIRED",
      "An active rider account is required."
    );
  }

  return user;
}

export async function createRiderProfile(userId: string) {
  await requireRiderUser(userId);

  const existing = await Rider.findOne({ userId });

  if (existing) {
    return existing;
  }

  try {
    return await Rider.create({
      userId,
      status: "OFFLINE",
      capacity: DEFAULT_RIDER_CAPACITY,
      activeLoad: 0,
      reservedLoad: 0,
      location: { lat: null, lng: null },
      locationUpdatedAt: null,
      lastSeenAt: null,
      locationSequence: 0
    });
  } catch (error) {
    // A concurrent retry may have created the profile.
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === 11000
    ) {
      const created = await Rider.findOne({ userId });
      if (created) return created;
    }

    throw error;
  }
}

export async function getRiderProfile(userId: string) {
  await requireRiderUser(userId);

  const rider = await Rider.findOne({ userId }).lean();

  if (!rider) {
    throw new AppError(
      404,
      "RIDER_PROFILE_NOT_FOUND",
      "Create your rider profile first."
    );
  }

  return rider;
}

export async function updateRiderAvailability(
  userId: string,
  online: boolean
) {
  await requireRiderUser(userId);

  const rider = await Rider.findOne({ userId });

  if (!rider) {
    throw new AppError(
      404,
      "RIDER_PROFILE_NOT_FOUND",
      "Create your rider profile first."
    );
  }

  if (rider.status === "SUSPENDED") {
    throw new AppError(
      403,
      "RIDER_SUSPENDED",
      "A suspended rider cannot change availability."
    );
  }

  const activeLoad = rider.activeLoad ?? 0;
  const reservedLoad = rider.reservedLoad ?? 0;

  if (!online && (activeLoad > 0 || reservedLoad > 0)) {
    throw new AppError(
      409,
      reservedLoad > 0 ? "PENDING_DISPATCH_OFFERS" : "ACTIVE_DELIVERIES",
      reservedLoad > 0
        ? "Resolve pending dispatch offers before going offline."
        : "Complete or release active deliveries before going offline."
    );
  }

  const nextTotalLoad = activeLoad + reservedLoad;

  const nextStatus = online
    ? nextTotalLoad >= rider.capacity
      ? "BUSY"
      : "AVAILABLE"
    : "OFFLINE";

  const updated = await Rider.findOneAndUpdate(
    {
      _id: rider._id,
      userId,
      status: { $ne: "SUSPENDED" },
      activeLoad,
      capacity: rider.capacity,
      $expr: {
        $eq: [
          { $ifNull: ["$reservedLoad", 0] },
          reservedLoad
        ]
      }
    },
    {
      $set: { status: nextStatus }
    },
    {
      returnDocument: "after",
      runValidators: true
    }
  );

  if (!updated) {
    throw new AppError(
      409,
      "RIDER_STATE_CHANGED",
      "Rider availability or capacity changed concurrently. Please retry."
    );
  }

  return updated;
}
