import { randomUUID } from "node:crypto";
import mongoose from "mongoose";

import { OutboxEvent } from "../../infrastructure/events/outbox-event.model.js";
import { AppError } from "../../shared/errors/app-error.js";
import { createDispatchOffer } from "./dispatch.service.js";

const LOCK_DURATION_MS = 30_000;
const MAX_RETRY_DELAY_MS = 60_000;
const DEFAULT_BATCH_SIZE = 50;

type ReadyPayload = {
  orderId: string;
  dispatchVersion: number;
};

function isReadyPayload(value: unknown): value is ReadyPayload {
  if (typeof value !== "object" || value === null) return false;
  const payload = value as Record<string, unknown>;
  return (
    typeof payload.orderId === "string" &&
    mongoose.isValidObjectId(payload.orderId) &&
    typeof payload.dispatchVersion === "number" &&
    Number.isSafeInteger(payload.dispatchVersion) &&
    payload.dispatchVersion >= 0
  );
}

function retryDelayMs(attempt: number): number {
  return Math.min(1_000 * 2 ** Math.min(Math.max(attempt - 1, 0), 10), MAX_RETRY_DELAY_MS);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown dispatch outbox error.";
}

function isPermanentError(error: unknown): boolean {
  return error instanceof AppError &&
    error.statusCode >= 400 &&
    error.statusCode < 500 &&
    error.statusCode !== 408 &&
    error.statusCode !== 429;
}

async function claimReadyEvent() {
  const now = new Date();
  const lockToken = randomUUID();
  const event = await OutboxEvent.findOneAndUpdate(
    {
      eventType: "ORDER_READY",
      $or: [
        { status: "PENDING", availableAt: { $lte: now } },
        { status: "PROCESSING", lockUntil: { $lte: now } }
      ]
    },
    {
      $set: {
        status: "PROCESSING",
        lockToken,
        lockUntil: new Date(now.getTime() + LOCK_DURATION_MS)
      },
      $inc: { attemptCount: 1 }
    },
    {
      returnDocument: "after",
      sort: { availableAt: 1, createdAt: 1 }
    }
  );

  return event ? { event, lockToken } : null;
}

async function completeEvent(eventId: mongoose.Types.ObjectId, lockToken: string) {
  const result = await OutboxEvent.updateOne(
    { _id: eventId, eventType: "ORDER_READY", status: "PROCESSING", lockToken },
    {
      $set: {
        status: "PROCESSED",
        processedAt: new Date(),
        lockUntil: null,
        lockToken: null,
        lastError: null
      }
    }
  );
  return result.modifiedCount === 1;
}

async function retryEvent(
  eventId: mongoose.Types.ObjectId,
  lockToken: string,
  attemptCount: number,
  message: string,
  permanent = false
) {
  const now = new Date();
  await OutboxEvent.updateOne(
    { _id: eventId, eventType: "ORDER_READY", status: "PROCESSING", lockToken },
    {
      $set: {
        status: permanent ? "FAILED" : "PENDING",
        availableAt: new Date(now.getTime() + retryDelayMs(attemptCount)),
        lockUntil: null,
        lockToken: null,
        lastError: message.slice(0, 1000)
      }
    }
  );
}

export async function processNextReadyEvent(): Promise<"IDLE" | "PROCESSED" | "RETRY" | "FAILED"> {
  const claimed = await claimReadyEvent();
  if (!claimed) return "IDLE";

  const { event, lockToken } = claimed;
  const eventId = event._id as mongoose.Types.ObjectId;
  const attemptCount = Number(event.get("attemptCount") ?? 1);
  const payload: unknown = event.get("payload");

  if (!isReadyPayload(payload)) {
    await retryEvent(eventId, lockToken, attemptCount, "Invalid ORDER_READY payload.", true);
    return "FAILED";
  }

  try {
    const result = await createDispatchOffer(payload.orderId, payload.dispatchVersion);

    if (!result.created && (
      result.reason === "NO_AVAILABLE_RIDER" ||
      result.reason === "NO_RIDER_OR_ORDER_CLAIM_AVAILABLE"
    )) {
      await retryEvent(
        eventId,
        lockToken,
        attemptCount,
        result.reason
      );
      return "RETRY";
    }

    // Stale, cancelled, already-offered, or successfully dispatched events
    // are terminal. Dispatch itself is protected by order versions and
    // conditional MongoDB reservations, so replay is safe.
    const completed = await completeEvent(eventId, lockToken);
    return completed ? "PROCESSED" : "RETRY";
  } catch (error) {
    const permanent = isPermanentError(error);
    await retryEvent(eventId, lockToken, attemptCount, errorMessage(error), permanent);
    return permanent ? "FAILED" : "RETRY";
  }
}

export async function processReadyEventBatch(batchSize = DEFAULT_BATCH_SIZE) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 500) {
    throw new AppError(400, "INVALID_OUTBOX_BATCH_SIZE", "Outbox batch size must be between 1 and 500.");
  }

  const counts = { processed: 0, retried: 0, failed: 0 };
  for (let index = 0; index < batchSize; index += 1) {
    const result = await processNextReadyEvent();
    if (result === "IDLE") break;
    if (result === "PROCESSED") counts.processed += 1;
    if (result === "RETRY") counts.retried += 1;
    if (result === "FAILED") counts.failed += 1;
  }
  return counts;
}
