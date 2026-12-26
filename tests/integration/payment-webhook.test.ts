import mongoose from "mongoose";
import { createHmac } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const TEST_DATABASE_URI = "mongodb://localhost:27017/tomato_dispatchos_payment_webhook_test?replicaSet=rs0";
const enabled = process.env.RUN_DB_INTEGRATION_TESTS === "true";
const integrationDescribe = enabled ? describe : describe.skip;

integrationDescribe("Payment webhook evaluator contract", () => {
  let app: typeof import("../../src/app.js").default;
  let redisModule: typeof import("../../src/config/redis.js");
  let Order: typeof import("../../src/modules/orders/order.model.js").Order;
  let PaymentEvent: typeof import("../../src/modules/payments/payment-event.model.js").PaymentEvent;
  let updateOrderStatus: typeof import("../../src/modules/orders/order.service.js").updateOrderStatus;
  let secret = "";

  beforeAll(async () => {
    process.env.MONGODB_URI = TEST_DATABASE_URI;
    const dbName = new URL(TEST_DATABASE_URI).pathname.slice(1);
    if (!dbName.endsWith("_test")) throw new Error("Refusing non-test database.");
    await mongoose.connect(TEST_DATABASE_URI);
    if (mongoose.connection.db?.databaseName !== dbName) throw new Error("Unexpected test database.");
    redisModule = await import("../../src/config/redis.js");
    await redisModule.connectRedis();
    ({ default: app } = await import("../../src/app.js"));
    ({ Order } = await import("../../src/modules/orders/order.model.js"));
    ({ PaymentEvent } = await import("../../src/modules/payments/payment-event.model.js"));
    ({ updateOrderStatus } = await import("../../src/modules/orders/order.service.js"));
    const { env } = await import("../../src/config/env.js");
    secret = env.PAYMENT_WEBHOOK_SECRET;
    await Promise.all([Order.init(), PaymentEvent.init()]);
  });

  afterAll(async () => {
    await Promise.all([Order.deleteMany({}), PaymentEvent.deleteMany({})]);
    if (redisModule?.redis.isOpen) await redisModule.disconnectRedis();
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  });

  async function createPendingOrder() {
    return Order.create({
      customerId: new mongoose.Types.ObjectId(),
      restaurantId: new mongoose.Types.ObjectId(),
      items: [{ menuItemId: new mongoose.Types.ObjectId(), name: "Webhook test meal", quantity: 1, unitPricePaise: 25_000, subtotalPaise: 25_000 }],
      totalPaise: 25_000,
      status: "PENDING_PAYMENT",
      paymentStatus: "PENDING",
      deliveryLocation: { lat: 17.385, lng: 78.4867 },
      idempotencyKey: `payment-test-${new mongoose.Types.ObjectId()}`,
      idempotencyRequestHash: "payment-webhook-test",
      dispatchState: "NOT_STARTED",
      dispatchVersion: 0
    });
  }

  function signedHeader(rawBody: string) {
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest("hex");
    return `t=${timestamp},v1=${signature}`;
  }

  it("accepts exact timestamped raw-body HMAC and handles duplicate provider events", async () => {
    const order = await createPendingOrder();
    const event = { id: `evt-${new mongoose.Types.ObjectId()}`, type: "payment.succeeded", data: { order_id: order._id.toString(), amount: 25_000 } };
    const rawBody = JSON.stringify(event);
    const first = await request(app).post("/api/payments/webhook").set("Content-Type", "application/json").set("X-Signature", signedHeader(rawBody)).send(rawBody).expect(200);
    expect(first.body.data.processed).toBe(true);
    const second = await request(app).post("/api/payments/webhook").set("Content-Type", "application/json").set("X-Signature", signedHeader(rawBody)).send(rawBody).expect(200);
    expect(second.body.data.duplicate).toBe(true);
    const updated = await Order.findById(order._id);
    expect(updated?.status).toBe("PLACED");
    expect(updated?.paymentStatus).toBe("SUCCEEDED");
    expect(await PaymentEvent.countDocuments({ providerEventId: event.id })).toBe(1);
  });

  it("rejects bad signatures and mismatched payment amounts", async () => {
    const order = await createPendingOrder();
    const badSignatureEvent = { id: "evt-bad-signature", type: "payment.succeeded", data: { order_id: order._id.toString(), amount: 25_000 } };
    const badRaw = JSON.stringify(badSignatureEvent);
    await request(app).post("/api/payments/webhook").set("Content-Type", "application/json").set("X-Signature", `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}`).send(badRaw).expect(401);

    const mismatchEvent = { id: "evt-amount-mismatch", type: "payment.succeeded", data: { order_id: order._id.toString(), amount: 24_999 } };
    const mismatchRaw = JSON.stringify(mismatchEvent);
    await request(app).post("/api/payments/webhook").set("Content-Type", "application/json").set("X-Signature", signedHeader(mismatchRaw)).send(mismatchRaw).expect(409);
    const unchanged = await Order.findById(order._id);
    expect(unchanged?.status).toBe("PENDING_PAYMENT");
    expect(unchanged?.paymentStatus).toBe("PENDING");
  });

  it("prevents restaurant status progression before payment succeeds", async () => {
    const order = await createPendingOrder();
    await expect(updateOrderStatus(order.restaurantId.toString(), order._id.toString(), "ACCEPTED"))
      .rejects.toMatchObject({ code: "PAYMENT_NOT_COMPLETED" });
  });
});
