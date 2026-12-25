
import mongoose from "mongoose";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it
} from "vitest";

import { redis, connectRedis, disconnectRedis } from "../../src/config/redis.js";
import { Rider } from "../../src/modules/riders/rider.model.js";
import { findNearbyRiders } from "../../src/modules/dispatch/candidate.service.js";

const TEST_DATABASE_URI =
  "mongodb://localhost:27017/tomato_dispatchos_candidate_test?replicaSet=rs0";

const GEO_KEY = "dispatch:riders:geo";

const integrationEnabled =
  process.env.RUN_DB_INTEGRATION_TESTS === "true";

const integrationDescribe = integrationEnabled ? describe : describe.skip;

integrationDescribe("Dispatch candidate integration", () => {
  const geoMembers = new Set<string>();

  const destination = {
    latitude: 17.385,
    longitude: 78.4867
  };

  async function createRider(input: {
    status?: "AVAILABLE" | "BUSY" | "OFFLINE" | "SUSPENDED";
    capacity?: number;
    activeLoad?: number;
    latitude?: number;
    longitude?: number;
    lastSeenAt?: Date;
    locationUpdatedAt?: Date;
  } = {}) {
    const now = new Date();

    const rider = await Rider.create({
      userId: new mongoose.Types.ObjectId(),
      status: input.status ?? "AVAILABLE",
      capacity: input.capacity ?? 2,
      activeLoad: input.activeLoad ?? 0,
      location: {
        lat: input.latitude ?? destination.latitude,
        lng: input.longitude ?? destination.longitude
      },
      lastSeenAt: input.lastSeenAt ?? now,
      locationUpdatedAt: input.locationUpdatedAt ?? now,
      locationSequence: 1
    });

    return rider;
  }

  async function addToGeo(
    riderId: string,
    latitude = destination.latitude,
    longitude = destination.longitude
  ) {
    await redis.geoAdd(GEO_KEY, {
      longitude,
      latitude,
      member: riderId
    });

    geoMembers.add(riderId);
  }

  beforeAll(async () => {
    const databaseName = new URL(TEST_DATABASE_URI).pathname.slice(1);

    if (!databaseName.endsWith("_test")) {
      throw new Error("Refusing to run outside a test database.");
    }

    await mongoose.connect(TEST_DATABASE_URI);

    if (mongoose.connection.db?.databaseName !== databaseName) {
      throw new Error("Connected to an unexpected MongoDB database.");
    }

    await connectRedis();
    await Rider.init();
  });

  beforeEach(async () => {
    for (const member of geoMembers) {
      await redis.zRem(GEO_KEY, member);
    }

    geoMembers.clear();
    await Rider.deleteMany({});
  });

  afterAll(async () => {
    for (const member of geoMembers) {
      await redis.zRem(GEO_KEY, member);
    }

    geoMembers.clear();

    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }

    if (redis.isReady) {
      await disconnectRedis();
    }
  });

  it("returns eligible riders in nearest-first order", async () => {
    const farther = await createRider({
      latitude: 17.395
    });

    const nearer = await createRider({
      latitude: 17.386
    });

    await addToGeo(farther._id.toString());
    await addToGeo(nearer._id.toString());

    const candidates = await findNearbyRiders(destination);

    expect(candidates).toHaveLength(2);
    expect(candidates[0]?.riderId).toBe(nearer._id.toString());
    expect(candidates[1]?.riderId).toBe(farther._id.toString());
    expect(candidates[0]!.distanceKm).toBeLessThan(
      candidates[1]!.distanceKm
    );
  });

  it("excludes offline, stale and suspended riders", async () => {
    const staleDate = new Date(Date.now() - 120_000);

    const offline = await createRider({
      status: "OFFLINE"
    });

    const stale = await createRider({
      status: "AVAILABLE",
      lastSeenAt: staleDate,
      locationUpdatedAt: staleDate
    });

    const suspended = await createRider({
      status: "SUSPENDED"
    });

    await addToGeo(offline._id.toString());
    await addToGeo(stale._id.toString());
    await addToGeo(suspended._id.toString());

    const candidates = await findNearbyRiders(destination);

    expect(candidates).toHaveLength(0);
  });

  it("excludes riders whose capacity is full", async () => {
    const fullRider = await createRider({
      capacity: 2,
      activeLoad: 2,
      status: "BUSY"
    });

    const availableRider = await createRider({
      capacity: 2,
      activeLoad: 1,
      status: "BUSY"
    });

    await addToGeo(fullRider._id.toString());
    await addToGeo(availableRider._id.toString());

    const candidates = await findNearbyRiders(destination);

    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.riderId).toBe(
      availableRider._id.toString()
    );
    expect(candidates[0]?.activeLoad).toBe(1);
    expect(candidates[0]?.capacity).toBe(2);
  });

  it("ignores Redis GEO entries that have no matching MongoDB rider", async () => {
    const nonexistentRiderId = new mongoose.Types.ObjectId().toString();

    await addToGeo(nonexistentRiderId);

    const candidates = await findNearbyRiders(destination);

    expect(candidates).toHaveLength(0);
  });

  it("uses MongoDB coordinates to calculate final distance and ordering", async () => {
    const riderActuallyNearer = await createRider({
      latitude: 17.386
    });

    const riderActuallyFarther = await createRider({
      latitude: 17.395
    });

    // Both Redis entries deliberately have identical coordinates.
    // MongoDB coordinates must determine the final ordering.
    await addToGeo(riderActuallyNearer._id.toString());
    await addToGeo(riderActuallyFarther._id.toString());

    const candidates = await findNearbyRiders(destination);

    expect(candidates).toHaveLength(2);
    expect(candidates[0]?.riderId).toBe(
      riderActuallyNearer._id.toString()
    );
    expect(candidates[1]?.riderId).toBe(
      riderActuallyFarther._id.toString()
    );
  });

  it("rejects invalid destination coordinates", async () => {
    await expect(
      findNearbyRiders({
        latitude: 95,
        longitude: 78.4867
      })
    ).rejects.toThrow("Invalid dispatch coordinates.");

    await expect(
      findNearbyRiders({
        latitude: 17.385,
        longitude: 200
      })
    ).rejects.toThrow("Invalid dispatch coordinates.");
  });
});
