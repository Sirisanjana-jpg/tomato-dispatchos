
import mongoose, { Schema } from "mongoose";

const refundSchema = new Schema(
  {
    orderId: {
      type: Schema.Types.ObjectId,
      ref: "Order",
      required: true,
      unique: true,
      index: true
    },

    paymentEventId: {
      type: Schema.Types.ObjectId,
      ref: "PaymentEvent",
      required: true
    },

    amountPaise: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isSafeInteger,
        message: "Refund amount must be a safe integer in paise."
      }
    },

    policyPercentage: {
      type: Number,
      required: true,
      min: 0,
      max: 100
    },

    status: {
      type: String,
      enum: ["PENDING", "PROCESSING", "SUCCEEDED", "FAILED"],
      default: "PENDING",
      required: true,
      index: true
    },

    reason: {
      type: String,
      required: true,
      trim: true,
      maxlength: 500
    },

    requestedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true
    },

    requestedByRole: {
      type: String,
      enum: ["CUSTOMER", "RESTAURANT", "ADMIN"],
      required: true
    },

    idempotencyKey: {
      type: String,
      required: true,
      unique: true
    },

    providerRefundId: {
      type: String,
      default: null
    },

    attemptCount: {
      type: Number,
      default: 0,
      min: 0,
      required: true
    },

    lastAttemptAt: {
      type: Date,
      default: null
    },

    processedAt: {
      type: Date,
      default: null
    },

    failureCode: {
      type: String,
      default: null
    },

    failureMessage: {
      type: String,
      default: null,
      maxlength: 500
    }
  },
  { timestamps: true }
);

refundSchema.index({ status: 1, createdAt: 1 });

refundSchema.index(
  { providerRefundId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      providerRefundId: { $type: "string" }
    }
  }
);

export const Refund = mongoose.model("Refund", refundSchema);
