import mongoose from "mongoose";
import { Order } from "./order.model.js";
import { Refund } from "../payments/refund.model.js";
import { PaymentEvent } from "../payments/payment-event.model.js";
import { OutboxEvent } from "../../infrastructure/events/outbox-event.model.js";

import { calculateRefund } from "../payments/refund-policy.js";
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

      // 2. Idempotency: never create another refund for an
      // already-cancelled order.
      if (order.status === "CANCELLED") {
        return order;
      }

      // 3. Verify that cancellation is permitted.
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
      // The status and payment conditions protect against
      // concurrent payment or restaurant status transitions.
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
          new: true,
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

      // 6. Create a refund only for a positive refund amount.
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

        // 7. Persist refund work in the same transaction.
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

      // 8. Notify dispatch to invalidate old offers and reconcile
      // rider capacity and batch membership.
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

      return updatedOrder;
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
