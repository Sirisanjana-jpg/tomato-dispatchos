
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";

import { Order } from "./order.model.js";
import type { OrderDocument } from "./order.model.js";

import { Refund } from "../payments/refund.model.js";
import { PaymentEvent } from "../payments/payment-event.model.js";
import { calculateRefund } from "../payments/refund-policy.js";

import { Rider } from "../riders/rider.model.js";
import { DispatchOffer } from "../dispatch/dispatch-offer.model.js";
import { DeliveryBatch } from "../dispatch/delivery-batch.model.js";

import { OutboxEvent } from "../../infrastructure/events/outbox-event.model.js";
import { AppError } from "../../shared/errors/app-error.js";

type CancellationRole = "CUSTOMER" | "RESTAURANT";

type CancellableOrderStatus =
  | "PENDING_PAYMENT"
  | "PLACED"
  | "ACCEPTED"
  | "READY";

interface CancelOrderInput {
  orderId: string;
  userId: string;
  role: CancellationRole;
  reason: string;
}

function isCancellableStatus(
  status: string
): status is CancellableOrderStatus {
  return (
    status === "PENDING_PAYMENT" ||
    status === "PLACED" ||
    status === "ACCEPTED" ||
    status === "READY"
  );
}

/**
 * Reconciles dispatch state after an order has been cancelled.
 *
 * OFFERING:
 * - Cancels the complete offer.
 * - Releases the complete rider reservation.
 * - Requeues other eligible orders in that offer.
 *
 * ASSIGNED:
 * - Removes only the cancelled order from its batch.
 * - Decrements rider activeLoad by exactly one.
 * - Updates batch lifecycle and route version.
 *
 * QUEUED / NOT_STARTED:
 * - No rider capacity changes are necessary.
 *
 * All operations execute in the caller's MongoDB transaction.
 */
async function reconcileCancelledOrderDispatch(
  order: OrderDocument,
  session: mongoose.ClientSession
): Promise<void> {
  if (order.dispatchState === "OFFERING") {
    if (!order.dispatchOfferId) {
      throw new AppError(
        409,
        "DISPATCH_OFFER_MISSING",
        "The active dispatch offer could not be identified."
      );
    }

    const offer = await DispatchOffer.findOne({
      _id: order.dispatchOfferId,
      status: "OFFERED"
    }).session(session);

    if (!offer) {
      throw new AppError(
        409,
        "DISPATCH_OFFER_UNAVAILABLE",
        "The active dispatch offer changed during cancellation."
      );
    }

    const orderCount = offer.orderIds.length;

    if (
      orderCount < 1 ||
      orderCount > 10 ||
      offer.orderVersions.length !== orderCount
    ) {
      throw new AppError(
        409,
        "DISPATCH_OFFER_INVALID",
        "The dispatch offer contains an invalid order grouping."
      );
    }

    const cancelledOffer = await DispatchOffer.updateOne(
      {
        _id: offer._id,
        status: "OFFERED"
      },
      {
        $set: {
          status: "CANCELLED",
          respondedAt: new Date()
        }
      },
      { session }
    );

    if (cancelledOffer.modifiedCount !== 1) {
      throw new AppError(
        409,
        "DISPATCH_OFFER_ALREADY_ANSWERED",
        "The dispatch offer was already answered."
      );
    }

    const rider = await Rider.findById(offer.riderId).session(session);

    if (!rider || (rider.reservedLoad ?? 0) < orderCount) {
      throw new AppError(
        409,
        "RIDER_RESERVATION_INVALID",
        "The rider reservation cannot be released safely."
      );
    }

    const remainingReservedLoad =
      rider.reservedLoad - orderCount;

    const remainingTotalLoad =
      (rider.activeLoad ?? 0) + remainingReservedLoad;

    const nextRiderStatus =
      rider.status === "OFFLINE" || rider.status === "SUSPENDED"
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
        "RIDER_RESERVATION_CHANGED",
        "The rider reservation changed during cancellation."
      );
    }

    for (const entry of offer.orderVersions) {
      const offeredOrderId = entry.orderId.toString();

      // Never requeue the order being cancelled.
      if (offeredOrderId === order._id.toString()) {
        continue;
      }

      const currentVersion = entry.dispatchVersion;

      if (
        !Number.isSafeInteger(currentVersion) ||
        currentVersion < 0
      ) {
        throw new AppError(
          409,
          "INVALID_OFFER_ORDER_VERSION",
          "The offer contains an invalid order dispatch version."
        );
      }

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
          returnDocument: "after",
          session
        }
      );

      // If another valid transition changed this order,
      // do not requeue it.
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
              dispatchVersion: requeued.dispatchVersion
            },
            status: "PENDING",
            attemptCount: 0,
            availableAt: new Date()
          }
        ],
        { session }
      );
    }
  } else if (order.dispatchState === "ASSIGNED") {
    if (!order.batchId || !order.riderId) {
      throw new AppError(
        409,
        "ASSIGNED_ORDER_LINK_MISSING",
        "The assigned order is missing its rider or batch reference."
      );
    }

    const batch = await DeliveryBatch.findOne({
      _id: order.batchId,
      riderId: order.riderId
    }).session(session);

    if (!batch) {
      throw new AppError(
        409,
        "DELIVERY_BATCH_NOT_FOUND",
        "The assigned delivery batch could not be found."
      );
    }

    const member = batch.orders.find(
      (item) => item.orderId.toString() === order._id.toString()
    );

    if (!member || member.status !== "ASSIGNED") {
      throw new AppError(
        409,
        "BATCH_MEMBERSHIP_INVALID",
        "The order is not an active assigned member of its delivery batch."
      );
    }

    const rider = await Rider.findById(order.riderId).session(session);

    if (!rider || (rider.activeLoad ?? 0) < 1) {
      throw new AppError(
        409,
        "RIDER_ACTIVE_LOAD_INVALID",
        "The rider's active load cannot be decremented safely."
      );
    }

    // Remove only this order from the batch.
    member.status = "REMOVED";
    member.removedAt = new Date();

    batch.routeVersion += 1;

    const remainingActiveMembers = batch.orders.filter(
      (item) =>
        item.status === "ASSIGNED" ||
        item.status === "PICKED_UP"
    );

    if (remainingActiveMembers.length === 0) {
      const hasDeliveredOrders = batch.orders.some(
        (item) => item.status === "DELIVERED"
      );

      batch.status = hasDeliveredOrders
        ? "COMPLETED"
        : "CANCELLED";

      if (hasDeliveredOrders) {
        batch.completedAt = new Date();
      }
    }

    await batch.save({ session });

    const nextActiveLoad = rider.activeLoad - 1;

    const nextTotalLoad =
      nextActiveLoad + (rider.reservedLoad ?? 0);

    const nextRiderStatus =
      rider.status === "OFFLINE" || rider.status === "SUSPENDED"
        ? rider.status
        : nextTotalLoad >= rider.capacity
          ? "BUSY"
          : "AVAILABLE";

    const riderUpdate = await Rider.updateOne(
      {
        _id: rider._id,
        activeLoad: { $gte: 1 }
      },
      {
        $inc: {
          activeLoad: -1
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
        "RIDER_ACTIVE_LOAD_CHANGED",
        "The rider's active load changed during cancellation."
      );
    }
  }

  // Common cleanup for OFFERING, ASSIGNED, QUEUED and NOT_STARTED.
  // This also prevents a cancelled order from retaining stale
  // rider, batch or offer references.
  const clearedOrder = await Order.updateOne(
    {
      _id: order._id,
      status: "CANCELLED"
    },
    {
      $set: {
        dispatchState: "NOT_STARTED",
        dispatchOfferId: null,
        batchId: null,
        riderId: null
      }
    },
    { session }
  );

  if (clearedOrder.modifiedCount !== 1) {
    throw new AppError(
      409,
      "CANCELLED_ORDER_DISPATCH_CLEANUP_FAILED",
      "The cancelled order's dispatch references could not be cleared."
    );
  }
}

/**
 * Cancels an order and creates any applicable refund request.
 *
 * Order cancellation, dispatch reconciliation, refund creation
 * and outbox events are committed in one MongoDB transaction.
 *
 * Refunds remain PENDING until the refund provider confirms them.
 */
export async function cancelOrder(input: CancelOrderInput) {
  const { orderId, userId, role } = input;
  const reason = input.reason.trim();

  if (
    !mongoose.Types.ObjectId.isValid(orderId) ||
    !mongoose.Types.ObjectId.isValid(userId)
  ) {
    throw new AppError(
      400,
      "INVALID_ID",
      "Order or user ID is invalid."
    );
  }

  if (reason.length < 3 || reason.length > 500) {
    throw new AppError(
      422,
      "INVALID_CANCELLATION_REASON",
      "Cancellation reason must contain between 3 and 500 characters."
    );
  }

  const session = await mongoose.startSession();

  try {
    const result = await session.withTransaction(async () => {
      const ownershipField =
        role === "CUSTOMER" ? "customerId" : "restaurantId";

      // 1. Verify order ownership.
      const order = await Order.findOne({
        _id: orderId,
        [ownershipField]: userId
      }).session(session);

      if (!order) {
        throw new AppError(
          404,
          "ORDER_NOT_FOUND",
          "Order was not found."
        );
      }

      // 2. Idempotency: do not create another refund or repeat
      // dispatch reconciliation for an already-cancelled order.
      if (order.status === "CANCELLED") {
        return order;
      }

      // 3. Verify cancellation is permitted.
      if (!isCancellableStatus(order.status)) {
        throw new AppError(
          409,
          "CANCELLATION_NOT_ALLOWED",
          "This order can no longer be cancelled."
        );
      }

      let refundCalculation = {
        percentage: 0,
        amountPaise: 0
      };

      let paymentEvent: Awaited<
        ReturnType<typeof PaymentEvent.findOne>
      > = null;

      // 4. Verify captured payment before calculating a refund.
      if (order.paymentStatus === "SUCCEEDED") {
        paymentEvent = await PaymentEvent.findOne({
          orderId: order._id,
          eventType: "payment.succeeded"
        }).session(session);

        if (
          !paymentEvent ||
          paymentEvent.amountPaise !== order.totalPaise
        ) {
          throw new AppError(
            409,
            "PAYMENT_RECORD_INVALID",
            "The captured payment record could not be verified."
          );
        }

        refundCalculation = calculateRefund(
          order.status,
          role,
          paymentEvent.amountPaise
        );
      } else if (order.status !== "PENDING_PAYMENT") {
        throw new AppError(
          409,
          "PAYMENT_STATE_INVALID",
          "The order has no confirmed captured payment."
        );
      }

      // 5. Atomically cancel the order.
      const refundId = new mongoose.Types.ObjectId();

      const updatedOrder = await Order.findOneAndUpdate(
        {
          _id: order._id,
          [ownershipField]: userId,
          status: order.status,
          paymentStatus: order.paymentStatus
        },
        {
          $set: {
            status: "CANCELLED",
            cancelledAt: new Date(),
            cancellationReason: reason,
            cancellationInitiator: role,
            refundId:
              refundCalculation.amountPaise > 0
                ? refundId
                : null
          },
          $inc: {
            dispatchVersion: 1
          }
        },
        {
          returnDocument: "after",
          runValidators: true,
          session
        }
      );

      if (!updatedOrder) {
        throw new AppError(
          409,
          "ORDER_STATE_CHANGED",
          "The order changed during cancellation. Please retry."
        );
      }

      // 6. Reconcile rider reservations or batch membership.
      await reconcileCancelledOrderDispatch(order, session);

      // Reload after reconciliation so the returned document
      // reflects the cleared dispatch references.
      const finalOrder = await Order.findById(order._id).session(session);

      if (!finalOrder) {
        throw new AppError(
          500,
          "CANCELLED_ORDER_RELOAD_FAILED",
          "The cancelled order could not be reloaded."
        );
      }

      // 7. Create a refund only when a positive amount is due.
      if (
        refundCalculation.amountPaise > 0 &&
        paymentEvent
      ) {
        const createdRefunds = await Refund.create(
          [
            {
              _id: refundId,
              orderId: order._id,
              paymentEventId: paymentEvent._id,
              amountPaise: refundCalculation.amountPaise,
              policyPercentage: refundCalculation.percentage,
              status: "PENDING",
              reason,
              requestedBy: userId,
              requestedByRole: role,
              idempotencyKey: `refund:${order._id}`
            }
          ],
          { session }
        );

        const refund = createdRefunds[0];

        if (!refund) {
          throw new AppError(
            500,
            "REFUND_CREATION_FAILED",
            "The refund record could not be created."
          );
        }

        // 8. Persist refund work in the same transaction.
        await OutboxEvent.create(
          [
            {
              eventId: `refund-requested:${refund._id}`,
              aggregateType: "REFUND",
              aggregateId: refund._id,
              eventType: "REFUND_REQUESTED",
              payload: {
                refundId: refund._id.toString(),
                orderId: order._id.toString(),
                amountPaise: refund.amountPaise
              },
              status: "PENDING"
            }
          ],
          { session }
        );
      }

      // 9. Publish cancellation event through the outbox.
      await OutboxEvent.create(
        [
          {
            eventId: `order-cancelled:${order._id}`,
            aggregateType: "ORDER",
            aggregateId: order._id,
            eventType: "ORDER_CANCELLED",
            payload: {
              orderId: order._id.toString(),
              previousStatus: order.status,
              dispatchVersion: updatedOrder.dispatchVersion
            },
            status: "PENDING"
          }
        ],
        { session }
      );

      return finalOrder;
    });

    if (!result) {
      throw new AppError(
        500,
        "CANCELLATION_FAILED",
        "The cancellation transaction did not return an order."
      );
    }

    return result;
  } finally {
    await session.endSession();
  }
}
