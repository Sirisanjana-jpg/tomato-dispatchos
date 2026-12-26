import { Router, type Request, type Response, type NextFunction } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

import { env } from "../../config/env.js";
import { AppError } from "../../shared/errors/app-error.js";
import { paymentWebhookRateLimit } from "../../middleware/rate-limit.js";
import { processPaymentSucceeded } from "./payment.service.js";

const router = Router();

const paymentEventSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.literal("payment.succeeded"),
  data: z.object({
    order_id: z.string().regex(/^[a-f\d]{24}$/i),
    amount: z.number().int().nonnegative().safe()
  }).strict()
}).strict();

function verifyPaymentSignature(
  signatureHeader: string | undefined,
  rawBody: Buffer
): boolean {
  if (!signatureHeader) return false;

  const match = /^t=(\d+),v1=([a-f0-9]{64})$/i.exec(signatureHeader);

  if (!match) return false;

  const timestamp = Number(match[1]);
  const suppliedHex = match[2];

  if (!Number.isSafeInteger(timestamp) || !suppliedHex) {
    return false;
  }

  // Reject signatures older or newer than five minutes.
  const now = Math.floor(Date.now() / 1000);

  if (Math.abs(now - timestamp) > 300) {
    return false;
  }

  const expected = createHmac("sha256", env.PAYMENT_WEBHOOK_SECRET)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest();

  const supplied = Buffer.from(suppliedHex, "hex");

  return (
    supplied.length === expected.length &&
    timingSafeEqual(expected, supplied)
  );
}

router.post(
  "/webhook",
  paymentWebhookRateLimit,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.rawBody) {
        throw new AppError(
          400,
          "RAW_BODY_MISSING",
          "Unable to verify the payment request body."
        );
      }

      const signature = req.header("X-Signature");

      if (!verifyPaymentSignature(signature, req.rawBody)) {
        throw new AppError(
          401,
          "INVALID_PAYMENT_SIGNATURE",
          "Payment webhook signature is invalid or expired."
        );
      }

      const parsed = paymentEventSchema.safeParse(req.body);

      if (!parsed.success) {
        throw new AppError(
          422,
          "INVALID_PAYMENT_EVENT",
          "Payment webhook payload is invalid.",
          parsed.error.issues.map((issue) => ({
            field: issue.path.join("."),
            message: issue.message
          }))
        );
      }

      const result = await processPaymentSucceeded(parsed.data);

      res.status(200).json({
        success: true,
        data: result
      });
    } catch (error) {
      next(error);
    }
  }
);

export default router;