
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
import { RestaurantProfile } from "../../src/modules/restaurants/restaurant-profile.model.js";
import { env } from "../../src/config/env.js";
import { Rider } from "../../src/modules/riders/rider.model.js";
import { Order } from "../../src/modules/orders/order.model.js";
import { DispatchOffer } from "../../src/modules/dispatch/dispatch-offer.model.js";
import { DeliveryBatch } from "../../src/modules/dispatch/delivery-batch.model.js";
import { OutboxEvent } from "../../src/infrastructure/events/outbox-event.model.js";

import {
  acceptOffer,
  rejectOffer,
  createDispatchOffer
} from "../../src/modules/dispatch/dispatch.service.js";
const TEST_DATABASE_URI =
  "mongodb://localhost:27017/tomato_dispatchos_dispatch_offer_test?replicaSet=rs0";
const GEO_KEY = "dispatch:riders:geo";
const integrationEnabled =
  process.env.RUN_DB_INTEGRATION_TESTS === "true";

const integrationDescribe = integrationEnabled ? describe : describe.skip;

integrationDescribe("Dispatch offer integration", () => {
  const geoMembers = new Set<string>();
  const restaurantId = new mongoose.Types.ObjectId();
  const customerId = new mongoose.Types.ObjectId();

  async function createRider(input: {
    capacity?: number;
    activeLoad?: number;
    reservedLoad?: number;
    status?: "AVAILABLE" | "BUSY" | "OFFLINE" | "SUSPENDED";
  } = {}) {
    const riderUserId = new mongoose.Types.ObjectId();

    return Rider.create({
      userId: riderUserId,
      status: input.status ?? "AVAILABLE",
      capacity: input.capacity ?? 4,
      activeLoad: input.activeLoad ?? 0,
      reservedLoad: input.reservedLoad ?? 0,
      location: {
        lat: 17.385,
        lng: 78.4867
      },
      locationUpdatedAt: new Date(),
      lastSeenAt: new Date(),
      locationSequence: 1
    });
  }
  async function addRiderToGeo(riderId: string) {
    await redis.geoAdd(GEO_KEY, {
      longitude: 78.4867,
      latitude: 17.385,
      member: riderId
    });

    geoMembers.add(riderId);
  }

  async function createQueuedOrder(dispatchVersion = 1) {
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
      idempotencyKey: `test-${new mongoose.Types.ObjectId()}`,
      idempotencyRequestHash: "dispatch-offer-race-test",
      dispatchState: "QUEUED",
      dispatchVersion,
      dispatchOfferId: null,
      riderId: null,
      batchId: null
    });
  }
  async function createReadyOrder(dispatchVersion = 1) {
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
      idempotencyKey: `test-${new mongoose.Types.ObjectId()}`,
      idempotencyRequestHash: "dispatch-offer-test-hash",
      dispatchState: "OFFERING",
      dispatchVersion,
      dispatchOfferId: null,
      riderId: null,
      batchId: null
    });
  }

  async function createOffer(input: {
    riderId: mongoose.Types.ObjectId;
    orders: Array<{
      _id: mongoose.Types.ObjectId;
      dispatchVersion: number;
    }>;
    expiresAt?: Date;
  }) {
    const orderIds = input.orders.map((order) => order._id);
    const primaryOrderId = orderIds[0];

    if (!primaryOrderId) {
      throw new Error("Cannot create an offer without orders.");
    }

    const offer = new DispatchOffer({
      orderId: primaryOrderId,
      orderIds,
      orderVersions: input.orders.map((order) => ({
        orderId: order._id,
        dispatchVersion: order.dispatchVersion
      })),
      riderId: input.riderId,
      dispatchVersion: input.orders[0]!.dispatchVersion,
      status: "OFFERED",
      expiresAt:
        input.expiresAt ?? new Date(Date.now() + 60_000)
    });

    await offer.save();

    await Order.updateMany(
      { _id: { $in: orderIds } },
      {
        $set: {
          dispatchState: "OFFERING",
          dispatchOfferId: offer._id
        }
      }
    );

    return offer;
  }

  async function expectAcceptanceBlocked(
    rider: Awaited<ReturnType<typeof createRider>>,
    offer: Awaited<ReturnType<typeof createOffer>>
  ) {
    await expect(
      acceptOffer(
        rider.userId.toString(),
        offer._id.toString()
      )
    ).rejects.toMatchObject({
      code: "RIDER_NOT_AVAILABLE"
    });

    const updatedRider = await Rider.findById(rider._id);
    const updatedOffer = await DispatchOffer.findById(offer._id);

    expect(updatedRider?.reservedLoad).toBe(1);
    expect(updatedRider?.activeLoad).toBe(0);
    expect(updatedOffer?.status).toBe("OFFERED");

    expect(await DeliveryBatch.countDocuments({})).toBe(0);

    const updatedOrder = await Order.findById(offer.orderId);

    expect(updatedOrder?.dispatchState).toBe("OFFERING");
    expect(updatedOrder?.dispatchOfferId?.toString()).toBe(
      offer._id.toString()
    );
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

    await Promise.all([
      Rider.init(),
      Order.init(),
      DispatchOffer.init(),
      DeliveryBatch.init(),
      OutboxEvent.init(),
      RestaurantProfile.init()
    ]);
  });

  beforeEach(async () => {
    for (const member of geoMembers) {
      await redis.zRem(GEO_KEY, member);
    }

    geoMembers.clear();

    await Promise.all([
      RestaurantProfile.deleteMany({}),
      OutboxEvent.deleteMany({}),
      DeliveryBatch.deleteMany({}),
      DispatchOffer.deleteMany({}),
      Order.deleteMany({}),
      Rider.deleteMany({})
    ]);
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

  afterAll(async () => {
        for (const member of geoMembers) {
      await redis.zRem(GEO_KEY, member);
    }

    geoMembers.clear();

    if (redis.isReady) {
      await disconnectRedis();
    }
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  });
    it("creates only one offer when two dispatch attempts target the same queued order", async () => {
    const rider = await createRider({
      capacity: 4
    });

    await addRiderToGeo(rider._id.toString());

    await RestaurantProfile.create({
      userId: restaurantId,
      name: "Dispatch Test Restaurant",
      address: "Test Address, Hyderabad",
      location: {
        lat: 17.385,
        lng: 78.4867
      },
      isActive: true
    });

    const order = await createQueuedOrder(1);

    const results = await Promise.all([
      createDispatchOffer(order._id.toString(), 1),
      createDispatchOffer(order._id.toString(), 1)
    ]);

    // Exactly one attempt should create the offer.
    expect(
      results.filter((result) => result.created)
    ).toHaveLength(1);

    expect(
      results.filter((result) => !result.created)
    ).toHaveLength(1);

    const offers = await DispatchOffer.find({
      orderId: order._id,
      status: "OFFERED"
    }).lean();

    expect(offers).toHaveLength(1);

    const createdOffer = offers[0]!;

    expect(createdOffer.orderIds.map((id) => id.toString()))
      .toEqual([order._id.toString()]);

    const updatedOrder = await Order.findById(order._id);

    expect(updatedOrder?.dispatchState).toBe("OFFERING");
    expect(updatedOrder?.dispatchOfferId?.toString())
      .toBe(createdOffer._id.toString());

    const updatedRider = await Rider.findById(rider._id);

    expect(updatedRider?.reservedLoad).toBe(1);
    expect(updatedRider?.activeLoad).toBe(0);
  });
    it("does not over-reserve rider capacity when different orders compete concurrently", async () => {
    const rider = await createRider({
      capacity: 1,
      activeLoad: 0,
      reservedLoad: 0
    });

    await addRiderToGeo(rider._id.toString());

    await RestaurantProfile.create({
      userId: restaurantId,
      name: "Dispatch Test Restaurant",
      address: "Test Address, Hyderabad",
      location: {
        lat: 17.385,
        lng: 78.4867
      },
      isActive: true
    });

    const orders = await Promise.all([
      createQueuedOrder(1),
      createQueuedOrder(1)
    ]);

    const results = await Promise.all([
      createDispatchOffer(orders[0]!._id.toString(), 1),
      createDispatchOffer(orders[1]!._id.toString(), 1)
    ]);

    expect(
      results.filter((result) => result.created)
    ).toHaveLength(1);

    expect(
      results.filter((result) => !result.created)
    ).toHaveLength(1);

    const offers = await DispatchOffer.find({
      status: "OFFERED"
    }).lean();

    expect(offers).toHaveLength(1);
    expect(offers[0]!.orderIds).toHaveLength(1);

    const updatedOrders = await Order.find({
      _id: { $in: orders.map((order) => order._id) }
    }).lean();

    expect(
      updatedOrders.filter(
        (order) => order.dispatchState === "OFFERING"
      )
    ).toHaveLength(1);

    expect(
      updatedOrders.filter(
        (order) => order.dispatchState === "QUEUED"
      )
    ).toHaveLength(1);

    const updatedRider = await Rider.findById(rider._id);

    expect(updatedRider?.activeLoad).toBe(0);
    expect(updatedRider?.reservedLoad).toBe(1);
    expect(
      (updatedRider?.activeLoad ?? 0) +
      (updatedRider?.reservedLoad ?? 0)
    ).toBeLessThanOrEqual(updatedRider?.capacity ?? 0);
  });

  it("accepts a multi-order offer and creates one assigned batch", async () => {
    const rider = await createRider({
      capacity: 4,
      activeLoad: 1,
      reservedLoad: 2
    });

    const orders = await Promise.all([
      createReadyOrder(1),
      createReadyOrder(3)
    ]);

    const offer = await createOffer({
      riderId: rider._id,
      orders: orders.map((order) => ({
        _id: order._id,
        dispatchVersion: order.dispatchVersion
      }))
    });

    const result = await acceptOffer(
      rider.userId.toString(),
      offer._id.toString()
    );

    expect(result.accepted).toBe(true);
    expect(result.orderIds).toHaveLength(2);

    const updatedOffer = await DispatchOffer.findById(offer._id);
    expect(updatedOffer?.status).toBe("ACCEPTED");

    const updatedRider = await Rider.findById(rider._id);
    expect(updatedRider?.activeLoad).toBe(3);
    expect(updatedRider?.reservedLoad).toBe(0);
    expect(updatedRider?.status).toBe("AVAILABLE");

    const batch = await DeliveryBatch.findById(result.batchId);

    expect(batch).not.toBeNull();
    expect(batch?.status).toBe("ASSIGNED");
    expect(batch?.orders).toHaveLength(2);

    for (const originalOrder of orders) {
      const updatedOrder = await Order.findById(originalOrder._id);

      expect(updatedOrder?.dispatchState).toBe("ASSIGNED");
      expect(updatedOrder?.riderId?.toString()).toBe(
        rider._id.toString()
      );
      expect(updatedOrder?.batchId?.toString()).toBe(
        result.batchId
      );
      expect(updatedOrder?.dispatchOfferId).toBeNull();
    }
  });

  it("rejects an offer, releases reservation, and requeues eligible orders", async () => {
    const rider = await createRider({
      capacity: 4,
      activeLoad: 1,
      reservedLoad: 2
    });

    const orders = await Promise.all([
      createReadyOrder(2),
      createReadyOrder(5)
    ]);

    const offer = await createOffer({
      riderId: rider._id,
      orders: orders.map((order) => ({
        _id: order._id,
        dispatchVersion: order.dispatchVersion
      }))
    });

    const result = await rejectOffer(
      rider.userId.toString(),
      offer._id.toString()
    );

    expect(result.rejected).toBe(true);
    expect(result.requeuedOrderIds).toHaveLength(2);

    const updatedOffer = await DispatchOffer.findById(offer._id);
    expect(updatedOffer?.status).toBe("REJECTED");

    const updatedRider = await Rider.findById(rider._id);
    expect(updatedRider?.activeLoad).toBe(1);
    expect(updatedRider?.reservedLoad).toBe(0);
    expect(updatedRider?.status).toBe("AVAILABLE");

    for (const originalOrder of orders) {
      const updatedOrder = await Order.findById(originalOrder._id);

      expect(updatedOrder?.dispatchState).toBe("QUEUED");
      expect(updatedOrder?.dispatchOfferId).toBeNull();
      expect(updatedOrder?.dispatchVersion).toBe(
        originalOrder.dispatchVersion + 1
      );
    }

    const events = await OutboxEvent.find({
      eventType: "ORDER_READY"
    });

    expect(events).toHaveLength(2);
    expect(events.every((event) => event.status === "PENDING")).toBe(true);
  });

  it("does not accept the same offer twice", async () => {
    const rider = await createRider({
      capacity: 2,
      reservedLoad: 1
    });

    const order = await createReadyOrder(1);

    const offer = await createOffer({
      riderId: rider._id,
      orders: [{
        _id: order._id,
        dispatchVersion: order.dispatchVersion
      }]
    });

    await acceptOffer(
      rider.userId.toString(),
      offer._id.toString()
    );

    await expect(
      acceptOffer(
        rider.userId.toString(),
        offer._id.toString()
      )
    ).rejects.toMatchObject({
      code: "OFFER_UNAVAILABLE"
    });

    const updatedRider = await Rider.findById(rider._id);

    expect(updatedRider?.activeLoad).toBe(1);
    expect(updatedRider?.reservedLoad).toBe(0);

    expect(await DeliveryBatch.countDocuments({})).toBe(1);
  });

  it("does not release rider capacity twice when rejection is repeated", async () => {
    const rider = await createRider({
      capacity: 3,
      activeLoad: 1,
      reservedLoad: 1
    });

    const order = await createReadyOrder(1);

    const offer = await createOffer({
      riderId: rider._id,
      orders: [{
        _id: order._id,
        dispatchVersion: order.dispatchVersion
      }]
    });

    await rejectOffer(
      rider.userId.toString(),
      offer._id.toString()
    );

    await expect(
      rejectOffer(
        rider.userId.toString(),
        offer._id.toString()
      )
    ).rejects.toMatchObject({
      code: "OFFER_UNAVAILABLE"
    });

    const updatedRider = await Rider.findById(rider._id);

    expect(updatedRider?.activeLoad).toBe(1);
    expect(updatedRider?.reservedLoad).toBe(0);

    expect(
      await OutboxEvent.countDocuments({
        eventType: "ORDER_READY"
      })
    ).toBe(1);
  });

  it("blocks acceptance when rider is offline", async () => {
    const rider = await createRider({
      capacity: 2,
      reservedLoad: 1
    });

    const order = await createReadyOrder(1);

    const offer = await createOffer({
      riderId: rider._id,
      orders: [{
        _id: order._id,
        dispatchVersion: order.dispatchVersion
      }]
    });

    await Rider.updateOne(
      { _id: rider._id },
      { $set: { status: "OFFLINE" } }
    );

    await expectAcceptanceBlocked(rider, offer);
  });

  it("blocks acceptance when rider is suspended", async () => {
    const rider = await createRider({
      capacity: 2,
      reservedLoad: 1
    });

    const order = await createReadyOrder(1);

    const offer = await createOffer({
      riderId: rider._id,
      orders: [{
        _id: order._id,
        dispatchVersion: order.dispatchVersion
      }]
    });

    await Rider.updateOne(
      { _id: rider._id },
      { $set: { status: "SUSPENDED" } }
    );

    await expectAcceptanceBlocked(rider, offer);
  });

  it("blocks acceptance when rider heartbeat is stale", async () => {
    const rider = await createRider({
      capacity: 2,
      reservedLoad: 1
    });

    const order = await createReadyOrder(1);

    const offer = await createOffer({
      riderId: rider._id,
      orders: [{
        _id: order._id,
        dispatchVersion: order.dispatchVersion
      }]
    });

    const staleAt = new Date(
      Date.now() - (env.RIDER_OFFLINE_SECONDS + 30) * 1000
    );

    await Rider.updateOne(
      { _id: rider._id },
      { $set: { lastSeenAt: staleAt } }
    );

    await expectAcceptanceBlocked(rider, offer);
  });

  it("blocks acceptance when rider location is stale", async () => {
    const rider = await createRider({
      capacity: 2,
      reservedLoad: 1
    });

    const order = await createReadyOrder(1);

    const offer = await createOffer({
      riderId: rider._id,
      orders: [{
        _id: order._id,
        dispatchVersion: order.dispatchVersion
      }]
    });

    const staleAt = new Date(
      Date.now() - (env.RIDER_OFFLINE_SECONDS + 30) * 1000
    );

    await Rider.updateOne(
      { _id: rider._id },
      { $set: { locationUpdatedAt: staleAt } }
    );

    await expectAcceptanceBlocked(rider, offer);
  });

  it("preserves offline status when rejecting an offer", async () => {
    const rider = await createRider({
      capacity: 3,
      activeLoad: 0,
      reservedLoad: 1
    });

    const order = await createReadyOrder(1);

    const offer = await createOffer({
      riderId: rider._id,
      orders: [{
        _id: order._id,
        dispatchVersion: order.dispatchVersion
      }]
    });

    await Rider.updateOne(
      { _id: rider._id },
      { $set: { status: "OFFLINE" } }
    );

    const result = await rejectOffer(
      rider.userId.toString(),
      offer._id.toString()
    );

    expect(result.rejected).toBe(true);
    expect(result.requeuedOrderIds).toHaveLength(1);

    const updatedRider = await Rider.findById(rider._id);

    expect(updatedRider?.status).toBe("OFFLINE");
    expect(updatedRider?.reservedLoad).toBe(0);
  });

  it("preserves suspended status when rejecting an offer", async () => {
    const rider = await createRider({
      capacity: 3,
      activeLoad: 0,
      reservedLoad: 1
    });

    const order = await createReadyOrder(1);

    const offer = await createOffer({
      riderId: rider._id,
      orders: [{
        _id: order._id,
        dispatchVersion: order.dispatchVersion
      }]
    });

    await Rider.updateOne(
      { _id: rider._id },
      { $set: { status: "SUSPENDED" } }
    );

    const result = await rejectOffer(
      rider.userId.toString(),
      offer._id.toString()
    );

    expect(result.rejected).toBe(true);
    expect(result.requeuedOrderIds).toHaveLength(1);

    const updatedRider = await Rider.findById(rider._id);

    expect(updatedRider?.status).toBe("SUSPENDED");
    expect(updatedRider?.reservedLoad).toBe(0);
  });

  it("allows only one winner when acceptance and rejection race", async () => {
    const rider = await createRider({
      capacity: 2,
      reservedLoad: 1
    });

    const order = await createReadyOrder(1);

    const offer = await createOffer({
      riderId: rider._id,
      orders: [{
        _id: order._id,
        dispatchVersion: order.dispatchVersion
      }]
    });

    const results = await Promise.allSettled([
      acceptOffer(
        rider.userId.toString(),
        offer._id.toString()
      ),
      rejectOffer(
        rider.userId.toString(),
        offer._id.toString()
      )
    ]);

    const successes = results.filter(
      (result) => result.status === "fulfilled"
    );

    expect(successes).toHaveLength(1);

    const updatedOffer = await DispatchOffer.findById(offer._id);

    expect(["ACCEPTED", "REJECTED"]).toContain(
      updatedOffer?.status
    );

    const updatedRider = await Rider.findById(rider._id);

    expect(updatedRider?.reservedLoad).toBe(0);

    if (updatedOffer?.status === "ACCEPTED") {
      expect(updatedRider?.activeLoad).toBe(1);
      expect(await DeliveryBatch.countDocuments({})).toBe(1);

      const updatedOrder = await Order.findById(order._id);
      expect(updatedOrder?.dispatchState).toBe("ASSIGNED");
    } else {
      expect(updatedRider?.activeLoad).toBe(0);
      expect(await DeliveryBatch.countDocuments({})).toBe(0);

      const updatedOrder = await Order.findById(order._id);
      expect(updatedOrder?.dispatchState).toBe("QUEUED");
    }
  });
});
