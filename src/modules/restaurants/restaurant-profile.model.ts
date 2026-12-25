
import mongoose, { Schema, type InferSchemaType } from "mongoose";

const restaurantProfileSchema = new Schema(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
      index: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 120,
    },
    address: {
      type: String,
      required: true,
      trim: true,
      minlength: 5,
      maxlength: 500,
    },
    location: {
      lat: {
        type: Number,
        required: true,
        min: -90,
        max: 90,
      },
      lng: {
        type: Number,
        required: true,
        min: -180,
        max: 180,
      },
    },
    isAcceptingOrders: {
      type: Boolean,
      default: true,
      required: true,
    },
    isActive: {
      type: Boolean,
      default: true,
      required: true,
    },
  },
  { timestamps: true }
);

restaurantProfileSchema.index({
  isActive: 1,
  isAcceptingOrders: 1,
});

export type RestaurantProfileDocument =
  InferSchemaType<typeof restaurantProfileSchema>;

export const RestaurantProfile = mongoose.model(
  "RestaurantProfile",
  restaurantProfileSchema
);
