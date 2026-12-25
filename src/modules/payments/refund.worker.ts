
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";

import { OutboxEvent } from "../../infrastructure/events/outbox-event.model.js";
import { Refund } from "./refund.model.js";
import { createMockRefund } from "./refund-provider.js";
import { AppError } from "../../shared/errors/app-error.js";

const LOCK_DURATION_MS = 30_000;
const MAX_ATTEMPTS = 8;
const POLL_INTERVAL_MS = 1_000;
const MAX_RETRY_DELAY_MS = 5 * 60 * 1_000;

interface RefundRequestedPayload {
  refundId: string;
  orderId: string;
  amountPaise: number;
}

interface ClaimedRefundEvent {
  event: mongoose.Document & {
    _id: mongoose.Types.ObjectId;
    aggregateType: string;
    aggregateId: mongoose.Types.ObjectId;
    payload: unknown;
    attemptCount: number;
  };
  lockToken: string;
}

function isRefundPayload(
  value: unknown
): value is RefundRequestedPayload {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const payload = value as Record<string, unknown>;

  return (
    typeof payload.refundId === "string" &&
    mongoose.isValidObjectId(payload.refundId) &&
    typeof payload.orderId === "string" &&
    mongoose.isValidObjectId(payload.orderId) &&
    typeof payload.amountPaise === "number" &&
    Number.isSafeInteger(payload.amountPaise) &&
    payload.amountPaise > 0
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "Unknown refund processing error.";
}

function isPermanentError(error: unknown): boolean {
  if (!(error instanceof AppError)) {
    return false;
  }

  return (
    error.statusCode >= 400 &&
    error.statusCode < 500 &&
    error.statusCode !== 408 &&
    error.statusCode !== 429
  );
}

function retryDelayMs(attempt: number): number {
  const exponent = Math.min(Math.max(attempt - 1, 0), 20);

  return Math.min(
    1_000 * 2 ** exponent,
    MAX_RETRY_DELAY_MS
  );
}

async function claimRefundEvent(): Promise<ClaimedRefundEvent | null> {
  const now = new Date();
  const lockToken = randomUUID();

  const event = await OutboxEvent.findOneAndUpdate(
    {
      eventType: "REFUND_REQUESTED",
      $or: [
        {
          status: "PENDING",
          availableAt: { $lte: now }
        },
        {
          status: "PROCESSING",
          lockUntil: { $lte: now }
        }
      ]
    },
    {
      $set: {
        status: "PROCESSING",
        lockToken,
        lockUntil: new Date(now.getTime() + LOCK_DURATION_MS)
      },
      $inc: {
        attemptCount: 1
      }
    },
    {
  returnDocument: "after",
  sort: {
    availableAt: 1,
    createdAt: 1
  }
}
  );

  if (!event) {
    return null;
  }

  return {
    event: event as ClaimedRefundEvent["event"],
    lockToken
  };
}

async function markRefundSucceeded(
  eventId: mongoose.Types.ObjectId,
  lockToken: string,
  refundId: string,
  providerRefundId: string
): Promise<boolean> {
  const session = await mongoose.startSession();

  try {
    let completed = false;

    await session.withTransaction(async () => {
      const now = new Date();

      const eventUpdate = await OutboxEvent.updateOne(
        {
          _id: eventId,
          eventType: "REFUND_REQUESTED",
          status: "PROCESSING",
          lockToken
        },
        {
          $set: {
            status: "PROCESSED",
            processedAt: now,
            lockUntil: null,
            lockToken: null,
            lastError: null
          }
        },
        { session }
      );

      if (eventUpdate.modifiedCount !== 1) {
        throw new Error("REFUND_EVENT_LOCK_LOST");
      }

      const refund = await Refund.findById(refundId).session(session);

      if (!refund) {
        throw new Error("REFUND_RECORD_NOT_FOUND");
      }

      if (refund.status === "SUCCEEDED") {
        if (refund.providerRefundId !== providerRefundId) {
          throw new Error("REFUND_PROVIDER_ID_CONFLICT");
        }
      } else {
        const refundUpdate = await Refund.updateOne(
          {
            _id: refundId,
            status: { $in: ["PENDING", "PROCESSING"] }
          },
          {
            $set: {
              status: "SUCCEEDED",
              providerRefundId,
              processedAt: now,
              failureCode: null,
              failureMessage: null
            }
          },
          { session }
        );

        if (refundUpdate.modifiedCount !== 1) {
          throw new Error("REFUND_STATE_CHANGED");
        }
      }

      completed = true;
    });

    return completed;
  } finally {
    await session.endSession();
  }
}

async function recordFailure(
  eventId: mongoose.Types.ObjectId,
  lockToken: string,
  refundId: string | null,
  attempt: number,
  error: unknown
): Promise<void> {
  const permanent = isPermanentError(error);
  const exhausted = attempt >= MAX_ATTEMPTS;
  const terminal = permanent || exhausted;

  const message = errorMessage(error).slice(0, 1000);
  const now = new Date();

  const session = await mongoose.startSession();

  try {
    await session.withTransaction(async () => {
      const eventUpdate = await OutboxEvent.updateOne(
        {
          _id: eventId,
          status: "PROCESSING",
          lockToken
        },
        {
          $set: {
            status: terminal ? "FAILED" : "PENDING",
            availableAt: terminal
              ? now
              : new Date(now.getTime() + retryDelayMs(attempt)),
            lockUntil: null,
            lockToken: null,
            lastError: message
          }
        },
        { session }
      );

      // A newer worker owns the event. Never overwrite its state.
      if (eventUpdate.modifiedCount !== 1) {
        return;
      }

      if (refundId) {
        await Refund.updateOne(
          {
            _id: refundId,
            status: { $in: ["PENDING", "PROCESSING"] }
          },
          {
            $set: {
              status: terminal ? "FAILED" : "PENDING",
              failureCode: terminal
                ? permanent
                  ? "REFUND_PROCESSING_FAILED"
                  : "REFUND_RETRY_EXHAUSTED"
                : "REFUND_TEMPORARY_FAILURE",
              failureMessage: message
            }
          },
          { session }
        );
      }
    });
  } finally {
    await session.endSession();
  }
}

async function processClaimedRefund(
  claimed: ClaimedRefundEvent
): Promise<void> {
  const { event, lockToken } = claimed;
  const attempt = event.attemptCount;

  let refundId: string | null = null;

  try {
    if (
      event.aggregateType !== "REFUND" ||
      !mongoose.isValidObjectId(event.aggregateId)
    ) {
      throw new AppError(
        422,
        "INVALID_REFUND_AGGREGATE",
        "Refund event aggregate identity is invalid."
      );
    }

    if (!isRefundPayload(event.payload)) {
      throw new AppError(
        422,
        "INVALID_REFUND_EVENT",
        "Refund event payload is invalid."
      );
    }

    refundId = event.payload.refundId;

    if (event.aggregateId.toString() !== refundId) {
      throw new AppError(
        409,
        "REFUND_EVENT_MISMATCH",
        "Refund event aggregate does not match its payload."
      );
    }

    const refund = await Refund.findById(refundId);

    if (!refund) {
      throw new AppError(
        404,
        "REFUND_NOT_FOUND",
        "Refund record does not exist."
      );
    }

    if (
      refund.orderId.toString() !== event.payload.orderId ||
      refund.amountPaise !== event.payload.amountPaise
    ) {
      throw new AppError(
        409,
        "REFUND_EVENT_MISMATCH",
        "Refund event does not match its refund record."
      );
    }

    // Recover a provider-successful refund after a previous worker crash.
    if (refund.status === "SUCCEEDED") {
      if (!refund.providerRefundId) {
        throw new AppError(
          409,
          "REFUND_PROVIDER_CONFIRMATION_MISSING",
          "Succeeded refund has no provider confirmation."
        );
      }

      const completed = await markRefundSucceeded(
        event._id,
        lockToken,
        refundId,
        refund.providerRefundId
      );

      if (!completed) {
        console.warn(
          "Refund reconciliation lost its lock:",
          event._id.toString()
        );
      }

      return;
    }

    if (refund.status === "FAILED") {
      throw new AppError(
        409,
        "REFUND_ALREADY_FAILED",
        "Refund is already in a terminal failed state."
      );
    }

    const processingUpdate = await Refund.updateOne(
      {
        _id: refundId,
        status: { $in: ["PENDING", "PROCESSING"] }
      },
      {
        $set: {
          status: "PROCESSING",
          lastAttemptAt: new Date()
        },
        $inc: {
          attemptCount: 1
        }
      }
    );

    if (processingUpdate.modifiedCount !== 1) {
      throw new AppError(
        409,
        "REFUND_STATE_CHANGED",
        "Refund state changed before provider processing."
      );
    }

    // The provider must enforce this stable idempotency key.
    const providerResult = await createMockRefund({
      idempotencyKey: refund.idempotencyKey,
      orderId: event.payload.orderId,
      amountPaise: event.payload.amountPaise
    });

    if (
      providerResult.status !== "SUCCEEDED" ||
      providerResult.orderId !== event.payload.orderId ||
      providerResult.amountPaise !== event.payload.amountPaise ||
      !providerResult.providerRefundId
    ) {
      throw new Error("PROVIDER_CONFIRMATION_MISMATCH");
    }

    const completed = await markRefundSucceeded(
      event._id,
      lockToken,
      refundId,
      providerResult.providerRefundId
    );

    if (!completed) {
      console.warn(
        "Refund completion lost its lock:",
        event._id.toString()
      );
    }
  } catch (error) {
    await recordFailure(
      event._id,
      lockToken,
      refundId,
      attempt,
      error
    );

    console.error(
      "Refund event processing failed:",
      event._id.toString(),
      errorMessage(error)
    );
  }
}

export async function processNextRefundEvent(): Promise<boolean> {
  const claimed = await claimRefundEvent();

  if (!claimed) {
    return false;
  }

  await processClaimedRefund(claimed);

  return true;
}

const sleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

export async function runRefundWorker(
  signal: AbortSignal
): Promise<void> {
  console.log("Refund worker started.");

  while (!signal.aborted) {
    try {
      const processed = await processNextRefundEvent();

      if (!processed && !signal.aborted) {
        await sleep(POLL_INTERVAL_MS);
      }
    } catch (error) {
      console.error("Refund worker loop error:", errorMessage(error));

      if (!signal.aborted) {
        await sleep(POLL_INTERVAL_MS);
      }
    }
  }

  console.log("Refund worker stopped.");
}
