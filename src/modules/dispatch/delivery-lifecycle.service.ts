import mongoose from "mongoose";

import { AppError } from "../../shared/errors/app-error.js";
import { Rider } from "../riders/rider.model.js";
import { Order } from "../orders/order.model.js";
import { DeliveryBatch } from "./delivery-batch.model.js";

function validateObjectId(value: string, field: string) {
  if (!mongoose.Types.ObjectId.isValid(value)) {
    throw new AppError(
      400,
      "INVALID_ID",
      `Invalid ${field}.`
    );
  }

  return new mongoose.Types.ObjectId(value);
}

export async function pickupBatch(
  userId: string,
  batchId: string
): Promise<{
  pickedUp: true;
  batchId: string;
  orderIds: string[];
}> {
  const userObjectId = validateObjectId(userId, "user ID");
  const batchObjectId = validateObjectId(batchId, "batch ID");

  const riderProfile = await Rider.findOne({
    userId: userObjectId
  }).lean();

  if (!riderProfile) {
    throw new AppError(
      404,
      "RIDER_PROFILE_NOT_FOUND",
      "Rider profile not found."
    );
  }

  const session = await mongoose.startSession();

  try {
        const result: {
  pickedUp: true;
  batchId: string;
  orderIds: string[];
} = {
  pickedUp: true,
  batchId: batchObjectId.toString(),
  orderIds: []
};

    await session.withTransaction(async () => {
      const batch = await DeliveryBatch.findOne({
        _id: batchObjectId,
        riderId: riderProfile._id
      }).session(session);

      if (!batch) {
        throw new AppError(
          404,
          "BATCH_NOT_FOUND",
          "Delivery batch not found for this rider."
        );
      }

      if (batch.status !== "ASSIGNED") {
        throw new AppError(
          409,
          "BATCH_NOT_PICKUP_ELIGIBLE",
          "Only an assigned batch can be picked up."
        );
      }

      const activeMembers = batch.orders.filter(
        (member) => member.status !== "REMOVED"
      );

      if (
        activeMembers.length === 0 ||
        activeMembers.some((member) => member.status !== "ASSIGNED")
      ) {
        throw new AppError(
          409,
          "BATCH_MEMBERSHIP_INVALID",
          "Every active batch member must be assigned before pickup."
        );
      }

      const orderIds = activeMembers.map((member) => member.orderId);

      const orders = await Order.find({
        _id: { $in: orderIds },
        riderId: riderProfile._id,
        batchId: batch._id,
        status: "READY",
        paymentStatus: "SUCCEEDED",
        dispatchState: "ASSIGNED"
      }).session(session);

      if (orders.length !== activeMembers.length) {
        throw new AppError(
          409,
          "BATCH_ORDERS_NOT_READY",
          "One or more batch orders are no longer eligible for pickup."
        );
      }

      const now = new Date();

      const batchUpdate = await DeliveryBatch.updateOne(
        {
          _id: batch._id,
          riderId: riderProfile._id,
          status: "ASSIGNED"
        },
        {
          $set: {
            status: "IN_PROGRESS",
            startedAt: now,
            "orders.$[member].status": "PICKED_UP"
          }
        },
        {
          arrayFilters: [
            { "member.status": "ASSIGNED" }
          ],
          session
        }
      );

      if (batchUpdate.modifiedCount !== 1) {
        throw new AppError(
          409,
          "BATCH_PICKUP_CONFLICT",
          "The batch changed while pickup was being processed."
        );
      }

      for (const orderId of orderIds) {
        const updated = await Order.updateOne(
          {
            _id: orderId,
            riderId: riderProfile._id,
            batchId: batch._id,
            status: "READY",
            paymentStatus: "SUCCEEDED",
            dispatchState: "ASSIGNED"
          },
          {
            $set: {
              status: "PICKED_UP"
            }
          },
          { session }
        );

        if (updated.modifiedCount !== 1) {
          throw new AppError(
            409,
            "ORDER_PICKUP_CONFLICT",
            "An order changed while batch pickup was being processed."
          );
        }
      }

      result.orderIds = orderIds.map((id) => id.toString());
    });

    if (!result) {
      throw new AppError(
        409,
        "BATCH_PICKUP_FAILED",
        "The batch could not be picked up."
      );
    }

    return result;
  } finally {
    await session.endSession();
  }
}

export async function deliverBatchOrder(
  userId: string,
  batchId: string,
  orderId: string
): Promise<{
  delivered: true;
  batchId: string;
  orderId: string;
  batchCompleted: boolean;
}> {
  const userObjectId = validateObjectId(userId, "user ID");
  const batchObjectId = validateObjectId(batchId, "batch ID");
  const orderObjectId = validateObjectId(orderId, "order ID");

  const riderProfile = await Rider.findOne({
    userId: userObjectId
  }).lean();

  if (!riderProfile) {
    throw new AppError(
      404,
      "RIDER_PROFILE_NOT_FOUND",
      "Rider profile not found."
    );
  }

  const session = await mongoose.startSession();

  try {
        const result: {
  delivered: true;
  batchId: string;
  orderId: string;
  batchCompleted: boolean;
} = {
  delivered: true,
  batchId: batchObjectId.toString(),
  orderId: orderObjectId.toString(),
  batchCompleted: false
};

    await session.withTransaction(async () => {
      const batch = await DeliveryBatch.findOne({
        _id: batchObjectId,
        riderId: riderProfile._id
      }).session(session);

      if (!batch) {
        throw new AppError(
          404,
          "BATCH_NOT_FOUND",
          "Delivery batch not found for this rider."
        );
      }

      if (batch.status !== "IN_PROGRESS") {
        throw new AppError(
          409,
          "BATCH_NOT_IN_PROGRESS",
          "The batch must be in progress before an order can be delivered."
        );
      }

      const member = batch.orders.find(
        (entry) => entry.orderId.toString() === orderObjectId.toString()
      );

      if (!member) {
        throw new AppError(
          404,
          "BATCH_ORDER_NOT_FOUND",
          "This order is not part of the specified batch."
        );
      }

      if (member.status !== "PICKED_UP") {
        throw new AppError(
          409,
          "ORDER_NOT_PICKED_UP",
          "Only a picked-up order can be marked delivered."
        );
      }

      const orderUpdate = await Order.updateOne(
        {
          _id: orderObjectId,
          riderId: riderProfile._id,
          batchId: batch._id,
          status: "PICKED_UP",
          paymentStatus: "SUCCEEDED"
        },
        {
          $set: {
            status: "DELIVERED"
          }
        },
        { session }
      );

      if (orderUpdate.modifiedCount !== 1) {
        throw new AppError(
          409,
          "ORDER_DELIVERY_CONFLICT",
          "The order has already been delivered or its state has changed."
        );
      }

      const memberUpdate = await DeliveryBatch.updateOne(
        {
          _id: batch._id,
          riderId: riderProfile._id,
          status: "IN_PROGRESS",
          orders: {
            $elemMatch: {
              orderId: orderObjectId,
              status: "PICKED_UP"
            }
          }
        },
        {
          $set: {
            "orders.$[member].status": "DELIVERED"
          }
        },
        {
          arrayFilters: [
            {
              "member.orderId": orderObjectId,
              "member.status": "PICKED_UP"
            }
          ],
          session
        }
      );

      if (memberUpdate.modifiedCount !== 1) {
        throw new AppError(
          409,
          "BATCH_MEMBER_DELIVERY_CONFLICT",
          "The batch member has already been delivered or changed."
        );
      }

            const rider = await Rider.findById(
        riderProfile._id
      ).session(session);

      if (!rider || rider.activeLoad < 1) {
        throw new AppError(
          409,
          "RIDER_ACTIVE_LOAD_INVALID",
          "Rider active delivery capacity is inconsistent."
        );
      }

      const nextActiveLoad = rider.activeLoad - 1;
      const reservedLoad = rider.reservedLoad ?? 0;

      const nextRiderStatus =
        rider.status === "OFFLINE" || rider.status === "SUSPENDED"
          ? rider.status
          : nextActiveLoad + reservedLoad >= rider.capacity
            ? "BUSY"
            : "AVAILABLE";

      const riderUpdate = await Rider.updateOne(
        {
          _id: rider._id,
          status: rider.status,
          activeLoad: rider.activeLoad,
          capacity: rider.capacity,
          reservedLoad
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
          "RIDER_ACTIVE_LOAD_INVALID",
          "Rider capacity changed while delivery was being processed."
        );
      }

      const updatedBatch = await DeliveryBatch.findById(
        batch._id
      ).session(session);

      if (!updatedBatch) {
        throw new AppError(
          404,
          "BATCH_NOT_FOUND",
          "Delivery batch disappeared during delivery."
        );
      }

      const hasUndeliveredMembers = updatedBatch.orders.some(
        (entry) =>
          entry.status === "ASSIGNED" ||
          entry.status === "PICKED_UP"
      );

      let batchCompleted = false;

      if (!hasUndeliveredMembers) {
        const completed = await DeliveryBatch.updateOne(
          {
            _id: batch._id,
            riderId: riderProfile._id,
            status: "IN_PROGRESS"
          },
          {
            $set: {
              status: "COMPLETED",
              completedAt: new Date()
            }
          },
          { session }
        );

        if (completed.modifiedCount !== 1) {
          throw new AppError(
            409,
            "BATCH_COMPLETION_CONFLICT",
            "The batch could not be completed."
          );
        }

        batchCompleted = true;
      }

           result.batchCompleted = batchCompleted;
    });

    if (!result) {
      throw new AppError(
        409,
        "ORDER_DELIVERY_FAILED",
        "The order could not be marked delivered."
      );
    }

    return result;
  } finally {
    await session.endSession();
  }
}
