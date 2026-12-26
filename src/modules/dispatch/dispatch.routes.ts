import { Router, type RequestHandler } from "express";

import { authenticate } from "../../middleware/authenticate.js";
import { AppError } from "../../shared/errors/app-error.js";

import {
  getMyOffers,
  acceptOffer,
  rejectOffer
} from "./dispatch.service.js";

import {
  pickupBatch,
  deliverBatchOrder
} from "./delivery-lifecycle.service.js";

const router = Router();

const requireRider: RequestHandler = (req, _res, next) => {
  if (!req.auth || req.auth.role !== "RIDER") {
    return next(
      new AppError(
        403,
        "RIDER_ACCESS_REQUIRED",
        "Only authenticated riders can access dispatch endpoints."
      )
    );
  }

  next();
};

router.use(authenticate);
router.use(requireRider);

// GET /api/dispatch/offers
router.get("/offers", async (req, res) => {
  const result = await getMyOffers(req.auth!.userId);

  res.status(200).json({
    success: true,
    ...result
  });
});

// POST /api/dispatch/offers/:offerId/accept
router.post("/offers/:offerId/accept", async (req, res) => {
  const result = await acceptOffer(
    req.auth!.userId,
    req.params.offerId
  );

  res.status(200).json({
    success: true,
    message: "Delivery offer accepted.",
    ...result
  });
});

// POST /api/dispatch/offers/:offerId/reject
router.post("/offers/:offerId/reject", async (req, res) => {
  const result = await rejectOffer(
    req.auth!.userId,
    req.params.offerId
  );

  res.status(200).json({
    success: true,
    message: "Delivery offer rejected.",
    ...result
  });
});

// POST /api/dispatch/batches/:batchId/pickup
router.post("/batches/:batchId/pickup", async (req, res) => {
  const result = await pickupBatch(
    req.auth!.userId,
    req.params.batchId
  );

  res.status(200).json({
    success: true,
    message: "Batch pickup completed.",
    ...result
  });
});

// POST /api/dispatch/batches/:batchId/orders/:orderId/deliver
router.post(
  "/batches/:batchId/orders/:orderId/deliver",
  async (req, res) => {
    const result = await deliverBatchOrder(
      req.auth!.userId,
      req.params.batchId,
      req.params.orderId
    );

    res.status(200).json({
      success: true,
      message: "Order marked as delivered.",
      ...result
    });
  }
);
export default router;
