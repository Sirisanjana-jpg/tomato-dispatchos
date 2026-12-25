
import { z } from "zod";

export const createOrderSchema = z.object({
  items: z.array(
    z.object({
      menuItemId: z.string().regex(/^[a-fA-F0-9]{24}$/),
      quantity: z.number().int().min(1).max(50)
    })
  ).min(1).max(30),

  deliveryLocation: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180)
  })
}).strict().superRefine((order, ctx) => {
  const ids = order.items.map(item => item.menuItemId.toLowerCase());

  if (new Set(ids).size !== ids.length) {
    ctx.addIssue({
      code: "custom",
      path: ["items"],
      message: "Duplicate menu item IDs are not allowed."
    });
  }
});

export const updateOrderStatusSchema = z.object({
  status: z.enum(["ACCEPTED", "READY"])
}).strict();

export type UpdateOrderStatusInput = z.infer<
  typeof updateOrderStatusSchema
>;

export type CreateOrderInput = z.infer<typeof createOrderSchema>;
