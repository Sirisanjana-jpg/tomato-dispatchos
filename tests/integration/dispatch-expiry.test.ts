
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
import { Order } from "../../src/modules/orders/order.model.js";
import { DispatchOffer } from "../../src/modules/dispatch/dispatch-offer.model.js";
import { OutboxEvent } from "../../src/infrastructure/events/outbox-event.model.js";
import { expireDispatchOffers } from "../../src/modules/dispatch/dispatch-expiry.service.js";

const TEST_DATABASE_URI =
  "mongodb://localhost:27017/tomato_dispatchos_dispatch_expiry_test?replicaSet=rs0";

const integrationEnabled =
  process.env.RUN_DB_INTEGRATION_TESTS === "true";

const integrationDescribe = integrationEnabled ? describe : describe.skip;

integrationDescribe("Dispatch expiry integration", () => {
  const restaurantId = new mongoose.Types.ObjectId();
  const customerId = new mongoose.Types.ObjectId();

  async function createRider(input: {
    capacity?: number;
    activeLoad?: number;
    reservedLoad?: number;
    status?: "AVAILABLE" | "BUSY" | "OFFLINE" | "SUSPENDED";
  } = {}) {
    return Rider.create({
      userId: new mongoose.Types.ObjectId(),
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
      idempotencyKey: `expiry-test-${new mongoose.Types.ObjectId()}`,
      idempotencyRequestHash: "dispatch-expiry-test-hash",
      dispatchState: "OFFERING",
      dispatchVersion,
      dispatchOfferId: null,
      riderId: null,
      batchId: null
    });
  }

  async function createExpiredOffer(input: {
    riderId: mongoose.Types.ObjectId;
    orders: Array<{
      _id: mongoose.Types.ObjectId;
      dispatchVersion: number;
    }>;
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
      expiresAt: new Date(Date.now() - 60_000)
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
      Rider.init(),
      Order.init(),
      DispatchOffer.init(),
      OutboxEvent.init()
    ]);
  });

  beforeEach(async () => {
    await Promise.all([
      OutboxEvent.deleteMany({}),
      DispatchOffer.deleteMany({}),
      Order.deleteMany({}),
      Rider.deleteMany({})
    ]);
  });

  afterAll(async () => {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  });

  it("expires an offer, releases capacity, and requeues every eligible order", async () => {
    const rider = await createRider({
      capacity: 4,
      activeLoad: 1,
      reservedLoad: 2
    });

    const orders = await Promise.all([
      createReadyOrder(2),
      createReadyOrder(5)
    ]);

    const offer = await createExpiredOffer({
      riderId: rider._id,
      orders: orders.map((order) => ({
        _id: order._id,
        dispatchVersion: order.dispatchVersion
      }))
    });

    const result = await expireDispatchOffers();

    expect(result.scanned).toBe(1);
    expect(result.expired).toBe(1);
    expect(result.requeuedOrders).toBe(2);

    const updatedOffer = await DispatchOffer.findById(offer._id);
    expect(updatedOffer?.status).toBe("EXPIRED");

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

  it("does not release capacity or enqueue events twice when expiry runs concurrently", async () => {
    const rider = await createRider({
      capacity: 3,
      activeLoad: 1,
      reservedLoad: 1
    });

    const order = await createReadyOrder(3);

    const offer = await createExpiredOffer({
      riderId: rider._id,
      orders: [{
        _id: order._id,
        dispatchVersion: order.dispatchVersion
      }]
    });

    const results = await Promise.all([
      expireDispatchOffers(),
      expireDispatchOffers()
    ]);

    expect(results.reduce((sum, item) => sum + item.expired, 0)).toBe(1);
    expect(results.reduce((sum, item) => sum + item.requeuedOrders, 0)).toBe(1);

    const updatedOffer = await DispatchOffer.findById(offer._id);
    expect(updatedOffer?.status).toBe("EXPIRED");

    const updatedRider = await Rider.findById(rider._id);
    expect(updatedRider?.activeLoad).toBe(1);
    expect(updatedRider?.reservedLoad).toBe(0);

    const updatedOrder = await Order.findById(order._id);
    expect(updatedOrder?.dispatchVersion).toBe(4);
    expect(updatedOrder?.dispatchState).toBe("QUEUED");

    expect(
      await OutboxEvent.countDocuments({
        eventType: "ORDER_READY"
      })
    ).toBe(1);
  });

  it("releases the full reservation but does not requeue a cancelled order", async () => {
    const rider = await createRider({
      capacity: 4,
      activeLoad: 1,
      reservedLoad: 2
    });

    const orders = await Promise.all([
      createReadyOrder(1),
      createReadyOrder(4)
    ]);

    const offer = await createExpiredOffer({
      riderId: rider._id,
      orders: orders.map((order) => ({
        _id: order._id,
        dispatchVersion: order.dispatchVersion
      }))
    });

    await Order.updateOne(
      { _id: orders[1]!._id },
      {
        $set: {
          status: "CANCELLED"
        }
      }
    );

    const result = await expireDispatchOffers();

    expect(result.expired).toBe(1);
    expect(result.requeuedOrders).toBe(1);

    const updatedRider = await Rider.findById(rider._id);
    expect(updatedRider?.reservedLoad).toBe(0);
    expect(updatedRider?.activeLoad).toBe(1);

    const requeuedOrder = await Order.findById(orders[0]!._id);
    expect(requeuedOrder?.dispatchState).toBe("QUEUED");
    expect(requeuedOrder?.dispatchVersion).toBe(2);

    const cancelledOrder = await Order.findById(orders[1]!._id);
    expect(cancelledOrder?.status).toBe("CANCELLED");
    expect(cancelledOrder?.dispatchState).toBe("OFFERING");
    expect(cancelledOrder?.dispatchVersion).toBe(4);

    expect(
      await OutboxEvent.countDocuments({
        eventType: "ORDER_READY"
      })
    ).toBe(1);

    const updatedOffer = await DispatchOffer.findById(offer._id);
    expect(updatedOffer?.status).toBe("EXPIRED");
  });

  it("preserves an offline rider's status after releasing capacity", async () => {
    const rider = await createRider({
      capacity: 2,
      activeLoad: 0,
      reservedLoad: 1,
      status: "OFFLINE"
    });

    const order = await createReadyOrder(7);

    await createExpiredOffer({
      riderId: rider._id,
      orders: [{
        _id: order._id,
        dispatchVersion: order.dispatchVersion
      }]
    });

    const result = await expireDispatchOffers();

    expect(result.expired).toBe(1);
    expect(result.requeuedOrders).toBe(1);

    const updatedRider = await Rider.findById(rider._id);
    expect(updatedRider?.reservedLoad).toBe(0);
    expect(updatedRider?.status).toBe("OFFLINE");
  });

  it("rejects an invalid expiry batch size", async () => {
    await expect(
      expireDispatchOffers(0)
    ).rejects.toMatchObject({
      code: "INVALID_EXPIRY_BATCH_SIZE"
    });
  });
});
