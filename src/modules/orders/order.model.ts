
import mongoose, { Schema } from "mongoose";

const moneyField = {
  type: Number,
  required: true,
  min: 0,
  validate: {
    validator: Number.isSafeInteger,
    message: "Monetary values must be safe integers in paise."
  }
};

const orderItemSchema = new Schema(
  {
    menuItemId: {
      type: Schema.Types.ObjectId,
      ref: "MenuItem",
      required: true
    },
    name: {
      type: String,
      required: true,
      trim: true
    },
    quantity: {
      type: Number,
      required: true,
      min: 1
    },
    unitPricePaise: moneyField,
    subtotalPaise: moneyField
  },
  { _id: false }
);

const orderSchema = new Schema(
  {
    customerId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true
    },
    restaurantId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true
    },
    items: {
      type: [orderItemSchema],
      required: true,
      validate: {
        validator: (items: unknown[]) => items.length > 0,
        message: "An order must contain at least one item."
      }
    },
    totalPaise: moneyField,
    status: {
      type: String,
      enum: [
        "PENDING_PAYMENT",
        "PLACED",
        "ACCEPTED",
        "READY",
        "PICKED_UP",
        "DELIVERED",
        "CANCELLED"
      ],
      default: "PENDING_PAYMENT",
      required: true,
      index: true
    },
    paymentStatus: {
      type: String,
      enum: ["PENDING", "SUCCEEDED", "FAILED"],
      default: "PENDING",
      required: true,
      index: true
    },
    deliveryLocation: {
      lat: { type: Number, required: true, min: -90, max: 90 },
      lng: { type: Number, required: true, min: -180, max: 180 }
    },
    riderId: {
  type: Schema.Types.ObjectId,
  ref: "Rider",
  default: null,
  index: true
},
    idempotencyKey: {
      type: String,
      required: true
    },
    idempotencyRequestHash: {
      type: String,
      required: true
    },
    dispatchState: {
      type: String,
      enum: ["NOT_STARTED", "QUEUED", "OFFERING", "ASSIGNED"],
      default: "NOT_STARTED",
      required: true
    },
    dispatchVersion: {
      type: Number,
      default: 0,
      required: true
    },
    
    cancelledAt: {
      type: Date,
      default: null
    },
    cancellationReason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: null
    },
    cancellationInitiator: {
      type: String,
      enum: ["CUSTOMER", "RESTAURANT"],
      default: null
    },
    refundId: {
      type: Schema.Types.ObjectId,
      ref: "Refund",
      default: null
    },
  dispatchOfferId: {
  type: Schema.Types.ObjectId,
  ref: "DispatchOffer",
  default: null,
  index: true
},

batchId: {
  type: Schema.Types.ObjectId,
  ref: "DeliveryBatch",
  default: null,
  index: true
},
  },
  { timestamps: true }
);

orderSchema.index(
  { customerId: 1, idempotencyKey: 1 },
  { unique: true }
);

orderSchema.index({ status: 1, createdAt: -1 });
export type OrderDocument = mongoose.HydratedDocument<
  mongoose.InferSchemaType<typeof orderSchema>
>;
export const Order = mongoose.model("Order", orderSchema);
