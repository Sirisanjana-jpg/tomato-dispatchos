import mongoose, { Schema } from "mongoose";

const paymentEventSchema = new Schema(
  {
    providerEventId: {
      type: String,
      required: true,
      unique: true
    },
    orderId: {
      type: Schema.Types.ObjectId,
      ref: "Order",
      required: true
    },
    eventType: {
      type: String,
      enum: ["payment.succeeded"],
      required: true
    },
    amountPaise: {
      type: Number,
      required: true,
      min: 0,
      validate: {
        validator: Number.isSafeInteger,
        message: "Amount must be a safe integer."
      }
    },
    processedAt: {
      type: Date,
      default: Date.now,
      required: true
    }
  },
  { timestamps: true }
);

paymentEventSchema.index(
  { providerEventId: 1 },
  { unique: true }
);

export const PaymentEvent = mongoose.model(
  "PaymentEvent",
  paymentEventSchema
);