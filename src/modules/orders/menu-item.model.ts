
import mongoose, { Schema } from "mongoose";

const menuItemSchema = new Schema(
  {
    restaurantId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true
    },

    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 100
    },

    description: {
      type: String,
      trim: true,
      maxlength: 500,
      default: ""
    },

    price: {
      type: Number,
      required: true,
      min: 0
    },
    pricePaise: {
  type: Number,
  required: true,
  min: 0,
  validate: {
    validator: Number.isSafeInteger,
    message: "Price must be a safe integer."
  }
},
    isAvailable: {
      type: Boolean,
      default: true,
      required: true
    }
  },
  { timestamps: true }
);

menuItemSchema.index({
  restaurantId: 1,
  isAvailable: 1
});

export const MenuItem = mongoose.model("MenuItem", menuItemSchema);
