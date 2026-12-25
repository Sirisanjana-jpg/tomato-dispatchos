
import mongoose from "mongoose";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it
} from "vitest";

import { OutboxEvent } from "../../src/infrastructure/events/outbox-event.model.js";
import { Refund } from "../../src/modules/payments/refund.model.js";
import { MockProviderRefund } from "../../src/modules/payments/mock-provider-refund.model.js";
import { createMockRefund } from "../../src/modules/payments/refund-provider.js";
import { processNextRefundEvent } from "../../src/modules/payments/refund.worker.js";

const TEST_DATABASE_URI =
  "mongodb://localhost:27017/tomato_dispatchos_worker_test?replicaSet=rs0";

const integrationEnabled =
  process.env.RUN_DB_INTEGRATION_TESTS === "true";

const integrationDescribe = integrationEnabled ? describe : describe.skip;

async function createRefundEvent(options?: {
  refundStatus?: "PENDING" | "PROCESSING";
  eventStatus?: "PENDING" | "PROCESSING";
  expiredLock?: boolean;
}) {
  const orderId = new mongoose.Types.ObjectId();
  const paymentEventId = new mongoose.Types.ObjectId();

  const refund = await Refund.create({
    orderId,
    paymentEventId,
    amountPaise: 25_000,
    policyPercentage: 50,
    status: options?.refundStatus ?? "PENDING",
    reason: "Worker integration test",
    requestedBy: new mongoose.Types.ObjectId(),
    requestedByRole: "CUSTOMER",
    idempotencyKey: `refund:${orderId.toString()}`
  });

  const event = await OutboxEvent.create({
    eventId: `refund-requested:${refund._id.toString()}`,
    aggregateType: "REFUND",
    aggregateId: refund._id,
    eventType: "REFUND_REQUESTED",
    payload: {
      refundId: refund._id.toString(),
      orderId: orderId.toString(),
      amountPaise: 25_000
    },
    status: options?.eventStatus ?? "PENDING",
    attemptCount: 0,
    availableAt: new Date(),
    lockUntil: options?.expiredLock
      ? new Date(Date.now() - 60_000)
      : null,
    lockToken: options?.expiredLock ? "old-worker-token" : null
  });

  return { refund, event, orderId };
}

integrationDescribe("Refund worker integration", () => {
  beforeAll(async () => {
    const databaseName = new URL(TEST_DATABASE_URI).pathname.slice(1);

    if (!databaseName.endsWith("_test")) {
      throw new Error(
        "Refusing to run worker tests outside a test database."
      );
    }

    await mongoose.connect(TEST_DATABASE_URI);

    if (mongoose.connection.db?.databaseName !== databaseName) {
      throw new Error("Connected to an unexpected MongoDB database.");
    }

    await Promise.all([
      Refund.init(),
      OutboxEvent.init(),
      MockProviderRefund.init()
    ]);
  });

  beforeEach(async () => {
    await Promise.all([
      Refund.deleteMany({}),
      OutboxEvent.deleteMany({}),
      MockProviderRefund.deleteMany({})
    ]);
  });

  afterAll(async () => {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  });

  it("processes a refund and atomically completes its outbox event", async () => {
    const { refund, event } = await createRefundEvent();

    const processed = await processNextRefundEvent();

    expect(processed).toBe(true);

    const updatedRefund = await Refund.findById(refund._id);
    const updatedEvent = await OutboxEvent.findById(event._id);

    expect(updatedRefund?.status).toBe("SUCCEEDED");
    expect(updatedRefund?.providerRefundId).toBeTruthy();
    expect(updatedRefund?.processedAt).toBeInstanceOf(Date);

    expect(updatedEvent?.status).toBe("PROCESSED");
    expect(updatedEvent?.lockToken).toBeNull();
    expect(updatedEvent?.lockUntil).toBeNull();
    expect(updatedEvent?.processedAt).toBeInstanceOf(Date);

    expect(await MockProviderRefund.countDocuments({})).toBe(1);
  });

  it("recovers when the provider succeeded before the worker crashed", async () => {
    const { refund, event, orderId } = await createRefundEvent();

    // Simulate provider success before the application persisted it.
    const providerResult = await createMockRefund({
      idempotencyKey: refund.idempotencyKey,
      orderId: orderId.toString(),
      amountPaise: 25_000
    });

    await Refund.updateOne(
      { _id: refund._id },
      {
        $set: {
          status: "PROCESSING"
        }
      }
    );

    const processed = await processNextRefundEvent();

    expect(processed).toBe(true);

    const updatedRefund = await Refund.findById(refund._id);
    const updatedEvent = await OutboxEvent.findById(event._id);

    expect(updatedRefund?.status).toBe("SUCCEEDED");
    expect(updatedRefund?.providerRefundId).toBe(
      providerResult.providerRefundId
    );

    expect(updatedEvent?.status).toBe("PROCESSED");

    // The provider must not create another refund on retry.
    expect(await MockProviderRefund.countDocuments({})).toBe(1);
  });

  it("reclaims an event whose previous worker lease expired", async () => {
    const { refund, event } = await createRefundEvent({
      eventStatus: "PROCESSING",
      expiredLock: true
    });

    const processed = await processNextRefundEvent();

    expect(processed).toBe(true);

    const updatedRefund = await Refund.findById(refund._id);
    const updatedEvent = await OutboxEvent.findById(event._id);

    expect(updatedRefund?.status).toBe("SUCCEEDED");
    expect(updatedEvent?.status).toBe("PROCESSED");
    expect(updatedEvent?.lockToken).toBeNull();
  });

  it("permanently rejects a malformed refund event", async () => {
    const event = await OutboxEvent.create({
      eventId: `invalid-refund-event:${new mongoose.Types.ObjectId()}`,
      aggregateType: "REFUND",
      aggregateId: new mongoose.Types.ObjectId(),
      eventType: "REFUND_REQUESTED",
      payload: {
        refundId: "not-an-object-id",
        orderId: "not-an-object-id",
        amountPaise: -100
      },
      status: "PENDING",
      attemptCount: 0,
      availableAt: new Date()
    });

    const processed = await processNextRefundEvent();

    expect(processed).toBe(true);

    const updatedEvent = await OutboxEvent.findById(event._id);

    expect(updatedEvent?.status).toBe("FAILED");
    expect(updatedEvent?.lastError).toContain(
      "Refund event payload is invalid"
    );

    expect(await MockProviderRefund.countDocuments({})).toBe(0);
  });

  it("does not process events that are not yet available", async () => {
    const { refund, event } = await createRefundEvent();

    await OutboxEvent.updateOne(
      { _id: event._id },
      {
        $set: {
          availableAt: new Date(Date.now() + 60_000)
        }
      }
    );

    const processed = await processNextRefundEvent();

    expect(processed).toBe(false);

    const unchangedRefund = await Refund.findById(refund._id);
    const unchangedEvent = await OutboxEvent.findById(event._id);

    expect(unchangedRefund?.status).toBe("PENDING");
    expect(unchangedEvent?.status).toBe("PENDING");
    expect(await MockProviderRefund.countDocuments({})).toBe(0);
  });
});
