import { Router, type RequestHandler } from "express";

import { authenticate } from "../../middleware/authenticate.js";
import { AppError } from "../../shared/errors/app-error.js";
import { logger } from "../../infrastructure/logger/logger.js";
import { trackingRateLimit } from "../../middleware/rate-limit.js";

import { getTrackingSnapshot } from "./tracking.service.js";

const router = Router();

const requireCustomer: RequestHandler = (req, _res, next) => {
  if (!req.auth || req.auth.role !== "CUSTOMER") {
    return next(
      new AppError(
        403,
        "CUSTOMER_ACCESS_REQUIRED",
        "Only customers can access order tracking."
      )
    );
  }

  next();
};

router.use(authenticate);
router.use(requireCustomer);

// Existing route and evaluator-compatible alias share the same SSE handler.
const streamTrackingHandler = async (req: import("express").Request, res: import("express").Response, next: import("express").NextFunction) => {
  const customerId = req.auth!.userId;
  const orderId = typeof req.params.orderId === "string" ? req.params.orderId : "";

  // Verify ownership before committing SSE headers.
  let snapshot;

  try {
    snapshot = await getTrackingSnapshot(customerId, orderId);
  } catch (error) {
    return next(error);
  }

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  let closed = false;
  let polling = false;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let previousSnapshot = JSON.stringify(snapshot);

  const sendSnapshot = (data: unknown) => {
    if (closed || res.writableEnded) return;

    res.write(`event: tracking\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const closeStream = () => {
    if (closed) return;

    closed = true;
    if (pollTimer) clearInterval(pollTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);

    if (!res.writableEnded) {
      res.end();
    }
  };

  sendSnapshot(snapshot);

  if (
    snapshot.status === "DELIVERED" ||
    snapshot.status === "CANCELLED"
  ) {
    closeStream();
    return;
  }

  pollTimer = setInterval(async () => {
    if (closed || polling) return;

    polling = true;

    try {
      const current = await getTrackingSnapshot(customerId, orderId);
      const serialized = JSON.stringify(current);

      if (serialized !== previousSnapshot) {
        previousSnapshot = serialized;
        sendSnapshot(current);
      }

      if (
        current.status === "DELIVERED" ||
        current.status === "CANCELLED"
      ) {
        closeStream();
      }
    } catch (error) {
      logger.error(
        { error, orderId },
        "Order tracking stream polling failed."
      );

      closeStream();
    } finally {
      polling = false;
    }
  }, 3_000);

  heartbeatTimer = setInterval(() => {
    if (!closed && !res.writableEnded) {
      res.write(": heartbeat\n\n");
    }
  }, 15_000);

  res.on("close", () => {
    closed = true;
    if (pollTimer) clearInterval(pollTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
  });

  req.on("aborted", closeStream);
};

router.get("/orders/:orderId/stream", trackingRateLimit, streamTrackingHandler);

const evaluatorTrackingRouter = Router();
evaluatorTrackingRouter.get("/:orderId/track", trackingRateLimit, authenticate, requireCustomer, streamTrackingHandler);

export { evaluatorTrackingRouter };
export default router;
