import { Router } from "express";
import type { RequestHandler } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import { validateBody } from "../../middleware/validate.js";
import { AppError } from "../../shared/errors/app-error.js";
import { availabilitySchema } from "./rider.validation.js";
import { riderLocationSchema } from "./location.validation.js";
import { updateRiderLocation } from "./location.service.js";
import {
  createRiderProfile,
  getRiderProfile,
  updateRiderAvailability
} from "./rider.service.js";

const router = Router();

const createProfileHandler: RequestHandler = async (req, res) => {
  if (!req.auth) {
    throw new AppError(401, "AUTHENTICATION_REQUIRED", "Authentication required.");
  }

  const rider = await createRiderProfile(req.auth.userId);

  res.status(201).json({
    success: true,
    data: {
      id: rider._id,
      status: rider.status,
      capacity: rider.capacity,
      activeLoad: rider.activeLoad
    }
  });
};

const getProfileHandler: RequestHandler = async (req, res) => {
  if (!req.auth) {
    throw new AppError(401, "AUTHENTICATION_REQUIRED", "Authentication required.");
  }

  const rider = await getRiderProfile(req.auth.userId);

  res.status(200).json({
    success: true,
    data: {
      id: rider._id,
      status: rider.status,
      capacity: rider.capacity,
      activeLoad: rider.activeLoad,
      location: rider.location,
      locationUpdatedAt: rider.locationUpdatedAt,
      lastSeenAt: rider.lastSeenAt
    }
  });
};

const availabilityHandler: RequestHandler = async (req, res) => {
  if (!req.auth) {
    throw new AppError(401, "AUTHENTICATION_REQUIRED", "Authentication required.");
  }

  const rider = await updateRiderAvailability(
    req.auth.userId,
    req.body.online
  );

  res.status(200).json({
    success: true,
    data: {
      id: rider._id,
      status: rider.status,
      capacity: rider.capacity,
      activeLoad: rider.activeLoad
    }
  });
};
const locationHandler: RequestHandler = async (req, res) => {
  if (!req.auth) {
    throw new AppError(
      401,
      "AUTHENTICATION_REQUIRED",
      "Authentication required."
    );
  }

  const result = await updateRiderLocation(
    req.auth.userId,
    req.body
  );

  res.status(200).json({
    success: true,
    data: {
      riderId: result.rider._id,
      location: result.rider.location,
      locationUpdatedAt: result.rider.locationUpdatedAt,
      lastSeenAt: result.rider.lastSeenAt,
      sequence: result.rider.locationSequence,
      indexedInRedis: result.indexedInRedis
    }
  });
};
router.use(authenticate, authorize("RIDER"));

router.post("/me", createProfileHandler);
router.get("/me", getProfileHandler);
router.patch(
  "/me/availability",
  validateBody(availabilitySchema),
  availabilityHandler
);
router.patch(
  "/me/location",
  validateBody(riderLocationSchema),
  locationHandler
);
export default router;
'@ | Set-Content -Encoding utf8 .\src\modules\riders\rider.routes.ts'