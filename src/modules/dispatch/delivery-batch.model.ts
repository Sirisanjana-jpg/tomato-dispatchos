import mongoose, { Schema } from "mongoose";

const batchOrderSchema = new Schema(
  {
    orderId: {
      type: Schema.Types.ObjectId,
      ref: "Order",
      required: true
    },
    sequence: {
      type: Number,
      required: true,
      min: 1
    },
    status: {
      type: String,
      enum: ["ASSIGNED", "PICKED_UP", "DELIVERED", "REMOVED"],
      default: "ASSIGNED",
      required: true
    },
    addedAt: {
      type: Date,
      default: Date.now,
      required: true
    },
    removedAt: {
      type: Date,
      default: null
    }
  },
  { _id: false }
);

const deliveryBatchSchema = new Schema(
  {
    restaurantId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true
    },
    riderId: {
      type: Schema.Types.ObjectId,
      ref: "Rider",
      required: true,
      index: true
    },
    orders: {
      type: [batchOrderSchema],
      default: []
    },
    maxOrders: {
      type: Number,
      required: true,
      default: 2,
      min: 1,
      max: 10
    },
    status: {
      type: String,
      enum: [
        "FORMING",
        "ASSIGNED",
        "IN_PROGRESS",
        "COMPLETED",
        "CANCELLED"
      ],
      default: "FORMING",
      required: true,
      index: true
    },
    routeVersion: {
      type: Number,
      default: 0,
      min: 0,
      required: true
    },
    startedAt: {
      type: Date,
      default: null
    },
    completedAt: {
      type: Date,
      default: null
    }
  },
  { timestamps: true }
);

deliveryBatchSchema.index({ riderId: 1, status: 1 });
deliveryBatchSchema.index({ restaurantId: 1, status: 1 });
deliveryBatchSchema.index(
  { "orders.orderId": 1 },
  { unique: true, name: "unique_order_batch_membership" }
);
export type DeliveryBatchDocument = mongoose.HydratedDocument<
  mongoose.InferSchemaType<typeof deliveryBatchSchema>
>;

export const DeliveryBatch = mongoose.model(
  "DeliveryBatch",
  deliveryBatchSchema
);
