
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";

import { AppError } from "../../shared/errors/app-error.js";
import { DispatchOffer } from "./dispatch-offer.model.js";
import { Rider } from "../riders/rider.model.js";
import { Order } from "../orders/order.model.js";
import { OutboxEvent } from "../../infrastructure/events/outbox-event.model.js";

const MAX_BATCH_ORDERS = 2;
const DEFAULT_EXPIRY_BATCH_SIZE = 100;

type ExpiryOutcome = {
  expired: boolean;
  requeuedOrders: number;
};

export async function expireDispatchOffers(
  batchSize = DEFAULT_EXPIRY_BATCH_SIZE
): Promise<{
  scanned: number;
  expired: number;
  requeuedOrders: number;
}> {
  if (
    !Number.isSafeInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > 1000
  ) {
    throw new AppError(
      400,
      "INVALID_EXPIRY_BATCH_SIZE",
      "Expiry batch size must be an integer between 1 and 1000."
    );
  }

  const now = new Date();

  const expiredCandidates = await DispatchOffer.find({
    status: "OFFERED",
    expiresAt: { $lte: now }
  })
    .select("_id")
    .sort({ expiresAt: 1, _id: 1 })
    .limit(batchSize)
    .lean();

  let expiredCount = 0;
  let requeuedOrderCount = 0;

  for (const candidate of expiredCandidates) {
    const session = await mongoose.startSession();

    try {
      const outcome = await session.withTransaction(
        async (): Promise<ExpiryOutcome> => {
          // This conditional transition is the single-winner gate.
          // Acceptance and rejection use the same OFFERED state.
          const offer = await DispatchOffer.findOneAndUpdate(
            {
              _id: candidate._id,
              status: "OFFERED",
              expiresAt: { $lte: now }
            },
            {
              $set: {
                status: "EXPIRED",
                respondedAt: now
              }
            },
            {
              session,
              returnDocument: "after"
            }
          );

          if (!offer) {
            return {
              expired: false,
              requeuedOrders: 0
            };
          }

          const orderCount = offer.orderIds.length;

          if (
            orderCount < 1 ||
            orderCount > MAX_BATCH_ORDERS ||
            offer.orderVersions.length !== orderCount
          ) {
            throw new AppError(
              409,
              "INVALID_EXPIRY_OFFER",
              "Expired offer contains an invalid order collection."
            );
          }

          const rider = await Rider.findById(
            offer.riderId
          ).session(session);

          if (
            !rider ||
            (rider.reservedLoad ?? 0) < orderCount
          ) {
            throw new AppError(
              409,
              "EXPIRY_RESERVATION_INVALID",
              "Rider reservation cannot be released safely."
            );
          }

          const activeLoad = rider.activeLoad ?? 0;
          const reservedLoad = rider.reservedLoad ?? 0;
          const remainingReservedLoad =
            reservedLoad - orderCount;

          const remainingTotalLoad =
            activeLoad + remainingReservedLoad;

          // Never turn an offline or suspended rider back online.
          const nextRiderStatus =
            rider.status === "OFFLINE" ||
            rider.status === "SUSPENDED"
              ? rider.status
              : remainingTotalLoad >= rider.capacity
                ? "BUSY"
                : "AVAILABLE";

          const riderUpdate = await Rider.updateOne(
            {
              _id: rider._id,
              reservedLoad: { $gte: orderCount }
            },
            {
              $inc: {
                reservedLoad: -orderCount
              },
              $set: {
                status: nextRiderStatus
              }
            },
            { session }
          );

          if (riderUpdate.modifiedCount !== 1) {
            throw new AppError(
              409,
              "EXPIRY_RESERVATION_CONFLICT",
              "Rider reservation changed during offer expiry."
            );
          }

          let requeuedOrders = 0;

          for (const entry of offer.orderVersions) {
            const currentVersion = entry.dispatchVersion;

            if (
              typeof currentVersion !== "number" ||
              !Number.isSafeInteger(currentVersion) ||
              currentVersion < 0 ||
              currentVersion >= Number.MAX_SAFE_INTEGER
            ) {
              throw new AppError(
                409,
                "INVALID_OFFER_ORDER_VERSION",
                "Offer contains an invalid order dispatch version."
              );
            }

            const nextVersion = currentVersion + 1;

            const requeued = await Order.findOneAndUpdate(
              {
                _id: entry.orderId,
                status: "READY",
                paymentStatus: "SUCCEEDED",
                dispatchState: "OFFERING",
                dispatchOfferId: offer._id,
                dispatchVersion: currentVersion
              },
              {
                $set: {
                  dispatchState: "QUEUED",
                  dispatchOfferId: null
                },
                $inc: {
                  dispatchVersion: 1
                }
              },
              {
                session,
                returnDocument: "after"
              }
            );

            // An order cancelled or changed elsewhere is not requeued.
            if (!requeued) {
              continue;
            }

            await OutboxEvent.create(
              [
                {
                  eventId: randomUUID(),
                  aggregateType: "ORDER",
                  aggregateId: requeued._id,
                  eventType: "ORDER_READY",
                  payload: {
                    orderId: requeued._id.toString(),
                    dispatchVersion: nextVersion
                  },
                  status: "PENDING",
                  attemptCount: 0,
                  availableAt: now
                }
              ],
              { session }
            );

            requeuedOrders += 1;
          }

          return {
            expired: true,
            requeuedOrders
          };
        }
      );

      if (outcome?.expired) {
        expiredCount += 1;
        requeuedOrderCount += outcome.requeuedOrders;
      }
    } finally {
      await session.endSession();
    }
  }

  return {
    scanned: expiredCandidates.length,
    expired: expiredCount,
    requeuedOrders: requeuedOrderCount
  };
}
