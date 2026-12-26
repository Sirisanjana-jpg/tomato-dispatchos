
import mongoose from "mongoose";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it
} from "vitest";
import {
  expireDispatchOffers
} from "../../src/modules/dispatch/dispatch-expiry.service.js";
import { Rider } from "../../src/modules/riders/rider.model.js";
import { Order } from "../../src/modules/orders/order.model.js";
import { cancelOrder } from "../../src/modules/orders/cancellation.service.js";

import { DispatchOffer } from "../../src/modules/dispatch/dispatch-offer.model.js";
import { DeliveryBatch } from "../../src/modules/dispatch/delivery-batch.model.js";
import {
  acceptOffer
} from "../../src/modules/dispatch/dispatch.service.js";

import {
  pickupBatch,
  deliverBatchOrder
} from "../../src/modules/dispatch/delivery-lifecycle.service.js";
import { PaymentEvent } from "../../src/modules/payments/payment-event.model.js";
import { Refund } from "../../src/modules/payments/refund.model.js";
import { OutboxEvent } from "../../src/infrastructure/events/outbox-event.model.js";

const TEST_DATABASE_URI =
  "mongodb://localhost:27017/tomato_dispatchos_cancellation_test?replicaSet=rs0";

const integrationEnabled =
  process.env.RUN_DB_INTEGRATION_TESTS === "true";

const integrationDescribe = integrationEnabled ? describe : describe.skip;

integrationDescribe("Order cancellation integration", () => {
  const customerId = new mongoose.Types.ObjectId();
  const restaurantId = new mongoose.Types.ObjectId();

  async function createRider(input: {
    capacity?: number;
    activeLoad?: number;
    reservedLoad?: number;
    status?: "AVAILABLE" | "BUSY" | "OFFLINE" | "SUSPENDED";
  } = {}) {
    const userId = new mongoose.Types.ObjectId();

    return Rider.create({
      userId,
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

  async function createReadyOrder(input: {
    dispatchState?: "NOT_STARTED" | "QUEUED" | "OFFERING";
    status?: "PLACED" | "ACCEPTED" | "READY" | "PICKED_UP";
    paymentStatus?: "PENDING" | "SUCCEEDED";
  } = {}) {
    const order = await Order.create({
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
      status: input.status ?? "READY",
      paymentStatus: input.paymentStatus ?? "SUCCEEDED",
      deliveryLocation: {
        lat: 17.386,
        lng: 78.487
      },
      idempotencyKey: `cancel-test-${new mongoose.Types.ObjectId()}`,
      idempotencyRequestHash: "cancellation-test-hash",
      dispatchState: input.dispatchState ?? "NOT_STARTED",
      dispatchVersion: 1,
      dispatchOfferId: null,
      riderId: null,
      batchId: null
    });

    if (order.paymentStatus === "SUCCEEDED") {
      await PaymentEvent.create({
        providerEventId: `payment-${order._id}`,
        orderId: order._id,
        eventType: "payment.succeeded",
        amountPaise: order.totalPaise,
        processedAt: new Date()
      });
    }

    return order;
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
      expiresAt: input.expiresAt ?? new Date(Date.now() + 60_000)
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

  async function cancelAsCustomer(orderId: mongoose.Types.ObjectId) {
    return cancelOrder({
      orderId: orderId.toString(),
      userId: customerId.toString(),
      role: "CUSTOMER",
      reason: "Customer requested cancellation"
    });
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
      DeliveryBatch.init(),
      PaymentEvent.init(),
      Refund.init(),
      OutboxEvent.init()
    ]);
  });

  beforeEach(async () => {
    await Promise.all([
      OutboxEvent.deleteMany({}),
      Refund.deleteMany({}),
      PaymentEvent.deleteMany({}),
      DeliveryBatch.deleteMany({}),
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

  it("cancels a queued order and clears dispatch references", async () => {
    const order = await createReadyOrder({
      dispatchState: "QUEUED"
    });

    const result = await cancelAsCustomer(order._id);

    expect(result.status).toBe("CANCELLED");
    expect(result.dispatchState).toBe("NOT_STARTED");
    expect(result.dispatchOfferId).toBeNull();
    expect(result.batchId).toBeNull();
    expect(result.riderId).toBeNull();

    const refund = await Refund.findOne({ orderId: order._id });

    expect(refund?.amountPaise).toBe(12500);
    expect(refund?.policyPercentage).toBe(50);
    expect(refund?.status).toBe("PENDING");

    expect(
      await OutboxEvent.countDocuments({
        eventType: "ORDER_CANCELLED"
      })
    ).toBe(1);

    expect(
      await OutboxEvent.countDocuments({
        eventType: "REFUND_REQUESTED"
      })
    ).toBe(1);
  });

  it("cancels an offer, releases the full reservation and requeues other eligible orders", async () => {
    const rider = await createRider({
      capacity: 4,
      activeLoad: 1,
      reservedLoad: 2
    });

    const orders = await Promise.all([
      createReadyOrder(),
      createReadyOrder()
    ]);

    const offer = await createOffer({
      riderId: rider._id,
      orders: orders.map((order) => ({
        _id: order._id,
        dispatchVersion: order.dispatchVersion
      }))
    });

    const cancelledOrder = orders[0]!;
    const remainingOrder = orders[1]!;

    await Order.updateOne(
      { _id: cancelledOrder._id },
      { $set: { dispatchState: "OFFERING" } }
    );

    const result = await cancelAsCustomer(cancelledOrder._id);

    expect(result.status).toBe("CANCELLED");
    expect(result.dispatchState).toBe("NOT_STARTED");
    expect(result.dispatchOfferId).toBeNull();

    const updatedOffer = await DispatchOffer.findById(offer._id);
    expect(updatedOffer?.status).toBe("CANCELLED");

    const updatedRider = await Rider.findById(rider._id);

    expect(updatedRider?.activeLoad).toBe(1);
    expect(updatedRider?.reservedLoad).toBe(0);
    expect(updatedRider?.status).toBe("AVAILABLE");

    const requeuedOrder = await Order.findById(remainingOrder._id);

    expect(requeuedOrder?.status).toBe("READY");
    expect(requeuedOrder?.dispatchState).toBe("QUEUED");
    expect(requeuedOrder?.dispatchOfferId).toBeNull();
    expect(requeuedOrder?.dispatchVersion).toBe(
      remainingOrder.dispatchVersion + 1
    );

    expect(
      await OutboxEvent.countDocuments({
        eventType: "ORDER_READY"
      })
    ).toBe(1);
  });

  it("removes only the cancelled order from an assigned multi-order batch", async () => {
    const rider = await createRider({
      capacity: 4,
      reservedLoad: 2
    });

    const orders = await Promise.all([
      createReadyOrder(),
      createReadyOrder()
    ]);

    const offer = await createOffer({
      riderId: rider._id,
      orders: orders.map((order) => ({
        _id: order._id,
        dispatchVersion: order.dispatchVersion
      }))
    });

    const accepted = await acceptOffer(
      rider.userId.toString(),
      offer._id.toString()
    );

    const cancelledOrder = orders[0]!;
    const remainingOrder = orders[1]!;

    const result = await cancelAsCustomer(cancelledOrder._id);

    expect(result.status).toBe("CANCELLED");
    expect(result.dispatchState).toBe("NOT_STARTED");
    expect(result.riderId).toBeNull();
    expect(result.batchId).toBeNull();

    const batch = await DeliveryBatch.findById(accepted.batchId);

    expect(batch).not.toBeNull();
    expect(batch?.orders).toHaveLength(2);

    const removedMember = batch?.orders.find(
      (member) => member.orderId.toString() === cancelledOrder._id.toString()
    );

    const activeMember = batch?.orders.find(
      (member) => member.orderId.toString() === remainingOrder._id.toString()
    );

    expect(removedMember?.status).toBe("REMOVED");
    expect(removedMember?.removedAt).toBeInstanceOf(Date);
    expect(activeMember?.status).toBe("ASSIGNED");
    expect(batch?.status).toBe("ASSIGNED");
    expect(batch?.routeVersion).toBe(1);

    const updatedRider = await Rider.findById(rider._id);

    expect(updatedRider?.activeLoad).toBe(1);
    expect(updatedRider?.reservedLoad).toBe(0);

    const updatedRemainingOrder = await Order.findById(remainingOrder._id);

    expect(updatedRemainingOrder?.status).toBe("READY");
    expect(updatedRemainingOrder?.dispatchState).toBe("ASSIGNED");
    expect(updatedRemainingOrder?.riderId?.toString()).toBe(
      rider._id.toString()
    );
    expect(updatedRemainingOrder?.batchId?.toString()).toBe(
      accepted.batchId
    );
    // The remaining active order must still be eligible for pickup.
const pickupResult = await pickupBatch(
  rider.userId.toString(),
  accepted.batchId
);

expect(pickupResult.pickedUp).toBe(true);
expect(pickupResult.orderIds).toHaveLength(1);
expect(pickupResult.orderIds[0]).toBe(
  remainingOrder._id.toString()
);

const pickedUpBatch = await DeliveryBatch.findById(
  accepted.batchId
);

expect(pickedUpBatch?.status).toBe("IN_PROGRESS");

const pickedUpCancelledMember = pickedUpBatch?.orders.find(
  (member) =>
    member.orderId.toString() === cancelledOrder._id.toString()
);

const pickedUpRemainingMember = pickedUpBatch?.orders.find(
  (member) =>
    member.orderId.toString() === remainingOrder._id.toString()
);

expect(pickedUpCancelledMember?.status).toBe("REMOVED");
expect(pickedUpRemainingMember?.status).toBe("PICKED_UP");

// Deliver the remaining order.
const deliveryResult = await deliverBatchOrder(
  rider.userId.toString(),
  accepted.batchId,
  remainingOrder._id.toString()
);

expect(deliveryResult.delivered).toBe(true);
expect(deliveryResult.batchCompleted).toBe(true);

const deliveredOrder = await Order.findById(remainingOrder._id);

expect(deliveredOrder?.status).toBe("DELIVERED");

const completedBatch = await DeliveryBatch.findById(
  accepted.batchId
);

expect(completedBatch?.status).toBe("COMPLETED");
expect(completedBatch?.completedAt).toBeInstanceOf(Date);

const finalRemovedMember = completedBatch?.orders.find(
  (member) =>
    member.orderId.toString() === cancelledOrder._id.toString()
);

const finalDeliveredMember = completedBatch?.orders.find(
  (member) =>
    member.orderId.toString() === remainingOrder._id.toString()
);

expect(finalRemovedMember?.status).toBe("REMOVED");
expect(finalDeliveredMember?.status).toBe("DELIVERED");

const finalRider = await Rider.findById(rider._id);

expect(finalRider?.activeLoad).toBe(0);
expect(finalRider?.reservedLoad).toBe(0);
expect(finalRider?.status).toBe("AVAILABLE");
  });
it("keeps batch pickup and cancellation consistent when they race", async () => {
  const rider = await createRider({
    capacity: 4,
    reservedLoad: 2
  });

  const orders = await Promise.all([
    createReadyOrder(),
    createReadyOrder()
  ]);

  const offer = await createOffer({
    riderId: rider._id,
    orders: orders.map((order) => ({
      _id: order._id,
      dispatchVersion: order.dispatchVersion
    }))
  });

  const accepted = await acceptOffer(
    rider.userId.toString(),
    offer._id.toString()
  );

  const cancelledOrder = orders[0]!;
  const remainingOrder = orders[1]!;

  const results = await Promise.allSettled([
    pickupBatch(
      rider.userId.toString(),
      accepted.batchId
    ),
    cancelAsCustomer(cancelledOrder._id)
  ]);

  const [pickup, cancellation] = results;

  const updatedCancelledOrder = await Order.findById(
    cancelledOrder._id
  );

  const updatedRemainingOrder = await Order.findById(
    remainingOrder._id
  );

  const updatedBatch = await DeliveryBatch.findById(
    accepted.batchId
  );

  const updatedRider = await Rider.findById(rider._id);

  expect(updatedBatch).not.toBeNull();
  expect(updatedRider).not.toBeNull();

  if (cancellation?.status === "fulfilled") {
    // Cancellation committed first. Pickup must still succeed
    // for the remaining active batch member.
    expect(pickup?.status).toBe("fulfilled");

    expect(updatedCancelledOrder?.status).toBe("CANCELLED");
    expect(updatedCancelledOrder?.riderId).toBeNull();
    expect(updatedCancelledOrder?.batchId).toBeNull();

    expect(updatedRemainingOrder?.status).toBe("PICKED_UP");

    const removedMember = updatedBatch?.orders.find(
      (member) =>
        member.orderId.toString() === cancelledOrder._id.toString()
    );

    const pickedUpMember = updatedBatch?.orders.find(
      (member) =>
        member.orderId.toString() === remainingOrder._id.toString()
    );

    expect(removedMember?.status).toBe("REMOVED");
    expect(pickedUpMember?.status).toBe("PICKED_UP");
    expect(updatedBatch?.status).toBe("IN_PROGRESS");

    expect(updatedRider?.activeLoad).toBe(1);
  } else {
    // Pickup committed first. Cancellation must be rejected.
    expect(pickup?.status).toBe("fulfilled");
    expect(cancellation?.status).toBe("rejected");

    expect(updatedCancelledOrder?.status).toBe("PICKED_UP");
    expect(updatedRemainingOrder?.status).toBe("PICKED_UP");

    expect(
      updatedBatch?.orders.every(
        (member) => member.status === "PICKED_UP"
      )
    ).toBe(true);

    expect(updatedBatch?.status).toBe("IN_PROGRESS");
    expect(updatedRider?.activeLoad).toBe(2);
  }

  expect(updatedRider?.reservedLoad).toBe(0);
});
  it("does not duplicate refunds or capacity changes for repeated cancellation", async () => {
    const rider = await createRider({
      capacity: 2,
      reservedLoad: 1
    });

    const order = await createReadyOrder();

    const offer = await createOffer({
      riderId: rider._id,
      orders: [{
        _id: order._id,
        dispatchVersion: order.dispatchVersion
      }]
    });

    await cancelAsCustomer(order._id);

    const firstRider = await Rider.findById(rider._id);

    await cancelAsCustomer(order._id);

    const secondRider = await Rider.findById(rider._id);

    expect(firstRider?.reservedLoad).toBe(0);
    expect(secondRider?.reservedLoad).toBe(0);

    expect(
      await Refund.countDocuments({ orderId: order._id })
    ).toBe(1);

    expect(
      await OutboxEvent.countDocuments({
        eventType: "ORDER_CANCELLED"
      })
    ).toBe(1);

    expect(
      await OutboxEvent.countDocuments({
        eventType: "REFUND_REQUESTED"
      })
    ).toBe(1);

    expect(
      (await DispatchOffer.findById(offer._id))?.status
    ).toBe("CANCELLED");
  });

  it("does not create a refund for an unpaid pending-payment order", async () => {
    const order = await Order.create({
      customerId,
      restaurantId,
      items: [
        {
          menuItemId: new mongoose.Types.ObjectId(),
          name: "Unpaid Meal",
          quantity: 1,
          unitPricePaise: 25000,
          subtotalPaise: 25000
        }
      ],
      totalPaise: 25000,
      status: "PENDING_PAYMENT",
      paymentStatus: "PENDING",
      deliveryLocation: {
        lat: 17.386,
        lng: 78.487
      },
      idempotencyKey: `unpaid-${new mongoose.Types.ObjectId()}`,
      idempotencyRequestHash: "unpaid-cancellation-test",
      dispatchState: "NOT_STARTED",
      dispatchVersion: 0
    });

    const result = await cancelAsCustomer(order._id);

    expect(result.status).toBe("CANCELLED");
    expect(result.refundId).toBeNull();

    expect(await Refund.countDocuments({ orderId: order._id })).toBe(0);

    expect(
      await OutboxEvent.countDocuments({
        eventType: "REFUND_REQUESTED"
      })
    ).toBe(0);
  });

  it("rejects cancellation after pickup", async () => {
    const order = await createReadyOrder({
      status: "PICKED_UP"
    });

    await expect(
      cancelAsCustomer(order._id)
    ).rejects.toMatchObject({
      code: "CANCELLATION_NOT_ALLOWED"
    });

    const unchangedOrder = await Order.findById(order._id);

    expect(unchangedOrder?.status).toBe("PICKED_UP");
    expect(await Refund.countDocuments({ orderId: order._id })).toBe(0);
  });

  it("requests a full refund when the restaurant cancels a paid order", async () => {
    const order = await createReadyOrder({
      status: "ACCEPTED"
    });

    const result = await cancelOrder({
      orderId: order._id.toString(),
      userId: restaurantId.toString(),
      role: "RESTAURANT",
      reason: "Restaurant cannot fulfil order"
    });

    expect(result.status).toBe("CANCELLED");

    const refund = await Refund.findOne({ orderId: order._id });

    expect(refund?.amountPaise).toBe(25000);
    expect(refund?.policyPercentage).toBe(100);
    expect(refund?.status).toBe("PENDING");
    expect(refund?.requestedByRole).toBe("RESTAURANT");
  });
  it("requests a 100% refund when a customer cancels a PLACED paid order", async () => {
    const order = await createReadyOrder({
      status: "PLACED"
    });

    const result = await cancelAsCustomer(order._id);

    expect(result.status).toBe("CANCELLED");

    const refund = await Refund.findOne({
      orderId: order._id
    });

    expect(refund).not.toBeNull();
    expect(refund?.amountPaise).toBe(25000);
    expect(refund?.policyPercentage).toBe(100);
    expect(refund?.status).toBe("PENDING");
    expect(refund?.requestedByRole).toBe("CUSTOMER");

    expect(
      await OutboxEvent.countDocuments({
        eventType: "REFUND_REQUESTED"
      })
    ).toBe(1);
  });

  it("requests an 80% refund when a customer cancels an ACCEPTED paid order", async () => {
    const order = await createReadyOrder({
      status: "ACCEPTED"
    });

    const result = await cancelAsCustomer(order._id);

    expect(result.status).toBe("CANCELLED");

    const refund = await Refund.findOne({
      orderId: order._id
    });

    expect(refund).not.toBeNull();
    expect(refund?.amountPaise).toBe(20000);
    expect(refund?.policyPercentage).toBe(80);
    expect(refund?.status).toBe("PENDING");
    expect(refund?.requestedByRole).toBe("CUSTOMER");

    expect(
      await OutboxEvent.countDocuments({
        eventType: "REFUND_REQUESTED"
      })
    ).toBe(1);
  });
  it("preserves offline rider status when releasing an offer reservation", async () => {
    const rider = await createRider({
      capacity: 3,
      activeLoad: 1,
      reservedLoad: 1,
      status: "OFFLINE"
    });

    const order = await createReadyOrder();

    const offer = await createOffer({
      riderId: rider._id,
      orders: [{
        _id: order._id,
        dispatchVersion: order.dispatchVersion
      }]
    });

    await cancelAsCustomer(order._id);

    const updatedRider = await Rider.findById(rider._id);

    expect(updatedRider?.reservedLoad).toBe(0);
    expect(updatedRider?.activeLoad).toBe(1);
    expect(updatedRider?.status).toBe("OFFLINE");

    expect(
      (await DispatchOffer.findById(offer._id))?.status
    ).toBe("CANCELLED");
  });
  it("keeps cancellation and offer expiry consistent when they race", async () => {
  const rider = await createRider({
    capacity: 2,
    reservedLoad: 1
  });

  const order = await createReadyOrder();

  const offer = await createOffer({
    riderId: rider._id,
    orders: [{
      _id: order._id,
      dispatchVersion: order.dispatchVersion
    }],
    expiresAt: new Date(Date.now() - 1_000)
  });

  const results = await Promise.allSettled([
    expireDispatchOffers(),
    cancelAsCustomer(order._id)
  ]);

  const [expiry, cancellation] = results;

  // Both operations should complete, regardless of which wins first.
  expect(expiry?.status).toBe("fulfilled");
  expect(cancellation?.status).toBe("fulfilled");

  const updatedOrder = await Order.findById(order._id);

  expect(updatedOrder?.status).toBe("CANCELLED");
  expect(updatedOrder?.dispatchState).toBe("NOT_STARTED");
  expect(updatedOrder?.dispatchOfferId).toBeNull();
  expect(updatedOrder?.riderId).toBeNull();
  expect(updatedOrder?.batchId).toBeNull();

  const updatedOffer = await DispatchOffer.findById(offer._id);

  expect(["EXPIRED", "CANCELLED"]).toContain(
    updatedOffer?.status
  );

  const updatedRider = await Rider.findById(rider._id);

  // The reservation must be released exactly once.
  expect(updatedRider?.reservedLoad).toBe(0);
  expect(updatedRider?.activeLoad).toBe(0);

  const refund = await Refund.findOne({ orderId: order._id });

  expect(refund?.amountPaise).toBe(12500);
  expect(refund?.status).toBe("PENDING");

  expect(
    await Refund.countDocuments({ orderId: order._id })
  ).toBe(1);

  expect(
    await OutboxEvent.countDocuments({
      eventType: "ORDER_CANCELLED"
    })
  ).toBe(1);

  expect(
    await OutboxEvent.countDocuments({
      eventType: "REFUND_REQUESTED"
    })
  ).toBe(1);

  // Expiry may requeue the order before cancellation wins.
  // That event is valid, but it must not be duplicated.
  expect(
    await OutboxEvent.countDocuments({
      eventType: "ORDER_READY"
    })
  ).toBeLessThanOrEqual(1);
});
    it("keeps cancellation and offer acceptance consistent when they race", async () => {
    const rider = await createRider({
      capacity: 2,
      reservedLoad: 1
    });

    const order = await createReadyOrder();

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
      cancelAsCustomer(order._id)
    ]);

    const [acceptance, cancellation] = results;

    // Cancellation must succeed regardless of which transaction wins first.
    expect(cancellation?.status).toBe("fulfilled");

    const updatedOrder = await Order.findById(order._id);
    expect(updatedOrder?.status).toBe("CANCELLED");
    expect(updatedOrder?.dispatchState).toBe("NOT_STARTED");
    expect(updatedOrder?.dispatchOfferId).toBeNull();
    expect(updatedOrder?.riderId).toBeNull();
    expect(updatedOrder?.batchId).toBeNull();

    const updatedOffer = await DispatchOffer.findById(offer._id);
    expect(["ACCEPTED", "CANCELLED"]).toContain(
      updatedOffer?.status
    );

    const updatedRider = await Rider.findById(rider._id);
    expect(updatedRider?.activeLoad).toBe(0);
    expect(updatedRider?.reservedLoad).toBe(0);

    const batches = await DeliveryBatch.find({
      "orders.orderId": order._id
    });

    if (updatedOffer?.status === "ACCEPTED") {
      // Acceptance committed first; cancellation then removed the order.
      expect(acceptance?.status).toBe("fulfilled");
      expect(batches).toHaveLength(1);
      expect(batches[0]?.status).toBe("CANCELLED");
      expect(batches[0]?.routeVersion).toBe(1);

      const member = batches[0]?.orders.find(
        (entry) =>
          entry.orderId.toString() === order._id.toString()
      );

      expect(member?.status).toBe("REMOVED");
    } else {
      // Cancellation committed first; acceptance could not claim the offer.
      expect(acceptance?.status).toBe("rejected");
      expect(batches).toHaveLength(0);
    }

    const refund = await Refund.findOne({ orderId: order._id });

    expect(refund?.amountPaise).toBe(12500);
    expect(refund?.status).toBe("PENDING");

    expect(
      await OutboxEvent.countDocuments({
        eventType: "ORDER_CANCELLED"
      })
    ).toBe(1);

    expect(
      await OutboxEvent.countDocuments({
        eventType: "REFUND_REQUESTED"
      })
    ).toBe(1);
  });
});
