import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectRedis, disconnectRedis, redis } from "../../src/config/redis.js";
import { RestaurantProfile } from "../../src/modules/restaurants/restaurant-profile.model.js";
import { Rider } from "../../src/modules/riders/rider.model.js";
import { Order } from "../../src/modules/orders/order.model.js";
import { DispatchOffer } from "../../src/modules/dispatch/dispatch-offer.model.js";
import { OutboxEvent } from "../../src/infrastructure/events/outbox-event.model.js";
import { processNextReadyEvent } from "../../src/modules/dispatch/dispatch-outbox.worker.js";
import { createDispatchOffer } from "../../src/modules/dispatch/dispatch.service.js";

const TEST_DATABASE_URI = "mongodb://localhost:27017/tomato_dispatchos_dispatch_outbox_test?replicaSet=rs0";
const GEO_KEY = "dispatch:riders:geo";
const enabled = process.env.RUN_DB_INTEGRATION_TESTS === "true";
const integrationDescribe = enabled ? describe : describe.skip;

integrationDescribe("Dispatch READY outbox worker integration", () => {
  const restaurantId = new mongoose.Types.ObjectId();
  const customerId = new mongoose.Types.ObjectId();

  async function createQueuedOrder() {
    const order = await Order.create({
      customerId,
      restaurantId,
      items: [{ menuItemId: new mongoose.Types.ObjectId(), name: "Test Meal", quantity: 1, unitPricePaise: 25_000, subtotalPaise: 25_000 }],
      totalPaise: 25_000,
      status: "READY",
      paymentStatus: "SUCCEEDED",
      deliveryLocation: { lat: 17.386, lng: 78.487 },
      idempotencyKey: `dispatch-outbox-${new mongoose.Types.ObjectId()}`,
      idempotencyRequestHash: "dispatch-outbox-worker-test",
      dispatchState: "QUEUED",
      dispatchVersion: 1
    });
    const event = await OutboxEvent.create({
      eventId: `order-ready:${order._id}:1`,
      aggregateType: "ORDER",
      aggregateId: order._id,
      eventType: "ORDER_READY",
      payload: { orderId: order._id.toString(), dispatchVersion: 1 },
      status: "PENDING",
      attemptCount: 0,
      availableAt: new Date()
    });
    return { order, event };
  }

  beforeAll(async () => {
    const dbName = new URL(TEST_DATABASE_URI).pathname.slice(1);
    if (!dbName.endsWith("_test")) throw new Error("Refusing non-test database.");
    await mongoose.connect(TEST_DATABASE_URI);
    if (mongoose.connection.db?.databaseName !== dbName) throw new Error("Unexpected test database.");
    await connectRedis();
    await Promise.all([Order.init(), OutboxEvent.init(), Rider.init(), DispatchOffer.init(), RestaurantProfile.init()]);
  });

  beforeEach(async () => {
    await Promise.all([Order.deleteMany({}), OutboxEvent.deleteMany({}), Rider.deleteMany({}), DispatchOffer.deleteMany({}), RestaurantProfile.deleteMany({}), redis.del(GEO_KEY)]);
    await RestaurantProfile.create({
      userId: restaurantId,
      name: "Dispatch Worker Test Restaurant",
      address: "Test address, Hyderabad, Telangana, India",
      location: { lat: 17.385, lng: 78.4867 },
      isActive: true,
      isAcceptingOrders: true
    });
  });

  afterAll(async () => {
    if (redis.isOpen) await disconnectRedis();
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  });

  it("consumes READY event and creates a real dispatch offer", async () => {
    const rider = await Rider.create({
      userId: new mongoose.Types.ObjectId(), status: "AVAILABLE", capacity: 2,
      activeLoad: 0, reservedLoad: 0, location: { lat: 17.385, lng: 78.4867 },
      locationUpdatedAt: new Date(), lastSeenAt: new Date(), locationSequence: 1
    });
    await redis.geoAdd(GEO_KEY, { longitude: 78.4867, latitude: 17.385, member: rider._id.toString() });
    const { order, event } = await createQueuedOrder();

    expect(await processNextReadyEvent()).toBe("PROCESSED");
    const [updatedOrder, updatedEvent, updatedRider] = await Promise.all([
      Order.findById(order._id), OutboxEvent.findById(event._id), Rider.findById(rider._id)
    ]);
    expect(updatedOrder?.dispatchState).toBe("OFFERING");
    expect(updatedEvent?.status).toBe("PROCESSED");
    expect(updatedRider?.reservedLoad).toBe(1);
    expect(await DispatchOffer.countDocuments({ orderId: order._id, status: "OFFERED" })).toBe(1);
  });

  it("delays retry while no eligible rider exists instead of losing the READY event", async () => {
    const { order, event } = await createQueuedOrder();
    expect(await processNextReadyEvent()).toBe("RETRY");
    const [updatedOrder, updatedEvent] = await Promise.all([Order.findById(order._id), OutboxEvent.findById(event._id)]);
    expect(updatedOrder?.dispatchState).toBe("QUEUED");
    expect(updatedEvent?.status).toBe("PENDING");
    expect(updatedEvent?.attemptCount).toBe(1);
    expect(updatedEvent?.availableAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("reclaims a READY event whose previous worker lease expired", async () => {
    const rider = await Rider.create({
      userId: new mongoose.Types.ObjectId(), status: "AVAILABLE", capacity: 2,
      activeLoad: 0, reservedLoad: 0, location: { lat: 17.385, lng: 78.4867 },
      locationUpdatedAt: new Date(), lastSeenAt: new Date(), locationSequence: 1
    });
    await redis.geoAdd(GEO_KEY, { longitude: 78.4867, latitude: 17.385, member: rider._id.toString() });
    const { order, event } = await createQueuedOrder();
    await OutboxEvent.updateOne({ _id: event._id }, {
      $set: { status: "PROCESSING", lockToken: "crashed-worker", lockUntil: new Date(Date.now() - 1_000) },
      $inc: { attemptCount: 1 }
    });

    expect(await processNextReadyEvent()).toBe("PROCESSED");
    const updatedEvent = await OutboxEvent.findById(event._id);
    const updatedOrder = await Order.findById(order._id);
    expect(updatedEvent?.status).toBe("PROCESSED");
    expect(updatedEvent?.lockToken).toBeNull();
    expect(updatedOrder?.dispatchState).toBe("OFFERING");
  });

  it("limits a rider batch to two compatible orders even when rider capacity is higher", async () => {
    const rider = await Rider.create({
      userId: new mongoose.Types.ObjectId(), status: "AVAILABLE", capacity: 4,
      activeLoad: 0, reservedLoad: 0, location: { lat: 17.385, lng: 78.4867 },
      locationUpdatedAt: new Date(), lastSeenAt: new Date(), locationSequence: 1
    });
    await redis.geoAdd(GEO_KEY, { longitude: 78.4867, latitude: 17.385, member: rider._id.toString() });
    const orders = await Promise.all([createQueuedOrder(), createQueuedOrder(), createQueuedOrder()]);
    const result = await createDispatchOffer(orders[0]!.order._id.toString(), 1);
    expect(result.created).toBe(true);
    if (!("offerId" in result)) return;
    const offer = await DispatchOffer.findById(result.offerId);
    expect(offer?.orderIds).toHaveLength(2);
    expect(offer?.surgeMultiplier).toBeGreaterThan(1);
    expect(offer?.surgeMultiplier).toBeLessThanOrEqual(2);
    const stillQueued = await Order.countDocuments({ dispatchState: "QUEUED" });
    expect(stillQueued).toBe(1);
  });

  it("allows only one of two concurrent workers to consume the same event", async () => {
    const rider = await Rider.create({
      userId: new mongoose.Types.ObjectId(), status: "AVAILABLE", capacity: 2,
      activeLoad: 0, reservedLoad: 0, location: { lat: 17.385, lng: 78.4867 },
      locationUpdatedAt: new Date(), lastSeenAt: new Date(), locationSequence: 1
    });
    await redis.geoAdd(GEO_KEY, { longitude: 78.4867, latitude: 17.385, member: rider._id.toString() });
    const { order } = await createQueuedOrder();

    const results = await Promise.all([processNextReadyEvent(), processNextReadyEvent()]);
    expect(results.filter((result) => result === "PROCESSED")).toHaveLength(1);
    expect(await DispatchOffer.countDocuments({ orderId: order._id, status: "OFFERED" })).toBe(1);
    const updatedRider = await Rider.findById(rider._id);
    expect(updatedRider?.reservedLoad).toBe(1);
  });
});
