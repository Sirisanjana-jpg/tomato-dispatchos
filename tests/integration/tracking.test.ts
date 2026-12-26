import mongoose from "mongoose";
import { env } from "../../src/config/env.js";
import request from "supertest";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it
} from "vitest";
import {
  connectRedis,
  disconnectRedis,
  redis
} from "../../src/config/redis.js";
import app from "../../src/app.js";
import { User } from "../../src/modules/auth/user.model.js";
import { RefreshSession } from "../../src/modules/auth/refresh-session.model.js";
import {
  createAccessToken,
  createSessionId,
  type UserRole
} from "../../src/modules/auth/token.service.js";

import { Order } from "../../src/modules/orders/order.model.js";
import { Rider } from "../../src/modules/riders/rider.model.js";
import { DeliveryBatch } from "../../src/modules/dispatch/delivery-batch.model.js";

import { getTrackingSnapshot } from "../../src/modules/tracking/tracking.service.js";

const TEST_DATABASE_URI =
  "mongodb://localhost:27017/tomato_dispatchos_tracking_test?replicaSet=rs0";

const integrationEnabled =
  process.env.RUN_DB_INTEGRATION_TESTS === "true";

const integrationDescribe = integrationEnabled ? describe : describe.skip;

integrationDescribe("Tracking integration", () => {
  async function createAuthenticatedUser(role: UserRole = "CUSTOMER") {
    const user = await User.create({
      name: "Tracking Test User",
      email: `tracking-${new mongoose.Types.ObjectId()}@example.test`,
      passwordHash: "tracking-test-password-hash",
      role,
      isActive: true
    });

    const sessionId = createSessionId();

    await RefreshSession.create({
      userId: user._id,
      familyId: sessionId,
      tokenHash: `tracking-test-${new mongoose.Types.ObjectId()}`,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      revokedAt: null
    });

    const token = createAccessToken(
      user._id.toString(),
      role,
      sessionId
    );

    return { user, token };
  }

  async function createOrder(customerId: mongoose.Types.ObjectId, overrides = {}) {
    return Order.create({
      customerId,
      restaurantId: new mongoose.Types.ObjectId(),
      items: [
        {
          menuItemId: new mongoose.Types.ObjectId(),
          name: "Tracking Test Meal",
          quantity: 1,
          unitPricePaise: 25000,
          subtotalPaise: 25000
        }
      ],
      totalPaise: 25000,
      status: "READY",
      paymentStatus: "SUCCEEDED",
      deliveryLocation: {
        lat: 17.386,
        lng: 78.487
      },
      idempotencyKey: `tracking-${new mongoose.Types.ObjectId()}`,
      idempotencyRequestHash: "tracking-test-hash",
      dispatchState: "QUEUED",
      dispatchVersion: 1,
      riderId: null,
      batchId: null,
      dispatchOfferId: null,
      ...overrides
    });
  }

  beforeAll(async () => {
    const databaseName = new URL(TEST_DATABASE_URI).pathname.slice(1);
    await connectRedis();
    if (!databaseName.endsWith("_test")) {
      throw new Error("Refusing to run outside a test database.");
    }

    await mongoose.connect(TEST_DATABASE_URI);

    if (mongoose.connection.db?.databaseName !== databaseName) {
      throw new Error("Connected to an unexpected MongoDB database.");
    }

    await Promise.all([
      User.init(),
      RefreshSession.init(),
      Order.init(),
      Rider.init(),
      DeliveryBatch.init()
    ]);
  });

  beforeEach(async () => {
    await Promise.all([
      DeliveryBatch.deleteMany({}),
      Order.deleteMany({}),
      Rider.deleteMany({}),
      RefreshSession.deleteMany({}),
      User.deleteMany({})
    ]);
  });

  afterAll(async () => {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
    if (redis.isReady) {
  await disconnectRedis();
}
  });

  it("rejects requests without authentication", async () => {
    const response = await request(app)
      .get("/api/tracking/orders/507f1f77bcf86cd799439011/stream");

    expect(response.status).toBe(401);
    expect(response.body.success).toBe(false);
  });

  it("rejects non-customer roles", async () => {
    const { token } = await createAuthenticatedUser("RIDER");

    const response = await request(app)
      .get("/api/tracking/orders/507f1f77bcf86cd799439011/stream")
      .set("Authorization", `Bearer ${token}`);

    expect(response.status).toBe(403);
    expect(response.body.success).toBe(false);
  });

  it("does not expose another customer's order", async () => {
    const owner = await createAuthenticatedUser("CUSTOMER");
    const otherCustomer = await createAuthenticatedUser("CUSTOMER");
    const order = await createOrder(owner.user._id);

    const response = await request(app)
      .get(`/api/tracking/orders/${order._id}/stream`)
      .set("Authorization", `Bearer ${otherCustomer.token}`);

    expect(response.status).toBe(404);
    expect(response.body.success).toBe(false);
  });

  it("returns an unassigned order without rider location or ETA", async () => {
    const customer = await createAuthenticatedUser("CUSTOMER");
    const order = await createOrder(customer.user._id);

    const snapshot = await getTrackingSnapshot(
      customer.user._id.toString(),
      order._id.toString()
    );

    expect(snapshot.orderId).toBe(order._id.toString());
    expect(snapshot.status).toBe("READY");
    expect(snapshot.rider).toBeNull();
    expect(snapshot.etaMinutes).toBeNull();
    expect(snapshot.batch).toBeNull();
  });

  it("returns the latest rider location when the rider location changes", async () => {
    const customer = await createAuthenticatedUser("CUSTOMER");

    const rider = await Rider.create({
      userId: new mongoose.Types.ObjectId(),
      status: "BUSY",
      capacity: 2,
      activeLoad: 1,
      reservedLoad: 0,
      location: {
        lat: 17.385,
        lng: 78.4867
      },
      locationUpdatedAt: new Date(),
      lastSeenAt: new Date(),
      locationSequence: 1
    });

    const order = await createOrder(customer.user._id, {
      status: "PICKED_UP",
      dispatchState: "ASSIGNED",
      riderId: rider._id
    });

    const first = await getTrackingSnapshot(
      customer.user._id.toString(),
      order._id.toString()
    );

    expect(first.rider?.location.lat).toBe(17.385);
    expect(first.etaMinutes).not.toBeNull();

    await Rider.updateOne(
      { _id: rider._id },
      {
        $set: {
          "location.lat": 17.39,
          "location.lng": 78.49,
          locationUpdatedAt: new Date(),
          lastSeenAt: new Date()
        },
        $inc: { locationSequence: 1 }
      }
    );

    const second = await getTrackingSnapshot(
      customer.user._id.toString(),
      order._id.toString()
    );

    expect(second.rider?.location.lat).toBe(17.39);
    expect(second.rider?.location.lng).toBe(78.49);
    expect(second.rider?.locationUpdatedAt?.getTime()).toBeGreaterThanOrEqual(
      first.rider?.locationUpdatedAt?.getTime() ?? 0
    );
  });

  it("does not calculate ETA when the rider last-seen timestamp is stale", async () => {
    const customer = await createAuthenticatedUser("CUSTOMER");

    const staleTime = new Date(
      Date.now() - (env.RIDER_OFFLINE_SECONDS + 5) * 1000
    );

    const rider = await Rider.create({
      userId: new mongoose.Types.ObjectId(),
      status: "BUSY",
      capacity: 2,
      activeLoad: 1,
      reservedLoad: 0,
      location: {
        lat: 17.385,
        lng: 78.4867
      },
      locationUpdatedAt: new Date(),
      lastSeenAt: staleTime,
      locationSequence: 1
    });

    const order = await createOrder(customer.user._id, {
      status: "PICKED_UP",
      dispatchState: "ASSIGNED",
      riderId: rider._id
    });

    const snapshot = await getTrackingSnapshot(
      customer.user._id.toString(),
      order._id.toString()
    );

    expect(snapshot.rider?.location.lat).toBe(17.385);
    expect(snapshot.rider?.location.lng).toBe(78.4867);
    expect(snapshot.etaMinutes).toBeNull();
  });

  it("does not calculate ETA when the rider location timestamp is missing", async () => {
    const customer = await createAuthenticatedUser("CUSTOMER");

    const rider = await Rider.create({
      userId: new mongoose.Types.ObjectId(),
      status: "BUSY",
      capacity: 2,
      activeLoad: 1,
      reservedLoad: 0,
      location: {
        lat: 17.385,
        lng: 78.4867
      },
      locationUpdatedAt: null,
      lastSeenAt: new Date(),
      locationSequence: 1
    });

    const order = await createOrder(customer.user._id, {
      status: "PICKED_UP",
      dispatchState: "ASSIGNED",
      riderId: rider._id
    });

    const snapshot = await getTrackingSnapshot(
      customer.user._id.toString(),
      order._id.toString()
    );

    expect(snapshot.rider?.location.lat).toBe(17.385);
    expect(snapshot.etaMinutes).toBeNull();
  });
  it("sends the final tracking snapshot and closes for delivered orders", async () => {
    const customer = await createAuthenticatedUser("CUSTOMER");

    const order = await createOrder(customer.user._id, {
      status: "DELIVERED",
      dispatchState: "ASSIGNED"
    });

    const response = await request(app)
      .get(`/api/tracking/orders/${order._id}/stream`)
      .set("Authorization", `Bearer ${customer.token}`)
      .timeout({ response: 3000, deadline: 5000 });

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toContain("text/event-stream");
    expect(response.text).toContain("event: tracking");
    expect(response.text).toContain('"status":"DELIVERED"');
  });

  it("returns 404 for an invalid order ID", async () => {
    const customer = await createAuthenticatedUser("CUSTOMER");

    const response = await request(app)
      .get("/api/tracking/orders/not-an-object-id/stream")
      .set("Authorization", `Bearer ${customer.token}`);

    expect(response.status).toBe(404);
  });
});
