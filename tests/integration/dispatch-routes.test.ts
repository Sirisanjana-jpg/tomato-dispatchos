
import mongoose from "mongoose";
import request from "supertest";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it
} from "vitest";

import app from "../../src/app.js";

import { User } from "../../src/modules/auth/user.model.js";
import { RefreshSession } from "../../src/modules/auth/refresh-session.model.js";
import {
  createAccessToken,
  createSessionId,
  type UserRole
} from "../../src/modules/auth/token.service.js";

import { Rider } from "../../src/modules/riders/rider.model.js";
import { Order } from "../../src/modules/orders/order.model.js";
import { DeliveryBatch } from "../../src/modules/dispatch/delivery-batch.model.js";

const TEST_DATABASE_URI =
  "mongodb://localhost:27017/tomato_dispatchos_dispatch_routes_test?replicaSet=rs0";

const integrationEnabled =
  process.env.RUN_DB_INTEGRATION_TESTS === "true";

const integrationDescribe = integrationEnabled ? describe : describe.skip;

integrationDescribe("Dispatch routes integration", () => {
  const restaurantId = new mongoose.Types.ObjectId();
  const customerId = new mongoose.Types.ObjectId();

  async function createAuthenticatedUser(role: UserRole = "RIDER") {
    const user = await User.create({
      name: "Dispatch Route Test User",
      email: `dispatch-route-${new mongoose.Types.ObjectId()}@example.test`,
      passwordHash: "route-test-password-hash",
      role,
      isActive: true
    });

    const sessionId = createSessionId();

    await RefreshSession.create({
      userId: user._id,
      familyId: sessionId,
      tokenHash: `route-test-${new mongoose.Types.ObjectId()}`,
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

  async function createRider(userId: mongoose.Types.ObjectId) {
    return Rider.create({
      userId,
      status: "BUSY",
      capacity: 4,
      activeLoad: 2,
      reservedLoad: 0,
      location: {
        lat: 17.385,
        lng: 78.4867
      },
      locationUpdatedAt: new Date(),
      lastSeenAt: new Date(),
      locationSequence: 1
    });
  }

  async function createAssignedOrder(
    riderId: mongoose.Types.ObjectId,
    batchId: mongoose.Types.ObjectId
  ) {
    return Order.create({
      customerId,
      restaurantId,
      items: [
        {
          menuItemId: new mongoose.Types.ObjectId(),
          name: "Test Meal",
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
      idempotencyKey: `dispatch-route-${new mongoose.Types.ObjectId()}`,
      idempotencyRequestHash: "dispatch-routes-test-hash",
      dispatchState: "ASSIGNED",
      dispatchVersion: 1,
      riderId,
      batchId,
      dispatchOfferId: null
    });
  }

  async function createAssignedBatch(
    riderId: mongoose.Types.ObjectId,
    count = 2
  ) {
    const batchId = new mongoose.Types.ObjectId();

    const orders = await Promise.all(
      Array.from(
        { length: count },
        () => createAssignedOrder(riderId, batchId)
      )
    );

    const batch = await DeliveryBatch.create({
      _id: batchId,
      restaurantId,
      riderId,
      maxOrders: 2,
      status: "ASSIGNED",
      routeVersion: 0,
      orders: orders.map((order, index) => ({
        orderId: order._id,
        sequence: index + 1,
        status: "ASSIGNED",
        addedAt: new Date(),
        removedAt: null
      }))
    });

    return { batch, orders };
  }

  function requireOrder(
    orders: Awaited<ReturnType<typeof createAssignedOrder>>[]
  ) {
    const order = orders[0];

    if (!order) {
      throw new Error("Expected an order fixture, but none was created.");
    }

    return order;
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

    await Promise.all([
      User.init(),
      RefreshSession.init(),
      Rider.init(),
      Order.init(),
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
  });

  it("rejects requests without an access token", async () => {
    const response = await request(app)
      .post("/api/dispatch/batches/507f1f77bcf86cd799439011/pickup");

    expect(response.status).toBe(401);
    expect(response.body.success).toBe(false);
  });

  it("rejects an invalid access token", async () => {
    const response = await request(app)
      .post("/api/dispatch/batches/507f1f77bcf86cd799439011/pickup")
      .set("Authorization", "Bearer invalid.token.value");

    expect(response.status).toBe(401);
    expect(response.body.success).toBe(false);
  });

  it("rejects authenticated customers from rider-only routes", async () => {
    const { token } = await createAuthenticatedUser("CUSTOMER");

    const response = await request(app)
      .post("/api/dispatch/batches/507f1f77bcf86cd799439011/pickup")
      .set("Authorization", `Bearer ${token}`);

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe("RIDER_ACCESS_REQUIRED");
  });

  it("rejects invalid batch IDs", async () => {
    const { token } = await createAuthenticatedUser("RIDER");

    const response = await request(app)
      .post("/api/dispatch/batches/not-a-valid-id/pickup")
      .set("Authorization", `Bearer ${token}`);

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("INVALID_ID");
  });

  it("allows an authenticated rider to pick up an assigned batch", async () => {
    const { user, token } = await createAuthenticatedUser("RIDER");
    const rider = await createRider(user._id);
    const { batch, orders } = await createAssignedBatch(rider._id, 2);

    const response = await request(app)
      .post(`/api/dispatch/batches/${batch._id}/pickup`)
      .set("Authorization", `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.pickedUp).toBe(true);
    expect(response.body.batchId).toBe(batch._id.toString());
    expect(response.body.orderIds).toHaveLength(2);

    const updatedBatch = await DeliveryBatch.findById(batch._id);

    expect(updatedBatch?.status).toBe("IN_PROGRESS");
    expect(
      updatedBatch?.orders.every(
        (member) => member.status === "PICKED_UP"
      )
    ).toBe(true);

    for (const order of orders) {
      const updatedOrder = await Order.findById(order._id);
      expect(updatedOrder?.status).toBe("PICKED_UP");
    }

    const updatedRider = await Rider.findById(rider._id);
    expect(updatedRider?.activeLoad).toBe(2);
  });

  it("does not allow another rider to pick up the batch", async () => {
    const first = await createAuthenticatedUser("RIDER");
    const second = await createAuthenticatedUser("RIDER");

    const firstRider = await createRider(first.user._id);
    await createRider(second.user._id);

    const { batch } = await createAssignedBatch(firstRider._id, 1);

    const response = await request(app)
      .post(`/api/dispatch/batches/${batch._id}/pickup`)
      .set("Authorization", `Bearer ${second.token}`);

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe("BATCH_NOT_FOUND");

    const unchangedBatch = await DeliveryBatch.findById(batch._id);
    expect(unchangedBatch?.status).toBe("ASSIGNED");
  });

  it("does not allow the same batch to be picked up twice", async () => {
    const { user, token } = await createAuthenticatedUser("RIDER");
    const rider = await createRider(user._id);
    const { batch } = await createAssignedBatch(rider._id, 1);

    const firstResponse = await request(app)
      .post(`/api/dispatch/batches/${batch._id}/pickup`)
      .set("Authorization", `Bearer ${token}`);

    expect(firstResponse.status).toBe(200);

    const secondResponse = await request(app)
      .post(`/api/dispatch/batches/${batch._id}/pickup`)
      .set("Authorization", `Bearer ${token}`);

    expect(secondResponse.status).toBe(409);
    expect(secondResponse.body.error.code).toBe(
      "BATCH_NOT_PICKUP_ELIGIBLE"
    );

    const updatedRider = await Rider.findById(rider._id);
    expect(updatedRider?.activeLoad).toBe(2);
  });

  it("does not allow delivery before batch pickup", async () => {
    const { user, token } = await createAuthenticatedUser("RIDER");
    const rider = await createRider(user._id);
    const { batch, orders } = await createAssignedBatch(rider._id, 1);
    const order = requireOrder(orders);

    const response = await request(app)
      .post(
        `/api/dispatch/batches/${batch._id}/orders/${order._id}/deliver`
      )
      .set("Authorization", `Bearer ${token}`);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe("BATCH_NOT_IN_PROGRESS");

    const unchangedOrder = await Order.findById(order._id);
    expect(unchangedOrder?.status).toBe("READY");

    const unchangedRider = await Rider.findById(rider._id);
    expect(unchangedRider?.activeLoad).toBe(2);
  });

  it("allows a rider to deliver every picked-up order and complete the batch", async () => {
    const { user, token } = await createAuthenticatedUser("RIDER");
    const rider = await createRider(user._id);
    const { batch, orders } = await createAssignedBatch(rider._id, 2);

    const firstOrder = orders[0];
    const secondOrder = orders[1];

    if (!firstOrder || !secondOrder) {
      throw new Error("Expected exactly two order fixtures.");
    }

    const pickupResponse = await request(app)
      .post(`/api/dispatch/batches/${batch._id}/pickup`)
      .set("Authorization", `Bearer ${token}`);

    expect(pickupResponse.status).toBe(200);

    const firstDeliveryResponse = await request(app)
      .post(
        `/api/dispatch/batches/${batch._id}/orders/${firstOrder._id}/deliver`
      )
      .set("Authorization", `Bearer ${token}`);

    expect(firstDeliveryResponse.status).toBe(200);
    expect(firstDeliveryResponse.body.delivered).toBe(true);
    expect(firstDeliveryResponse.body.batchCompleted).toBe(false);

    const secondDeliveryResponse = await request(app)
      .post(
        `/api/dispatch/batches/${batch._id}/orders/${secondOrder._id}/deliver`
      )
      .set("Authorization", `Bearer ${token}`);

    expect(secondDeliveryResponse.status).toBe(200);
    expect(secondDeliveryResponse.body.delivered).toBe(true);
    expect(secondDeliveryResponse.body.batchCompleted).toBe(true);

    const updatedBatch = await DeliveryBatch.findById(batch._id);
    expect(updatedBatch?.status).toBe("COMPLETED");

    for (const order of orders) {
      const updatedOrder = await Order.findById(order._id);
      expect(updatedOrder?.status).toBe("DELIVERED");
    }

    const updatedRider = await Rider.findById(rider._id);
    expect(updatedRider?.activeLoad).toBe(0);
    expect(updatedRider?.status).toBe("AVAILABLE");
  });

  it("does not allow another rider to deliver an order in the batch", async () => {
    const first = await createAuthenticatedUser("RIDER");
    const second = await createAuthenticatedUser("RIDER");

    const firstRider = await createRider(first.user._id);
    await createRider(second.user._id);

    const { batch, orders } = await createAssignedBatch(firstRider._id, 1);
    const order = requireOrder(orders);

    const pickupResponse = await request(app)
      .post(`/api/dispatch/batches/${batch._id}/pickup`)
      .set("Authorization", `Bearer ${first.token}`);

    expect(pickupResponse.status).toBe(200);

    const response = await request(app)
      .post(
        `/api/dispatch/batches/${batch._id}/orders/${order._id}/deliver`
      )
      .set("Authorization", `Bearer ${second.token}`);

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe("BATCH_NOT_FOUND");

    const unchangedOrder = await Order.findById(order._id);
    expect(unchangedOrder?.status).toBe("PICKED_UP");
  });
});
