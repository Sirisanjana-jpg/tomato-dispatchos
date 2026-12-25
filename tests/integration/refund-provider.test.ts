
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it
} from "vitest";

import { MockProviderRefund } from "../../src/modules/payments/mock-provider-refund.model.js";
import { createMockRefund } from "../../src/modules/payments/refund-provider.js";

const TEST_DATABASE_URI =
  "mongodb://localhost:27017/tomato_dispatchos_test?replicaSet=rs0";
const integrationEnabled =
  process.env.RUN_DB_INTEGRATION_TESTS === "true";

const integrationDescribe = integrationEnabled ? describe : describe.skip;

integrationDescribe("Mock refund provider integration", () => {
  beforeAll(async () => {
    await mongoose.connect(TEST_DATABASE_URI);

    const databaseName = mongoose.connection.db?.databaseName;

    if (!databaseName?.endsWith("_test")) {
      throw new Error(
        `Unsafe integration database: ${databaseName ?? "unknown"}`
      );
    }

    await MockProviderRefund.init();
  });

  beforeEach(async () => {
    await MockProviderRefund.deleteMany({});
  });

  afterAll(async () => {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  });

  it("returns the same provider refund for a repeated idempotency key", async () => {
    const input = {
      idempotencyKey: `test-refund-${randomUUID()}`,
      orderId: new mongoose.Types.ObjectId().toString(),
      amountPaise: 25000
    };

    const first = await createMockRefund(input);
    const second = await createMockRefund(input);

    expect(first.providerRefundId).toBe(second.providerRefundId);
    expect(first.status).toBe("SUCCEEDED");
    expect(second.status).toBe("SUCCEEDED");

    expect(
      await MockProviderRefund.countDocuments({
        idempotencyKey: input.idempotencyKey
      })
    ).toBe(1);
  });

  it("rejects reuse of an idempotency key with a different amount", async () => {
    const input = {
      idempotencyKey: `test-refund-${randomUUID()}`,
      orderId: new mongoose.Types.ObjectId().toString(),
      amountPaise: 25000
    };

    await createMockRefund(input);

    await expect(
      createMockRefund({
        ...input,
        amountPaise: 30000
      })
    ).rejects.toMatchObject({
      code: "PROVIDER_IDEMPOTENCY_CONFLICT"
    });

    expect(await MockProviderRefund.countDocuments()).toBe(1);
  });

  it("rejects reuse of an idempotency key for another order", async () => {
    const input = {
      idempotencyKey: `test-refund-${randomUUID()}`,
      orderId: new mongoose.Types.ObjectId().toString(),
      amountPaise: 25000
    };

    await createMockRefund(input);

    await expect(
      createMockRefund({
        ...input,
        orderId: new mongoose.Types.ObjectId().toString()
      })
    ).rejects.toMatchObject({
      code: "PROVIDER_IDEMPOTENCY_CONFLICT"
    });

    expect(await MockProviderRefund.countDocuments()).toBe(1);
  });

  it("handles concurrent requests using the same idempotency key", async () => {
    const input = {
      idempotencyKey: `test-refund-${randomUUID()}`,
      orderId: new mongoose.Types.ObjectId().toString(),
      amountPaise: 25000
    };

    const results = await Promise.all(
      Array.from({ length: 5 }, () => createMockRefund(input))
    );

    const providerIds = new Set(
      results.map((result) => result.providerRefundId)
    );

    expect(providerIds.size).toBe(1);
    expect(await MockProviderRefund.countDocuments()).toBe(1);
  });
});
