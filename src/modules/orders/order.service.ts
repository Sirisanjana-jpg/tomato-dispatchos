
import mongoose from "mongoose";
import { createHash } from "node:crypto";
import { RestaurantProfile } from "../restaurants/restaurant-profile.model.js";
import { Order } from "./order.model.js";
import { MenuItem } from "./menu-item.model.js";
import type { CreateOrderInput } from "./order.validation.js";
import { AppError } from "../../shared/errors/app-error.js";

import { randomUUID } from "node:crypto";
import { OutboxEvent } from "../../infrastructure/events/outbox-event.model.js";
import { Rider } from "../riders/rider.model.js";
import type { UserRole } from "../auth/token.service.js";

export async function createOrder(
  customerId: string,
  idempotencyKey: string,
  input: CreateOrderInput
) {
  if (
    !idempotencyKey ||
    idempotencyKey.length < 8 ||
    idempotencyKey.length > 128
  ) {
    throw new AppError(
      400,
      "INVALID_IDEMPOTENCY_KEY",
      "A valid Idempotency-Key header is required."
    );
  }

  const normalizedInput = {
    items: [...input.items].sort((a, b) =>
      a.menuItemId.localeCompare(b.menuItemId)
    ),
    deliveryLocation: input.deliveryLocation
  };

  const requestHash = createHash("sha256")
    .update(JSON.stringify(normalizedInput))
    .digest("hex");

  const existingOrder = await Order.findOne({
    customerId,
    idempotencyKey
  });

  if (existingOrder) {
    if (existingOrder.idempotencyRequestHash !== requestHash) {
      throw new AppError(
        409,
        "IDEMPOTENCY_KEY_REUSED",
        "This idempotency key was already used for a different order."
      );
    }

    return existingOrder;
  }

  const session = await mongoose.startSession();

  try {
    const createdOrder = await session.withTransaction(async () => {
      const menuItemIds = normalizedInput.items.map(
        item => new mongoose.Types.ObjectId(item.menuItemId)
      );

      const menuItems = await MenuItem.find({
        _id: { $in: menuItemIds },
        isAvailable: true
      }).session(session);

      if (menuItems.length !== normalizedInput.items.length) {
        throw new AppError(
          422,
          "MENU_ITEM_UNAVAILABLE",
          "One or more menu items do not exist or are unavailable."
        );
      }

      const restaurantIds = new Set(
        menuItems.map(item => item.restaurantId.toString())
      );

      if (restaurantIds.size !== 1) {
        throw new AppError(
          422,
          "MULTIPLE_RESTAURANTS",
          "An order can contain items from only one restaurant."
        );
      }
      const restaurantId = menuItems[0]!.restaurantId;

const restaurantProfile = await RestaurantProfile.findOne({
  userId: restaurantId,
  isActive: true,
  isAcceptingOrders: true
}).session(session);

if (!restaurantProfile) {
  throw new AppError(
    409,
    "RESTAURANT_UNAVAILABLE",
    "The restaurant is not active, is not accepting orders, or has no valid pickup profile."
  );
}
      const menuById = new Map(
        menuItems.map(item => [item._id.toString(), item])
      );

      const orderItems = normalizedInput.items.map(item => {
        const menuItem = menuById.get(item.menuItemId);

        if (!menuItem) {
          throw new AppError(
            422,
            "MENU_ITEM_UNAVAILABLE",
            "A requested menu item is unavailable."
          );
        }

        const unitPricePaise = menuItem.pricePaise;
        const subtotalPaise = unitPricePaise * item.quantity;

        if (!Number.isSafeInteger(subtotalPaise)) {
          throw new AppError(
            422,
            "INVALID_ORDER_AMOUNT",
            "The order amount exceeds the supported limit."
          );
        }

        return {
          menuItemId: menuItem._id,
          name: menuItem.name,
          quantity: item.quantity,
          unitPricePaise,
          subtotalPaise
        };
      });

      const totalPaise = orderItems.reduce(
        (sum, item) => sum + item.subtotalPaise,
        0
      );

      if (!Number.isSafeInteger(totalPaise)) {
        throw new AppError(
          422,
          "INVALID_ORDER_AMOUNT",
          "The order amount exceeds the supported limit."
        );
      }

      const order = new Order({
        customerId,
        restaurantId,
        items: orderItems,
        totalPaise,
        status: "PENDING_PAYMENT",
        paymentStatus: "PENDING",
        deliveryLocation: normalizedInput.deliveryLocation,
        idempotencyKey,
        idempotencyRequestHash: requestHash,
        dispatchState: "NOT_STARTED",
        dispatchVersion: 0
      });

      await order.save({ session });

      return order;
    });

    if (!createdOrder) {
      throw new AppError(
        500,
        "ORDER_CREATION_FAILED",
        "The order could not be created."
      );
    }

    return createdOrder;
  } catch (error: unknown) {
    const duplicateKey =
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === 11000;

    if (duplicateKey) {
      const existing = await Order.findOne({
        customerId,
        idempotencyKey
      });

      if (existing) {
        if (existing.idempotencyRequestHash !== requestHash) {
          throw new AppError(
            409,
            "IDEMPOTENCY_KEY_REUSED",
            "This idempotency key was already used for a different order."
          );
        }

        return existing;
      }
    }

    throw error;
  } finally {
    await session.endSession();
  }
}


export type RestaurantOrderStatus = "ACCEPTED" | "READY";

export async function updateOrderStatus(
  restaurantId: string,
  orderId: string,
  nextStatus: RestaurantOrderStatus
) {
  if (!mongoose.Types.ObjectId.isValid(orderId)) {
    throw new AppError(400, "INVALID_ORDER_ID", "Order ID is invalid.");
  }

  const expectedCurrentStatus =
    nextStatus === "ACCEPTED" ? "PLACED" : "ACCEPTED";

  const session = await mongoose.startSession();

  try {
    const result = await session.withTransaction(async () => {
      const existingOrder = await Order.findOne({
        _id: orderId,
        restaurantId
      }).session(session);

      if (!existingOrder) {
        throw new AppError(404, "ORDER_NOT_FOUND", "Order not found.");
      }

      // Safe retry: do not create another dispatch event.
      if (existingOrder.status === nextStatus) {
        return existingOrder;
      }

      if (existingOrder.paymentStatus !== "SUCCEEDED") {
        throw new AppError(
          409,
          "PAYMENT_NOT_COMPLETED",
          "This order cannot progress because payment has not succeeded."
        );
      }

      if (existingOrder.status !== expectedCurrentStatus) {
        throw new AppError(
          409,
          "INVALID_ORDER_TRANSITION",
          `Cannot transition order from ${existingOrder.status} to ${nextStatus}.`
        );
      }

      const update =
        nextStatus === "READY"
          ? {
              $set: {
                status: "READY" as const,
                dispatchState: "QUEUED" as const
              },
              $inc: {
                dispatchVersion: 1
              }
            }
          : {
              $set: {
                status: "ACCEPTED" as const
              }
            };

      const updatedOrder = await Order.findOneAndUpdate(
        {
          _id: orderId,
          restaurantId,
          status: expectedCurrentStatus,
          paymentStatus: "SUCCEEDED"
        },
        update,
        {
          session,
          returnDocument: "after",
          runValidators: true
        }
      );

      if (!updatedOrder) {
        throw new AppError(
          409,
          "ORDER_STATE_CHANGED",
          "The order changed while this request was being processed. Refresh and retry."
        );
      }

      if (nextStatus === "READY") {
        await OutboxEvent.create(
          [
            {
              eventId: randomUUID(),
              aggregateType: "ORDER",
              aggregateId: updatedOrder._id,
              eventType: "ORDER_READY",
              payload: {
                orderId: updatedOrder._id.toString(),
                dispatchVersion: updatedOrder.dispatchVersion
              },
              status: "PENDING",
              attemptCount: 0,
              availableAt: new Date()
            }
          ],
          { session }
        );
      }

      return updatedOrder;
    });

    if (!result) {
      throw new AppError(
        500,
        "ORDER_STATUS_UPDATE_FAILED",
        "The order status could not be updated."
      );
    }

    return result;
  } finally {
    await session.endSession();
  }
}


export async function getOrderForActor(userId: string, role: UserRole, orderId: string) {
  if (!mongoose.Types.ObjectId.isValid(orderId)) {
    throw new AppError(400, "INVALID_ORDER_ID", "Order ID is invalid.");
  }

  let ownershipFilter: Record<string, unknown> = {};
  if (role === "CUSTOMER") ownershipFilter = { customerId: userId };
  else if (role === "RESTAURANT") ownershipFilter = { restaurantId: userId };
  else if (role === "RIDER") {
    const rider = await Rider.findOne({ userId }).select("_id").lean();
    if (!rider) throw new AppError(404, "RIDER_PROFILE_NOT_FOUND", "Rider profile not found.");
    ownershipFilter = { riderId: rider._id };
  }

  const order = await Order.findOne({ _id: orderId, ...ownershipFilter }).lean();
  if (!order) throw new AppError(404, "ORDER_NOT_FOUND", "Order not found.");

  return {
    id: order._id.toString(),
    status: order.status,
    paymentStatus: order.paymentStatus,
    total: order.totalPaise,
    currency: "INR",
    amountUnit: "PAISE",
    items: order.items.map((item) => ({
      name: item.name, quantity: item.quantity,
      unitPrice: item.unitPricePaise, subtotal: item.subtotalPaise
    })),
    deliveryLocation: order.deliveryLocation,
    riderId: order.riderId?.toString() ?? null,
    batchId: order.batchId?.toString() ?? null,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt
  };
}
