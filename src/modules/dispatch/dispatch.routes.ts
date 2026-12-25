import { Router, type RequestHandler } from "express";

import { authenticate } from "../../middleware/authenticate.js";
import { AppError } from "../../shared/errors/app-error.js";

import {
  getMyOffers,
  acceptOffer,
  rejectOffer
} from "./dispatch.service.js";

const router = Router();

const requireRider: RequestHandler = (req, _res, next) => {
  if (!req.auth || req.auth.role !== "RIDER") {
    return next(
      new AppError(
        403,
        "RIDER_ACCESS_REQUIRED",
        "Only authenticated riders can access dispatch offers."
      )
    );
  }

  next();
};

// Every dispatch endpoint requires authentication.
router.use(authenticate);
router.use(requireRider);

// GET /api/dispatch/offers
router.get("/offers", async (req, res) => {
  const result = await getMyOffers(req.auth!.userId);

  res.status(200).json({
    success: true,
    ...(typeof result === "object" && result !== null ? result : {})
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
    ...(typeof result === "object" && result !== null ? result : {})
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
    ...(typeof result === "object" && result !== null ? result : {})
  });
});

export default router;
'@ | Set-Content -Encoding UTF8 src/modules/dispatch/dispatch.routes.ts'