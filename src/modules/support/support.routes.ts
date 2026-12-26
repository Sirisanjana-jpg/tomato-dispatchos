import { Router } from "express";
import { z } from "zod";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import { validateBody } from "../../middleware/validate.js";
import { supportRateLimit } from "../../middleware/rate-limit.js";
import { askOrderSupport } from "./support.service.js";

const router = Router();
const askSchema = z.object({
  orderId: z.string().regex(/^[a-fA-F0-9]{24}$/).optional(),
  order_id: z.string().regex(/^[a-fA-F0-9]{24}$/).optional(),
  question: z.string().trim().min(3).max(1000)
}).strict().refine((value) => Boolean(value.orderId || value.order_id), {
  message: "orderId is required.", path: ["orderId"]
});

router.post("/ask", supportRateLimit, authenticate, authorize("CUSTOMER"), validateBody(askSchema), async (req, res) => {
  const result = await askOrderSupport({
    customerId: req.auth!.userId,
    orderId: req.body.orderId ?? req.body.order_id,
    question: req.body.question
  });
  res.status(200).json({ success: true, data: result });
});

export default router;
