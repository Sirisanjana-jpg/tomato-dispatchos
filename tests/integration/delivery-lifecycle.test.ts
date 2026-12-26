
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
import { DeliveryBatch } from "../../src/modules/dispatch/delivery-batch.model.js";

import {
  pickupBatch,
  deliverBatchOrder
} from "../../src/modules/dispatch/delivery-lifecycle.service.js";

const TEST_DATABASE_URI =
  "mongodb://localhost:27017/tomato_dispatchos_delivery_lifecycle_test?replicaSet=rs0";

const integrationEnabled =
  process.env.RUN_DB_INTEGRATION_TESTS === "true";

const integrationDescribe = integrationEnabled ? describe : describe.skip;

integrationDescribe("Delivery lifecycle integration", () => {
  const restaurantId = new mongoose.Types.ObjectId();
  const customerId = new mongoose.Types.ObjectId();

  async function createRider(input: {
    capacity?: number;
    activeLoad?: number;
    reservedLoad?: number;
    status?: "AVAILABLE" | "BUSY" | "OFFLINE" | "SUSPENDED";
  } = {}) {
    const userId = new mongoose.Types.ObjectId();

    const rider = await Rider.create({
      userId,
      status: input.status ?? "BUSY",
      capacity: input.capacity ?? 4,
      activeLoad: input.activeLoad ?? 2,
      reservedLoad: input.reservedLoad ?? 0,
      location: {
        lat: 17.385,
        lng: 78.4867
      },
      locationUpdatedAt: new Date(),
      lastSeenAt: new Date(),
      locationSequence: 1
    });

    return rider;
  }

  async function createAssignedOrder(riderId: mongoose.Types.ObjectId, batchId: mongoose.Types.ObjectId) {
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
      idempotencyKey: `delivery-test-${new mongoose.Types.ObjectId()}`,
      idempotencyRequestHash: "delivery-lifecycle-test-hash",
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
      DeliveryBatch.init()
    ]);
  });

  beforeEach(async () => {
    await Promise.all([
      DeliveryBatch.deleteMany({}),
      Order.deleteMany({}),
      Rider.deleteMany({})
    ]);
  });

  afterAll(async () => {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  });

  it("picks up every active order in an assigned batch", async () => {
    const rider = await createRider();
    const { batch, orders } = await createAssignedBatch(rider._id, 2);

    const result = await pickupBatch(
      rider.userId.toString(),
      batch._id.toString()
    );

    expect(result.pickedUp).toBe(true);
    expect(result.orderIds).toHaveLength(2);

    const updatedBatch = await DeliveryBatch.findById(batch._id);

    expect(updatedBatch?.status).toBe("IN_PROGRESS");
    expect(updatedBatch?.orders.every(
      (member) => member.status === "PICKED_UP"
    )).toBe(true);

    for (const order of orders) {
      const updatedOrder = await Order.findById(order._id);
      expect(updatedOrder?.status).toBe("PICKED_UP");
    }

    const updatedRider = await Rider.findById(rider._id);
    expect(updatedRider?.activeLoad).toBe(2);
  });

  it("does not allow the same batch to be picked up twice", async () => {
    const rider = await createRider();
    const { batch } = await createAssignedBatch(rider._id, 1);

    await pickupBatch(
      rider.userId.toString(),
      batch._id.toString()
    );

    await expect(
      pickupBatch(
        rider.userId.toString(),
        batch._id.toString()
      )
    ).rejects.toMatchObject({
      code: "BATCH_NOT_PICKUP_ELIGIBLE"
    });

    const updatedRider = await Rider.findById(rider._id);
    expect(updatedRider?.activeLoad).toBe(2);
  });

  it("does not allow another rider to pick up the batch", async () => {
    const rider = await createRider();
    const otherRider = await createRider();
    const { batch } = await createAssignedBatch(rider._id, 1);

    await expect(
      pickupBatch(
        otherRider.userId.toString(),
        batch._id.toString()
      )
    ).rejects.toMatchObject({
      code: "BATCH_NOT_FOUND"
    });

    const unchangedBatch = await DeliveryBatch.findById(batch._id);
    expect(unchangedBatch?.status).toBe("ASSIGNED");
  });

  it("delivers one order without completing a partially delivered batch", async () => {
    const rider = await createRider();
    const { batch, orders } = await createAssignedBatch(rider._id, 2);

    await pickupBatch(
      rider.userId.toString(),
      batch._id.toString()
    );

    const firstOrder = orders[0]!;

    const result = await deliverBatchOrder(
      rider.userId.toString(),
      batch._id.toString(),
      firstOrder._id.toString()
    );

    expect(result.delivered).toBe(true);
    expect(result.batchCompleted).toBe(false);

    const updatedOrder = await Order.findById(firstOrder._id);
    expect(updatedOrder?.status).toBe("DELIVERED");

    const updatedBatch = await DeliveryBatch.findById(batch._id);
    expect(updatedBatch?.status).toBe("IN_PROGRESS");

    const deliveredMember = updatedBatch?.orders.find(
      (member) => member.orderId.toString() === firstOrder._id.toString()
    );

    expect(deliveredMember?.status).toBe("DELIVERED");

    const updatedRider = await Rider.findById(rider._id);
    expect(updatedRider?.activeLoad).toBe(1);
    expect(updatedRider?.status).toBe("AVAILABLE");
  });

  it("completes the batch after every active order is delivered", async () => {
    const rider = await createRider();
    const { batch, orders } = await createAssignedBatch(rider._id, 2);

    await pickupBatch(
      rider.userId.toString(),
      batch._id.toString()
    );

    for (const order of orders) {
      await deliverBatchOrder(
        rider.userId.toString(),
        batch._id.toString(),
        order._id.toString()
      );
    }

    const updatedBatch = await DeliveryBatch.findById(batch._id);
    expect(updatedBatch?.status).toBe("COMPLETED");
    expect(updatedBatch?.completedAt).toBeInstanceOf(Date);

    const updatedRider = await Rider.findById(rider._id);
    expect(updatedRider?.activeLoad).toBe(0);
    expect(updatedRider?.status).toBe("AVAILABLE");

    const updatedOrders = await Order.find({
      _id: { $in: orders.map((order) => order._id) }
    });

    expect(updatedOrders.every(
      (order) => order.status === "DELIVERED"
    )).toBe(true);
  });

  it("does not decrement rider capacity twice for duplicate delivery", async () => {
    const rider = await createRider();
    const { batch, orders } = await createAssignedBatch(rider._id, 2);

    await pickupBatch(
      rider.userId.toString(),
      batch._id.toString()
    );

    const order = orders[0]!;

    await deliverBatchOrder(
      rider.userId.toString(),
      batch._id.toString(),
      order._id.toString()
    );

    await expect(
      deliverBatchOrder(
        rider.userId.toString(),
        batch._id.toString(),
        order._id.toString()
      )
    ).rejects.toMatchObject({
      code: "ORDER_NOT_PICKED_UP"
    });

    const updatedRider = await Rider.findById(rider._id);
    expect(updatedRider?.activeLoad).toBe(1);
  });

  it("does not allow another rider to deliver the order", async () => {
    const rider = await createRider();
    const otherRider = await createRider();
    const { batch, orders } = await createAssignedBatch(rider._id, 1);

    await pickupBatch(
      rider.userId.toString(),
      batch._id.toString()
    );

    await expect(
      deliverBatchOrder(
        otherRider.userId.toString(),
        batch._id.toString(),
        orders[0]!._id.toString()
      )
    ).rejects.toMatchObject({
      code: "BATCH_NOT_FOUND"
    });

    const unchangedOrder = await Order.findById(orders[0]!._id);
    expect(unchangedOrder?.status).toBe("PICKED_UP");
  });

  it("allows only one winner when two delivery requests race", async () => {
    const rider = await createRider();
    const { batch, orders } = await createAssignedBatch(rider._id, 2);

    await pickupBatch(
      rider.userId.toString(),
      batch._id.toString()
    );

    const order = orders[0]!;

    const results = await Promise.allSettled([
      deliverBatchOrder(
        rider.userId.toString(),
        batch._id.toString(),
        order._id.toString()
      ),
      deliverBatchOrder(
        rider.userId.toString(),
        batch._id.toString(),
        order._id.toString()
      )
    ]);

    const successes = results.filter(
      (result) => result.status === "fulfilled"
    );

    expect(successes).toHaveLength(1);

    const updatedOrder = await Order.findById(order._id);
    expect(updatedOrder?.status).toBe("DELIVERED");

    const updatedRider = await Rider.findById(rider._id);
    expect(updatedRider?.activeLoad).toBe(1);

    const updatedBatch = await DeliveryBatch.findById(batch._id);
    const member = updatedBatch?.orders.find(
      (entry) => entry.orderId.toString() === order._id.toString()
    );

    expect(member?.status).toBe("DELIVERED");
  });

  it("preserves offline rider status when an order is delivered", async () => {
    const rider = await createRider({ status: "OFFLINE" });
    const { batch, orders } = await createAssignedBatch(rider._id, 1);

    await pickupBatch(
      rider.userId.toString(),
      batch._id.toString()
    );

    await deliverBatchOrder(
      rider.userId.toString(),
      batch._id.toString(),
      orders[0]!._id.toString()
    );

    const updatedRider = await Rider.findById(rider._id);

    expect(updatedRider?.activeLoad).toBe(1);
    expect(updatedRider?.status).toBe("OFFLINE");
  });
});
