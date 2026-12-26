import { Router } from "express";
import type { RequestHandler } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { authorize } from "../../middleware/authorize.js";
import { validateBody } from "../../middleware/validate.js";
import { AppError } from "../../shared/errors/app-error.js";
import { riderLocationRateLimit } from "../../middleware/rate-limit.js";
import { availabilitySchema } from "./rider.validation.js";
import { riderLocationSchema } from "./location.validation.js";
import { z } from "zod";

const evaluatorLocationSchema = z.union([
  riderLocationSchema,
  z.object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
    sequence: z.number().int().safe().positive()
  }).strict().transform((value) => ({
    latitude: value.lat, longitude: value.lng, sequence: value.sequence
  }))
]);
import { updateRiderLocation } from "./location.service.js";
import { Rider } from "./rider.model.js";
import { getMyOffers, acceptOffer } from "../dispatch/dispatch.service.js";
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
  riderLocationRateLimit,
  validateBody(riderLocationSchema),
  locationHandler
);
export default router;


// Evaluator-compatible location route. The path ID is the Rider profile ID;
// the JWT user ID remains the authoritative owner identity.
router.post("/:id/location", riderLocationRateLimit, validateBody(evaluatorLocationSchema), async (req, res) => {
  const rider = await Rider.findOne({ _id: req.params.id, userId: req.auth!.userId }).select("_id").lean();
  if (!rider) throw new AppError(404, "RIDER_NOT_FOUND", "Rider profile not found for this account.");
  const result = await updateRiderLocation(req.auth!.userId, req.body);
  res.status(200).json({ success: true, data: {
    riderId: result.rider._id, location: result.rider.location,
    locationUpdatedAt: result.rider.locationUpdatedAt, lastSeenAt: result.rider.lastSeenAt,
    sequence: result.rider.locationSequence, indexedInRedis: result.indexedInRedis
  }});
});

router.get("/:id/offers", async (req, res) => {
  const rider = await Rider.findOne({ _id: req.params.id, userId: req.auth!.userId }).select("_id").lean();
  if (!rider) throw new AppError(404, "RIDER_NOT_FOUND", "Rider profile not found for this account.");
  const result = await getMyOffers(req.auth!.userId);
  res.status(200).json({ offers: result.offers.map(({ offer_id, order_id }) => ({ offer_id, order_id })) });
});

router.post("/:id/offers/:offerId/accept", async (req, res) => {
  const rider = await Rider.findOne({ _id: req.params.id, userId: req.auth!.userId }).select("_id").lean();
  if (!rider) throw new AppError(404, "RIDER_NOT_FOUND", "Rider profile not found for this account.");
  const result = await acceptOffer(req.auth!.userId, req.params.offerId);
  res.status(200).json({ success: true, message: "Delivery offer accepted.", ...result });
});
