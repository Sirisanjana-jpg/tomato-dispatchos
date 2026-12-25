
import mongoose, { Schema } from "mongoose";

const outboxEventSchema = new Schema(
  {
    eventId: {
      type: String,
      required: true,
      unique: true
    },
    aggregateType: {
      type: String,
      enum: ["ORDER", "REFUND"],
      required: true
    },
    aggregateId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    eventType: {
      type: String,
      enum: [
        "ORDER_READY",
        "ORDER_CANCELLED",
        "REFUND_REQUESTED"
      ],
      required: true
    },
    payload: {
      type: Schema.Types.Mixed,
      required: true
    },
    status: {
      type: String,
      enum: [
        "PENDING",
        "PROCESSING",
        "PROCESSED",
        "FAILED"
      ],
      default: "PENDING",
      required: true
    },
    attemptCount: {
      type: Number,
      default: 0,
      min: 0,
      required: true
    },
    availableAt: {
      type: Date,
      default: Date.now,
      required: true
    },
    lockUntil: {
      type: Date,
      default: null
    },
    lockToken: {
      type: String,
      default: null
    },
    processedAt: {
      type: Date,
      default: null
    },
    lastError: {
      type: String,
      default: null,
      maxlength: 1000
    }
  },
  { timestamps: true }
);

outboxEventSchema.index({
  status: 1,
  availableAt: 1
});

outboxEventSchema.index({
  status: 1,
  lockUntil: 1
});

export const OutboxEvent = mongoose.model(
  "OutboxEvent",
  outboxEventSchema
);
