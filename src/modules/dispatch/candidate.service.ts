
import mongoose from "mongoose";

import { redis } from "../../config/redis.js";
import { env } from "../../config/env.js";
import { Rider } from "../riders/rider.model.js";

const RIDER_GEO_KEY = "dispatch:riders:geo";

export interface DispatchCandidate {
  riderId: string;
  userId: string;
  distanceKm: number;
  activeLoad: number;
  reservedLoad: number;
  availableSlots: number;
  capacity: number;
  status: "AVAILABLE" | "BUSY";
}

interface GeoResult {
  riderId: string;
}

function parseGeoResults(raw: unknown): GeoResult[] {
  if (!Array.isArray(raw)) {
    throw new Error("Redis GEOSEARCH returned an invalid response.");
  }

  const results: GeoResult[] = [];

  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length < 2) {
      continue;
    }

    const riderId = String(entry[0]);
    const distance = Number(entry[1]);

    if (
      mongoose.Types.ObjectId.isValid(riderId) &&
      Number.isFinite(distance) &&
      distance >= 0
    ) {
      results.push({ riderId });
    }
  }

  return results;
}

function calculateDistanceKm(
  latitude1: number,
  longitude1: number,
  latitude2: number,
  longitude2: number
): number {
  const earthRadiusKm = 6371;
  const toRadians = (degrees: number) => degrees * Math.PI / 180;

  const latitudeDifference = toRadians(latitude2 - latitude1);
  const longitudeDifference = toRadians(longitude2 - longitude1);

  const a =
    Math.sin(latitudeDifference / 2) ** 2 +
    Math.cos(toRadians(latitude1)) *
      Math.cos(toRadians(latitude2)) *
      Math.sin(longitudeDifference / 2) ** 2;

  const boundedA = Math.min(1, Math.max(0, a));

  return (
    2 *
    earthRadiusKm *
    Math.atan2(
      Math.sqrt(boundedA),
      Math.sqrt(1 - boundedA)
    )
  );
}

export async function findNearbyRiders(input: {
  latitude: number;
  longitude: number;
  requiredSlots?: number;
}): Promise<DispatchCandidate[]> {
  const requiredSlots = input.requiredSlots ?? 1;

  if (
    !Number.isSafeInteger(requiredSlots) ||
    requiredSlots < 1 ||
    requiredSlots > 10
  ) {
    throw new Error("requiredSlots must be an integer between 1 and 10.");
  }

  if (
    !Number.isFinite(input.latitude) ||
    input.latitude < -90 ||
    input.latitude > 90 ||
    !Number.isFinite(input.longitude) ||
    input.longitude < -180 ||
    input.longitude > 180
  ) {
    throw new Error("Invalid dispatch coordinates.");
  }

  if (!redis.isReady) {
    throw new Error("Redis is unavailable for rider discovery.");
  }

  const radiusKm = env.DISPATCH_RADIUS_KM;

  const rawResults = await redis.sendCommand([
    "GEOSEARCH",
    RIDER_GEO_KEY,
    "FROMLONLAT",
    String(input.longitude),
    String(input.latitude),
    "BYRADIUS",
    String(radiusKm),
    "km",
    "ASC",
    "WITHDIST"
  ]);

  const geoResults = parseGeoResults(rawResults);

  if (geoResults.length === 0) {
    return [];
  }

  const riderIds = geoResults.map(
    candidate => new mongoose.Types.ObjectId(candidate.riderId)
  );

  const cutoff = new Date(
    Date.now() - env.RIDER_OFFLINE_SECONDS * 1000
  );

  const eligibleRiders = await Rider.find({
  _id: { $in: riderIds },
  status: { $in: ["AVAILABLE", "BUSY"] },
  lastSeenAt: { $gte: cutoff },
  locationUpdatedAt: { $gte: cutoff }
}).exec();

  const candidates: DispatchCandidate[] = [];

  for (const rider of eligibleRiders) {
    if (
  rider.status !== "AVAILABLE" &&
  rider.status !== "BUSY"
) {
  continue;
}
    const activeLoad = rider.activeLoad ?? 0;
    const reservedLoad = rider.reservedLoad ?? 0;

    const availableSlots =
      rider.capacity - activeLoad - reservedLoad;

    if (availableSlots < requiredSlots) {
      continue;
    }

    const latitude = rider.location?.lat;
    const longitude = rider.location?.lng;

    if (
      typeof latitude !== "number" ||
      typeof longitude !== "number"
    ) {
      continue;
    }

    const distanceKm = calculateDistanceKm(
      input.latitude,
      input.longitude,
      latitude,
      longitude
    );

    if (distanceKm > radiusKm) {
      continue;
    }
    if (rider.status !== "AVAILABLE" && rider.status !== "BUSY") {
  continue;
}
   candidates.push({
  riderId: rider._id.toString(),
  userId: rider.userId.toString(),
  distanceKm,
  activeLoad: rider.activeLoad,
  reservedLoad: rider.reservedLoad ?? 0,
  capacity: rider.capacity,
  availableSlots,
  status: rider.status
});
  }

  return candidates.sort(
    (a, b) => a.distanceKm - b.distanceKm
  );
}
