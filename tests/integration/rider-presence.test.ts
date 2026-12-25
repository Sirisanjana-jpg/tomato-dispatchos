import mongoose from "mongoose";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it
} from "vitest";

import { Rider } from "../../src/modules/riders/rider.model.js";
import { expireStaleRiders } from "../../src/modules/riders/rider-presence.service.js";
import { redis, connectRedis, disconnectRedis } from "../../src/config/redis.js";

const TEST_DATABASE_URI =
  "mongodb://localhost:27017/tomato_dispatchos_rider_presence_test?replicaSet=rs0";

const GEO_KEY = "dispatch:riders:geo";

const integrationEnabled =
  process.env.RUN_DB_INTEGRATION_TESTS === "true";

const integrationDescribe = integrationEnabled ? describe : describe.skip;

integrationDescribe("Rider presence integration", () => {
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
    await Rider.deleteMany({});
  });

  afterAll(async () => {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }

    if (redis.isReady) {
      await disconnectRedis();
    }
  });

  it("marks a stale available rider offline and removes its GEO entry", async () => {
    const rider = await Rider.create({
      userId: new mongoose.Types.ObjectId(),
      status: "AVAILABLE",
      capacity: 2,
      activeLoad: 0,
      location: { lat: 17.385, lng: 78.4867 },
      lastSeenAt: new Date(Date.now() - 120_000),
      locationUpdatedAt: new Date(Date.now() - 120_000),
      locationSequence: 1
    });

    const riderId = rider._id.toString();

    await redis.geoAdd(GEO_KEY, {
      longitude: 78.4867,
      latitude: 17.385,
      member: riderId
    });

    expect(await redis.zScore(GEO_KEY, riderId)).not.toBeNull();

    const expiredCount = await expireStaleRiders();

    const updated = await Rider.findById(rider._id);

    expect(expiredCount).toBe(1);
    expect(updated?.status).toBe("OFFLINE");
    expect(await redis.zScore(GEO_KEY, riderId)).toBeNull();
  });

  it("marks a stale busy rider offline without losing active deliveries", async () => {
    const rider = await Rider.create({
      userId: new mongoose.Types.ObjectId(),
      status: "BUSY",
      capacity: 2,
      activeLoad: 2,
      location: { lat: 17.385, lng: 78.4867 },
      lastSeenAt: new Date(Date.now() - 120_000),
      locationUpdatedAt: new Date(Date.now() - 120_000),
      locationSequence: 5
    });

    await expireStaleRiders();

    const updated = await Rider.findById(rider._id);

    expect(updated?.status).toBe("OFFLINE");
    expect(updated?.activeLoad).toBe(2);
  });

  it("keeps a rider with a fresh heartbeat online", async () => {
    const rider = await Rider.create({
      userId: new mongoose.Types.ObjectId(),
      status: "AVAILABLE",
      capacity: 2,
      activeLoad: 0,
      location: { lat: 17.385, lng: 78.4867 },
      lastSeenAt: new Date(),
      locationUpdatedAt: new Date(),
      locationSequence: 10
    });

    const expiredCount = await expireStaleRiders();

    const updated = await Rider.findById(rider._id);

    expect(expiredCount).toBe(0);
    expect(updated?.status).toBe("AVAILABLE");
  });

  it("never changes a suspended rider's status", async () => {
    const rider = await Rider.create({
      userId: new mongoose.Types.ObjectId(),
      status: "SUSPENDED",
      capacity: 2,
      activeLoad: 0,
      location: { lat: 17.385, lng: 78.4867 },
      lastSeenAt: new Date(Date.now() - 120_000),
      locationUpdatedAt: new Date(Date.now() - 120_000),
      locationSequence: 3
    });

    const expiredCount = await expireStaleRiders();

    const updated = await Rider.findById(rider._id);

    expect(expiredCount).toBe(0);
    expect(updated?.status).toBe("SUSPENDED");
  });

  it("does not expire a rider whose heartbeat becomes fresh before the conditional update", async () => {
    const rider = await Rider.create({
      userId: new mongoose.Types.ObjectId(),
      status: "AVAILABLE",
      capacity: 2,
      activeLoad: 0,
      location: { lat: 17.385, lng: 78.4867 },
      lastSeenAt: new Date(Date.now() - 120_000),
      locationUpdatedAt: new Date(Date.now() - 120_000),
      locationSequence: 7
    });

    const cutoff = new Date(Date.now() - 60_000);

    // Simulate the cleanup scan finding this rider as stale.
    expect(
      await Rider.findOne({
        _id: rider._id,
        status: { $in: ["AVAILABLE", "BUSY"] },
        lastSeenAt: { $lte: cutoff }
      })
    ).not.toBeNull();

    // A fresh heartbeat arrives before the cleanup's conditional update.
    await Rider.updateOne(
      { _id: rider._id },
      { $set: { lastSeenAt: new Date() } }
    );

    const conditionalExpiry = await Rider.findOneAndUpdate(
      {
        _id: rider._id,
        status: { $in: ["AVAILABLE", "BUSY"] },
        $or: [
          { lastSeenAt: null },
          { lastSeenAt: { $lte: cutoff } }
        ]
      },
      { $set: { status: "OFFLINE" } },
      { returnDocument: "after" }
    );

    expect(conditionalExpiry).toBeNull();

    const updated = await Rider.findById(rider._id);
    expect(updated?.status).toBe("AVAILABLE");
  });
});
'@ | Set-Content -Encoding utf8 .\tests\integration\rider-presence.test.ts'