
import mongoose, { Schema } from "mongoose";

const riderSchema = new Schema(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
      index: true,
    },

    status: {
      type: String,
      enum: ["OFFLINE", "AVAILABLE", "BUSY", "SUSPENDED"],
      default: "OFFLINE",
      required: true,
      index: true,
    },

    capacity: {
      type: Number,
      default: 2,
      min: 1,
      max: 10,
      required: true,
      validate: Number.isSafeInteger,
    },

    activeLoad: {
      type: Number,
      default: 0,
      min: 0,
      required: true,
      validate: Number.isSafeInteger,
    },

    reservedLoad: {
      type: Number,
      default: 0,
      min: 0,
      required: true,
      validate: Number.isSafeInteger,
    },

    location: {
      lat: {
        type: Number,
        default: null,
        min: -90,
        max: 90,
      },
      lng: {
        type: Number,
        default: null,
        min: -180,
        max: 180,
      },
    },

    locationUpdatedAt: {
      type: Date,
      default: null,
    },

    lastSeenAt: {
      type: Date,
      default: null,
      index: true,
    },

    locationSequence: {
      type: Number,
      default: 0,
      min: 0,
      required: true,
      validate: Number.isSafeInteger,
    },
  },
  { timestamps: true }
);

riderSchema.index({ status: 1, lastSeenAt: 1 });
riderSchema.index({ activeLoad: 1, reservedLoad: 1, capacity: 1 });

export type RiderDocument = mongoose.HydratedDocument<
  mongoose.InferSchemaType<typeof riderSchema>
>;

export type RiderShape =
  mongoose.InferSchemaType<typeof riderSchema>;

export const Rider = mongoose.model("Rider", riderSchema);
