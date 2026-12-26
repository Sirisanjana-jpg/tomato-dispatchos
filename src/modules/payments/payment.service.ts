import mongoose from "mongoose";
import { Order } from "../orders/order.model.js";
import { PaymentEvent } from "./payment-event.model.js";
import { AppError } from "../../shared/errors/app-error.js";

export interface PaymentSucceededEvent {
  id: string;
  type: "payment.succeeded";
  data: {
    order_id: string;
    amount: number;
  };
}

export async function processPaymentSucceeded(
  event: PaymentSucceededEvent
) {
  const session = await mongoose.startSession();

  try {
    let duplicate = false;

    await session.withTransaction(async () => {
      const existingEvent = await PaymentEvent.findOne({
        providerEventId: event.id
      }).session(session);

      if (existingEvent) {
        const sameEvent =
          existingEvent.orderId.toString() === event.data.order_id &&
          existingEvent.amountPaise === event.data.amount;

        if (!sameEvent) {
          throw new AppError(
            409,
            "PAYMENT_EVENT_CONFLICT",
            "This payment event ID was already used with different data."
          );
        }

        duplicate = true;
        return;
      }

      const order = await Order.findById(event.data.order_id)
        .session(session);

      if (!order) {
        throw new AppError(
          404,
          "ORDER_NOT_FOUND",
          "The order associated with this payment does not exist."
        );
      }

      if (order.totalPaise !== event.data.amount) {
        throw new AppError(
          409,
          "PAYMENT_AMOUNT_MISMATCH",
          "Payment amount does not match the order total."
        );
      }

      const updatedOrder = await Order.findOneAndUpdate(
        {
          _id: order._id,
          status: "PENDING_PAYMENT",
          paymentStatus: "PENDING"
        },
        {
          $set: {
            status: "PLACED",
            paymentStatus: "SUCCEEDED"
          }
        },
        {
          returnDocument: "after",
          session,
          runValidators: true
        }
      );

      if (!updatedOrder) {
        throw new AppError(
          409,
          "ORDER_PAYMENT_STATE_CONFLICT",
          "The order is no longer awaiting payment."
        );
      }

      await PaymentEvent.create(
        [
          {
            providerEventId: event.id,
            orderId: order._id,
            eventType: event.type,
            amountPaise: event.data.amount
          }
        ],
        { session }
      );
    });

    return {
      processed: !duplicate,
      duplicate,
      orderId: event.data.order_id
    };
  } catch (error) {
    // A concurrent retry may win the unique event-ID insert.
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === 11000
    ) {
      const existing = await PaymentEvent.findOne({
        providerEventId: event.id
      });

      if (
        existing &&
        existing.orderId.toString() === event.data.order_id &&
        existing.amountPaise === event.data.amount
      ) {
        return {
          processed: false,
          duplicate: true,
          orderId: event.data.order_id
        };
      }
    }

    throw error;
  } finally {
    await session.endSession();
  }
}