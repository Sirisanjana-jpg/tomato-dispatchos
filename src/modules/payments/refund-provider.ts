import { randomUUID } from "node:crypto";
import mongoose from "mongoose";

import { MockProviderRefund } from "./mock-provider-refund.model.js";
import { AppError } from "../../shared/errors/app-error.js";

interface CreateRefundInput {
  idempotencyKey: string;
  orderId: string;
  amountPaise: number;
}

export interface ProviderRefundResult {
  providerRefundId: string;
  orderId: string;
  amountPaise: number;
  status: "SUCCEEDED";
  confirmedAt: Date;
}

function toProviderResult(
  record: {
    providerRefundId: string;
    orderId: mongoose.Types.ObjectId;
    amountPaise: number;
    status: "SUCCEEDED";
    confirmedAt: Date;
  }
): ProviderRefundResult {
  return {
    providerRefundId: record.providerRefundId,
    orderId: record.orderId.toString(),
    amountPaise: record.amountPaise,
    status: record.status,
    confirmedAt: record.confirmedAt
  };
}

export async function createMockRefund(
  input: CreateRefundInput
): Promise<ProviderRefundResult> {
  if (!mongoose.isValidObjectId(input.orderId)) {
    throw new AppError(422, "INVALID_ORDER_ID", "Invalid order ID.");
  }

  if (
    !Number.isSafeInteger(input.amountPaise) ||
    input.amountPaise <= 0
  ) {
    throw new AppError(
      422,
      "INVALID_REFUND_AMOUNT",
      "Refund amount must be a positive safe integer in paise."
    );
  }

  if (
    typeof input.idempotencyKey !== "string" ||
    input.idempotencyKey.trim().length === 0
  ) {
    throw new AppError(
      422,
      "INVALID_IDEMPOTENCY_KEY",
      "A valid idempotency key is required."
    );
  }

  const orderId = new mongoose.Types.ObjectId(input.orderId);

  const existing = await MockProviderRefund.findOne({
    idempotencyKey: input.idempotencyKey
  });

  if (existing) {
    if (
      existing.orderId.toString() !== input.orderId ||
      existing.amountPaise !== input.amountPaise
    ) {
      throw new AppError(
        409,
        "PROVIDER_IDEMPOTENCY_CONFLICT",
        "This idempotency key was already used for a different refund."
      );
    }

    return toProviderResult(existing);
  }

  const confirmedAt = new Date();

  try {
    const [created] = await MockProviderRefund.create([
      {
        idempotencyKey: input.idempotencyKey,
        providerRefundId: `mock_refund_${randomUUID()}`,
        orderId,
        amountPaise: input.amountPaise,
        status: "SUCCEEDED",
        confirmedAt
      }
    ]);

    if (!created) {
      throw new Error("Mock provider did not return its created transaction.");
    }

    return toProviderResult(created);
  } catch (error) {
    // A concurrent retry may have inserted the same key first.
    const duplicateKey =
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === 11000;

    if (!duplicateKey) {
      throw error;
    }

    const concurrentRecord = await MockProviderRefund.findOne({
      idempotencyKey: input.idempotencyKey
    });

    if (!concurrentRecord) {
      throw error;
    }

    if (
      concurrentRecord.orderId.toString() !== input.orderId ||
      concurrentRecord.amountPaise !== input.amountPaise
    ) {
      throw new AppError(
        409,
        "PROVIDER_IDEMPOTENCY_CONFLICT",
        "This idempotency key was already used for a different refund."
      );
    }

    return toProviderResult(concurrentRecord);
  }
}