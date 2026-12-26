import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const TEST_DATABASE_URI = "mongodb://localhost:27017/tomato_dispatchos_eval_actor_test?replicaSet=rs0";
const enabled = process.env.RUN_DB_INTEGRATION_TESTS === "true";
const integrationDescribe = enabled ? describe : describe.skip;

integrationDescribe("Evaluator actor hook integration", () => {
  let app: typeof import("../../src/app.js").default;
  let redisModule: typeof import("../../src/config/redis.js");
  let User: typeof import("../../src/modules/auth/user.model.js").User;
  let RefreshSession: typeof import("../../src/modules/auth/refresh-session.model.js").RefreshSession;
  let Rider: typeof import("../../src/modules/riders/rider.model.js").Rider;
  let RestaurantProfile: typeof import("../../src/modules/restaurants/restaurant-profile.model.js").RestaurantProfile;
  let findNearbyRiders: typeof import("../../src/modules/dispatch/candidate.service.js").findNearbyRiders;
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    process.env.ENABLE_EVAL_HOOKS = "true";
    process.env.MONGODB_URI = TEST_DATABASE_URI;
    const dbName = new URL(TEST_DATABASE_URI).pathname.slice(1);
    if (!dbName.endsWith("_test")) throw new Error("Refusing non-test database.");
    await mongoose.connect(TEST_DATABASE_URI);
    if (mongoose.connection.db?.databaseName !== dbName) throw new Error("Unexpected test database.");

    redisModule = await import("../../src/config/redis.js");
    await redisModule.connectRedis();
    ({ default: app } = await import("../../src/app.js"));
    ({ User } = await import("../../src/modules/auth/user.model.js"));
    ({ RefreshSession } = await import("../../src/modules/auth/refresh-session.model.js"));
    ({ Rider } = await import("../../src/modules/riders/rider.model.js"));
    ({ RestaurantProfile } = await import("../../src/modules/restaurants/restaurant-profile.model.js"));
    ({ findNearbyRiders } = await import("../../src/modules/dispatch/candidate.service.js"));
    await Promise.all([User.init(), RefreshSession.init(), Rider.init(), RestaurantProfile.init()]);
  });

  afterAll(async () => {
    if (createdUserIds.length) {
      const ids = createdUserIds.map((id) => new mongoose.Types.ObjectId(id));
      const riders = await Rider.find({ userId: { $in: ids } }).select("_id").lean();
      await redisModule.redis.zRem("dispatch:riders:geo", riders.map((rider) => rider._id.toString()));
      await Promise.all([
        Rider.deleteMany({ userId: { $in: ids } }),
        RestaurantProfile.deleteMany({ userId: { $in: ids } }),
        RefreshSession.deleteMany({ userId: { $in: ids } }),
        User.deleteMany({ _id: { $in: ids } })
      ]);
    }
    if (redisModule?.redis.isOpen) await redisModule.disconnectRedis();
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  });

  it("creates valid authenticated actors and registers evaluator riders in GEO", async () => {
    const response = await request(app).post("/api/eval/actors").send({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 17.385, lng: 78.4867 },
      rider_capacity: 2
    }).expect(201);

    expect(response.body.riders).toHaveLength(1);
    expect(response.body.restaurants).toHaveLength(1);
    expect(response.body.customers).toHaveLength(1);
    const rider = response.body.riders[0] as { id: string; token: string; capacity: number };
    const restaurant = response.body.restaurants[0] as { id: string; token: string };
    const customer = response.body.customers[0] as { id: string; token: string };
    expect(rider.capacity).toBe(2);

    const riderProfile = await Rider.findById(rider.id).lean();
    expect(riderProfile).not.toBeNull();
    expect(riderProfile?.status).toBe("AVAILABLE");
    expect(riderProfile?.locationUpdatedAt).toBeInstanceOf(Date);
    expect(riderProfile?.lastSeenAt).toBeInstanceOf(Date);
    expect(riderProfile?.locationSequence).toBe(0);

    const riderUserId = riderProfile!.userId.toString();
    createdUserIds.push(riderUserId, restaurant.id, customer.id);

    await request(app).get("/api/auth/me").set("Authorization", `Bearer ${customer.token}`).expect(200);
    await request(app).get(`/api/riders/${rider.id}/offers`).set("Authorization", `Bearer ${rider.token}`).expect(200);

    const candidates = await findNearbyRiders({ latitude: 17.385, longitude: 78.4867, requiredSlots: 1 });
    expect(candidates.some((candidate) => candidate.riderId === rider.id)).toBe(true);

    const restaurantUser = await User.findById(restaurant.id).lean();
    expect(restaurantUser?.role).toBe("RESTAURANT");
    expect(await RestaurantProfile.exists({ userId: restaurant.id, isActive: true })).toBeTruthy();
  });
});
