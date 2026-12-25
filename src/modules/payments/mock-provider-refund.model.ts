import mongoose, { Schema } from "mongoose";

const mockProviderRefundSchema = new Schema(
  {
    idempotencyKey: {
      type: String,
      required: true,
      unique: true
    },

    providerRefundId: {
      type: String,
      required: true,
      unique: true
    },

    orderId: {
      type: Schema.Types.ObjectId,
      ref: "Order",
      required: true
    },

    amountPaise: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isSafeInteger,
        message: "Amount must be a safe integer in paise."
      }
    },

    status: {
      type: String,
      enum: ["SUCCEEDED"],
      required: true,
      default: "SUCCEEDED"
    },

    confirmedAt: {
      type: Date,
      required: true
    }
  },
  { timestamps: true }
);

export const MockProviderRefund = mongoose.model(
  "MockProviderRefund",
  mockProviderRefundSchema
);