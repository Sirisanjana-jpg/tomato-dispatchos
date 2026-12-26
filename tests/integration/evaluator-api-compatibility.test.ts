import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const TEST_DATABASE_URI = "mongodb://localhost:27017/tomato_dispatchos_evaluator_api_test?replicaSet=rs0";
const enabled = process.env.RUN_DB_INTEGRATION_TESTS === "true";
const integrationDescribe = enabled ? describe : describe.skip;

integrationDescribe("Evaluator API compatibility routes", () => {
  let app: typeof import("../../src/app.js").default;
  let redisModule: typeof import("../../src/config/redis.js");
  let User: typeof import("../../src/modules/auth/user.model.js").User;
  let RefreshSession: typeof import("../../src/modules/auth/refresh-session.model.js").RefreshSession;
  let Rider: typeof import("../../src/modules/riders/rider.model.js").Rider;
  let Order: typeof import("../../src/modules/orders/order.model.js").Order;
  let MenuItem: typeof import("../../src/modules/orders/menu-item.model.js").MenuItem;
  let RestaurantProfile: typeof import("../../src/modules/restaurants/restaurant-profile.model.js").RestaurantProfile;
  let DispatchOffer: typeof import("../../src/modules/dispatch/dispatch-offer.model.js").DispatchOffer;
  let createAccessToken: typeof import("../../src/modules/auth/token.service.js").createAccessToken;
  let createSessionId: typeof import("../../src/modules/auth/token.service.js").createSessionId;
  let hashPassword: typeof import("../../src/modules/auth/password.service.js").hashPassword;
  const users: Array<{ id: string; sessionId: string }> = [];
  const geoMembers: string[] = [];

  beforeAll(async () => {
    process.env.MONGODB_URI = TEST_DATABASE_URI;
    process.env.ENABLE_EVAL_HOOKS = "false";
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
    ({ Order } = await import("../../src/modules/orders/order.model.js"));
    ({ MenuItem } = await import("../../src/modules/orders/menu-item.model.js"));
    ({ RestaurantProfile } = await import("../../src/modules/restaurants/restaurant-profile.model.js"));
    ({ DispatchOffer } = await import("../../src/modules/dispatch/dispatch-offer.model.js"));
    ({ createAccessToken, createSessionId } = await import("../../src/modules/auth/token.service.js"));
    ({ hashPassword } = await import("../../src/modules/auth/password.service.js"));
  });

  afterAll(async () => {
    const ids = users.map((user) => new mongoose.Types.ObjectId(user.id));
    const riders = await Rider.find({ userId: { $in: ids } }).select("_id").lean();
    const riderIds = riders.map((rider) => rider._id);
    if (geoMembers.length) await redisModule.redis.zRem("dispatch:riders:geo", geoMembers);
    await Promise.all([
      Order.deleteMany({ customerId: { $in: ids } }),
      MenuItem.deleteMany({ restaurantId: { $in: ids } }),
      RestaurantProfile.deleteMany({ userId: { $in: ids } }),
      DispatchOffer.deleteMany({ riderId: { $in: riderIds } }),
      Rider.deleteMany({ userId: { $in: ids } }),
      RefreshSession.deleteMany({ userId: { $in: ids } }),
      User.deleteMany({ _id: { $in: ids } })
    ]);
    if (redisModule?.redis.isOpen) await redisModule.disconnectRedis();
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  });

  it("serves order GET, rider location/offers and the exact SSE tracking alias", async () => {
    const passwordHash = await hashPassword("Evaluator-api-test-only-password");
    async function createUser(role: "CUSTOMER" | "RIDER" | "RESTAURANT") {
      const user = await User.create({ name: `${role} test`, email: `${role.toLowerCase()}-${new mongoose.Types.ObjectId()}@test.invalid`, passwordHash, role, isActive: true });
      const sessionId = createSessionId();
      await RefreshSession.create({ userId: user._id, familyId: sessionId, tokenHash: `test-${user._id}`, expiresAt: new Date(Date.now() + 60 * 60_000), consumedAt: null, revokedAt: null });
      users.push({ id: user._id.toString(), sessionId });
      return { id: user._id.toString(), token: createAccessToken(user._id.toString(), role, sessionId) };
    }

    const customer = await createUser("CUSTOMER");
    const riderUser = await createUser("RIDER");
    const restaurantUser = await createUser("RESTAURANT");
    await RestaurantProfile.create({
      userId: restaurantUser.id, name: "Evaluator API Test Restaurant",
      address: "Test pickup, Hyderabad, Telangana, India",
      location: { lat: 17.385, lng: 78.4867 }, isActive: true, isAcceptingOrders: true
    });
    const menuItem = await MenuItem.create({
      restaurantId: restaurantUser.id, name: "Evaluator API Test Meal", price: 100, pricePaise: 10_000, isAvailable: true
    });
    const rider = await Rider.create({ userId: riderUser.id, status: "AVAILABLE", capacity: 2, activeLoad: 0, reservedLoad: 0, location: { lat: 17.385, lng: 78.4867 }, locationUpdatedAt: new Date(), lastSeenAt: new Date(), locationSequence: 0 });
    await redisModule.redis.geoAdd("dispatch:riders:geo", { longitude: 78.4867, latitude: 17.385, member: rider._id.toString() });
    geoMembers.push(rider._id.toString());

    const order = await Order.create({
      customerId: customer.id,
      restaurantId: new mongoose.Types.ObjectId(),
      items: [{ menuItemId: new mongoose.Types.ObjectId(), name: "API test meal", quantity: 1, unitPricePaise: 10_000, subtotalPaise: 10_000 }],
      totalPaise: 10_000,
      status: "DELIVERED",
      paymentStatus: "SUCCEEDED",
      deliveryLocation: { lat: 17.386, lng: 78.487 },
      idempotencyKey: `api-test-${new mongoose.Types.ObjectId()}`,
      idempotencyRequestHash: "api-compat-test",
      dispatchState: "ASSIGNED",
      dispatchVersion: 1,
      riderId: rider._id
    });

    const idempotencyKey = `evaluator-order-${new mongoose.Types.ObjectId()}`;
    const createPayload = { items: [{ menuItemId: menuItem._id.toString(), quantity: 1 }], deliveryLocation: { lat: 17.386, lng: 78.487 } };
    const createdResponse = await request(app).post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .set("Idempotency-Key", idempotencyKey)
      .send(createPayload)
      .expect(201);
    expect(createdResponse.body.id).toBeTruthy();
    expect(createdResponse.body.status).toBe("PENDING_PAYMENT");
    expect(createdResponse.body.total).toBe(10_000);
    const idempotentRetry = await request(app).post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .set("Idempotency-Key", idempotencyKey)
      .send(createPayload)
      .expect(201);
    expect(idempotentRetry.body.id).toBe(createdResponse.body.id);
    await request(app).post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .set("Idempotency-Key", idempotencyKey)
      .send({ ...createPayload, items: [{ menuItemId: menuItem._id.toString(), quantity: 2 }] })
      .expect(409);

    const orderResponse = await request(app).get(`/api/orders/${order._id}`).set("Authorization", `Bearer ${customer.token}`).expect(200);
    expect(orderResponse.body.data.id).toBe(order._id.toString());

    await request(app).post(`/api/riders/${rider._id}/location`).set("Authorization", `Bearer ${riderUser.token}`).send({ lat: 17.386, lng: 78.488, sequence: 1 }).expect(200);
    const updatedRider = await Rider.findById(rider._id);
    expect(updatedRider?.locationSequence).toBe(1);

    const offersResponse = await request(app).get(`/api/riders/${rider._id}/offers`).set("Authorization", `Bearer ${riderUser.token}`).expect(200);
    expect(offersResponse.body).toEqual({ offers: [] });

    const trackingResponse = await request(app).get(`/api/orders/${order._id}/track`).set("Authorization", `Bearer ${customer.token}`).expect(200);
    expect(trackingResponse.headers["content-type"]).toContain("text/event-stream");
    expect(trackingResponse.text).toContain(order._id.toString());

    const supportResponse = await request(app).post("/api/support/ask")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({ orderId: order._id.toString(), question: "Where is my order?" })
      .expect(200);
    expect(supportResponse.body.data.orderStatus).toBe("DELIVERED");
    expect(supportResponse.body.data.delayReason).toBe("ORDER_DELIVERED");

    const queuedOrder = await Order.create({
      customerId: customer.id,
      restaurantId: new mongoose.Types.ObjectId(),
      items: [{ menuItemId: new mongoose.Types.ObjectId(), name: "Queued support meal", quantity: 1, unitPricePaise: 12_000, subtotalPaise: 12_000 }],
      totalPaise: 12_000, status: "READY", paymentStatus: "SUCCEEDED",
      deliveryLocation: { lat: 17.386, lng: 78.487 },
      idempotencyKey: `support-test-${new mongoose.Types.ObjectId()}`,
      idempotencyRequestHash: "support-queued-order-test", dispatchState: "QUEUED", dispatchVersion: 1
    });
    const delayResponse = await request(app).post("/api/support/ask")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({ order_id: queuedOrder._id.toString(), question: "Why is my order late?" })
      .expect(200);
    expect(delayResponse.body.data.delayReason).toBe("AWAITING_DISPATCH");
  });
});
