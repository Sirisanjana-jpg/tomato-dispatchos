
import mongoose, { Schema } from "mongoose";

const orderVersionSchema = new Schema(
  {
    orderId: {
      type: Schema.Types.ObjectId,
      ref: "Order",
      required: true
    },
    dispatchVersion: {
      type: Number,
      required: true,
      min: 0
    }
  },
  { _id: false }
);

const dispatchOfferSchema = new Schema(
  {
    orderId: {
      type: Schema.Types.ObjectId,
      ref: "Order",
      required: true,
      index: true
    },

    orderIds: {
      type: [
        {
          type: Schema.Types.ObjectId,
          ref: "Order"
        }
      ],
      required: true,
      validate: {
        validator: (ids: mongoose.Types.ObjectId[]) =>
          ids.length >= 1 &&
          ids.length <= 2 &&
          new Set(ids.map(String)).size === ids.length,
        message: "An offer must contain 1–2 unique orders."
      }
    },

    orderVersions: {
      type: [orderVersionSchema],
      required: true,
      validate: {
        validator: (versions: unknown[]) =>
          versions.length >= 1 && versions.length <= 2,
        message: "Every offered order must have a dispatch version."
      }
    },

    riderId: {
      type: Schema.Types.ObjectId,
      ref: "Rider",
      required: true,
      index: true
    },

    // Retained for primary-order compatibility.
    dispatchVersion: {
      type: Number,
      required: true,
      min: 0
    },

    // Demand-pressure indicator; it never changes nearest-rider ordering,
    // radius eligibility or the MongoDB capacity reservation predicate.
    surgeMultiplier: {
      type: Number,
      default: 1,
      min: 1,
      max: 2,
      required: true
    },

    status: {
      type: String,
      enum: [
        "OFFERED",
        "ACCEPTED",
        "REJECTED",
        "EXPIRED",
        "CANCELLED"
      ],
      default: "OFFERED",
      required: true,
      index: true
    },

    expiresAt: {
      type: Date,
      required: true,
      index: true
    },

    respondedAt: {
      type: Date,
      default: null
    }
  },
  { timestamps: true }
);

dispatchOfferSchema.index(
  {
    orderId: 1,
    riderId: 1,
    dispatchVersion: 1
  },
  { unique: true }
);

dispatchOfferSchema.index({
  riderId: 1,
  status: 1,
  expiresAt: 1
});

dispatchOfferSchema.index({
  orderIds: 1,
  status: 1
});

dispatchOfferSchema.index({
  "orderVersions.orderId": 1
});
dispatchOfferSchema.pre("validate", function () {
  const orderIds = (this.orderIds ?? []).map(String);
  const versions = this.orderVersions ?? [];
  const versionIds = versions.map((item) => String(item.orderId));

  const valid =
    orderIds.length === versions.length &&
    new Set(versionIds).size === versionIds.length &&
    orderIds.every((id) => versionIds.includes(id)) &&
    orderIds.includes(String(this.orderId));

  if (!valid) {
    this.invalidate(
      "orderVersions",
      "Every offered order must have exactly one matching dispatch version, including the primary order."
    );
  }
});

export type DispatchOfferDocument =
  mongoose.HydratedDocument<
    mongoose.InferSchemaType<typeof dispatchOfferSchema>
  >;

export const DispatchOffer = mongoose.model(
  "DispatchOffer",
  dispatchOfferSchema
);
