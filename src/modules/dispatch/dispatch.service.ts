
import mongoose from "mongoose";

import { AppError } from "../../shared/errors/app-error.js";
import { env } from "../../config/env.js";

import { Order } from "../orders/order.model.js";
import { Rider } from "../riders/rider.model.js";
import { RestaurantProfile } from "../restaurants/restaurant-profile.model.js";

import { DispatchOffer } from "./dispatch-offer.model.js";
import { findNearbyRiders } from "./candidate.service.js";
import { randomUUID } from "node:crypto";
import { DeliveryBatch } from "./delivery-batch.model.js";
import { OutboxEvent } from "../../infrastructure/events/outbox-event.model.js";

const MAX_BATCH_ORDERS = 2;
const BATCH_COMPATIBILITY_RADIUS_KM = 1;

type Coordinates = {
  lat: number;
  lng: number;
};

class DispatchAttemptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DispatchAttemptError";
  }
}

function distanceKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const radians = (value: number) => (value * Math.PI) / 180;

  const dLat = radians(lat2 - lat1);
  const dLng = radians(lng2 - lng1);

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(lat1)) *
      Math.cos(radians(lat2)) *
      Math.sin(dLng / 2) ** 2;

  return (
    6371 *
    2 *
    Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
  );
}

function hasValidCoordinates(
  location: unknown
): location is Coordinates {
  if (
    location === null ||
    typeof location !== "object"
  ) {
    return false;
  }

  const value = location as Record<string, unknown>;

  return (
    typeof value.lat === "number" &&
    Number.isFinite(value.lat) &&
    value.lat >= -90 &&
    value.lat <= 90 &&
    typeof value.lng === "number" &&
    Number.isFinite(value.lng) &&
    value.lng >= -180 &&
    value.lng <= 180
  );
}

function validateObjectId(
  value: string,
  field: string
): mongoose.Types.ObjectId {
  if (!mongoose.Types.ObjectId.isValid(value)) {
    throw new AppError(
      400,
      "INVALID_ID",
      `Invalid ${field}.`
    );
  }

  return new mongoose.Types.ObjectId(value);
}

export async function createDispatchOffer(
  orderId: string,
  expectedDispatchVersion?: number
) {
  const primaryId = validateObjectId(orderId, "order ID");

  if (
    expectedDispatchVersion !== undefined &&
    (!Number.isSafeInteger(expectedDispatchVersion) ||
      expectedDispatchVersion < 0)
  ) {
    throw new AppError(
      400,
      "INVALID_DISPATCH_VERSION",
      "Dispatch version must be a non-negative integer."
    );
  }

  const primaryResult = await Order.findById(primaryId).lean();

  if (!primaryResult) {
    throw new AppError(
      404,
      "ORDER_NOT_FOUND",
      "Order not found."
    );
  }

  // Stable non-null reference for transaction callbacks.
  const primaryOrder = primaryResult;

  if (
    primaryOrder.status !== "READY" ||
    primaryOrder.paymentStatus !== "SUCCEEDED" ||
    primaryOrder.dispatchState !== "QUEUED"
  ) {
    return {
      created: false,
      reason: "ORDER_NOT_DISPATCHABLE"
    };
  }

  if (
    expectedDispatchVersion !== undefined &&
    primaryOrder.dispatchVersion !== expectedDispatchVersion
  ) {
    return {
      created: false,
      reason: "STALE_DISPATCH_EVENT"
    };
  }

  const restaurantResult = await RestaurantProfile.findOne({
    userId: primaryOrder.restaurantId,
    isActive: true
  }).lean();

  if (!restaurantResult) {
    throw new AppError(
      409,
      "RESTAURANT_PROFILE_UNAVAILABLE",
      "Restaurant location is unavailable for dispatch."
    );
  }

  const restaurant = restaurantResult;

  if (!hasValidCoordinates(primaryOrder.deliveryLocation)) {
    throw new AppError(
      409,
      "INVALID_DELIVERY_LOCATION",
      "Primary order has no valid delivery location."
    );
  }

  const primaryLocation: Coordinates = {
    lat: primaryOrder.deliveryLocation.lat,
    lng: primaryOrder.deliveryLocation.lng
  };

  if (!hasValidCoordinates(restaurant.location)) {
    throw new AppError(
      409,
      "RESTAURANT_PROFILE_UNAVAILABLE",
      "Restaurant location is unavailable for dispatch."
    );
  }

  const restaurantLocation: Coordinates = {
    lat: restaurant.location.lat,
    lng: restaurant.location.lng
  };

  const candidates = await findNearbyRiders({
    latitude: restaurantLocation.lat,
    longitude: restaurantLocation.lng,
    requiredSlots: 1
  });

  if (candidates.length === 0) {
    return {
      created: false,
      reason: "NO_AVAILABLE_RIDER"
    };
  }

  const queuedOrders = await Order.find({
    restaurantId: primaryOrder.restaurantId,
    status: "READY",
    paymentStatus: "SUCCEEDED",
    dispatchState: "QUEUED"
  })
    .sort({ createdAt: 1, _id: 1 })
    .limit(100)
    .lean();

  // Demand-aware dispatch metadata. The nearest eligible rider remains first;
  // surge only expresses queue pressure and does not widen the configured radius.
  const demandRatio = queuedOrders.length / Math.max(candidates.length, 1);
  const surgeMultiplier = Math.min(
    2,
    Math.round((1 + Math.max(0, demandRatio - 1) * 0.25) * 100) / 100
  );

  const compatibleOrders = queuedOrders.filter((order) => {
    const orderLocation: unknown = order.deliveryLocation;

    if (!hasValidCoordinates(orderLocation)) {
      return false;
    }

    return (
      distanceKm(
        primaryLocation.lat,
        primaryLocation.lng,
        orderLocation.lat,
        orderLocation.lng
      ) <= BATCH_COMPATIBILITY_RADIUS_KM
    );
  });

  const primaryIsCompatible = compatibleOrders.some(
    (order) => order._id.toString() === primaryId.toString()
  );

  if (!primaryIsCompatible) {
    compatibleOrders.unshift(primaryOrder);
  }

  const now = new Date();

  const cutoff = new Date(
    now.getTime() - env.RIDER_OFFLINE_SECONDS * 1000
  );

  for (const candidate of candidates) {
    const batchLimit = Math.min(
      candidate.availableSlots,
      candidate.capacity,
      MAX_BATCH_ORDERS
    );

    if (batchLimit < 1) {
      continue;
    }

    const batchOrders = [
      primaryOrder,
      ...compatibleOrders.filter(
        (order) => order._id.toString() !== primaryId.toString()
      )
    ].slice(0, batchLimit);

    const orderIds = batchOrders.map((order) => order._id);
    const riderObjectId = new mongoose.Types.ObjectId(
      candidate.riderId
    );

    const offerId = new mongoose.Types.ObjectId();
    const session = await mongoose.startSession();

    try {
      let result:
        | {
            created: true;
            offerId: string;
            orderIds: string[];
          }
        | null = null;

      await session.withTransaction(async () => {
        const currentPrimary = await Order.findOne({
          _id: primaryId,
          status: "READY",
          paymentStatus: "SUCCEEDED",
          dispatchState: "QUEUED",
          ...(expectedDispatchVersion !== undefined
            ? { dispatchVersion: expectedDispatchVersion }
            : {})
        }).session(session);

        if (!currentPrimary) {
          return;
        }

        // MongoDB is authoritative for capacity reservation.
        const riderUpdate = await Rider.updateOne(
          {
            _id: riderObjectId,
            status: { $in: ["AVAILABLE", "BUSY"] },
            lastSeenAt: { $gte: cutoff },
            locationUpdatedAt: { $gte: cutoff },
            $expr: {
              $lte: [
                {
                  $add: [
                    { $ifNull: ["$activeLoad", 0] },
                    { $ifNull: ["$reservedLoad", 0] },
                    orderIds.length
                  ]
                },
                "$capacity"
              ]
            }
          },
          {
            $inc: {
              reservedLoad: orderIds.length
            }
          },
          { session }
        );

        if (riderUpdate.modifiedCount !== 1) {
          throw new DispatchAttemptError(
            "RIDER_RESERVATION_FAILED"
          );
        }

        // Create a fresh document if MongoDB retries this callback.
        const offer = new DispatchOffer({
          _id: offerId,
          orderId: primaryId,
          orderIds,
          orderVersions: batchOrders.map((order) => ({
            orderId: order._id,
            dispatchVersion: order.dispatchVersion
          })),
          riderId: riderObjectId,
          dispatchVersion: currentPrimary.dispatchVersion,
          surgeMultiplier,
          status: "OFFERED",
          expiresAt: new Date(
            now.getTime() +
              env.OFFER_TIMEOUT_SECONDS * 1000
          )
        });

        await offer.save({ session });

        // Claim each order with its own dispatch version.
        for (const order of batchOrders) {
          const claimed = await Order.updateOne(
            {
              _id: order._id,
              restaurantId: primaryOrder.restaurantId,
              status: "READY",
              paymentStatus: "SUCCEEDED",
              dispatchState: "QUEUED",
              dispatchVersion: order.dispatchVersion
            },
            {
              $set: {
                dispatchState: "OFFERING",
                dispatchOfferId: offerId
              }
            },
            { session }
          );

          if (claimed.modifiedCount !== 1) {
            throw new DispatchAttemptError(
              "ORDER_CLAIM_FAILED"
            );
          }
        }

        result = {
          created: true,
          offerId: offerId.toString(),
          orderIds: orderIds.map((id) => id.toString())
        };
      });

      if (result) {
        return result;
      }
    } catch (error: unknown) {
      if (
        error instanceof DispatchAttemptError &&
        (
          error.message === "RIDER_RESERVATION_FAILED" ||
          error.message === "ORDER_CLAIM_FAILED"
        )
      ) {
        continue;
      }

      throw error;
    } finally {
      await session.endSession();
    }
  }

  return {
    created: false,
    reason: "NO_RIDER_OR_ORDER_CLAIM_AVAILABLE"
  };
}

export async function getMyOffers(userId: string) {
  const userObjectId = validateObjectId(userId, "user ID");

  const rider = await Rider.findOne({
    userId: userObjectId
  }).lean();

  if (!rider) {
    throw new AppError(
      404,
      "RIDER_PROFILE_NOT_FOUND",
      "Rider profile not found."
    );
  }

  const offers = await DispatchOffer.find({
    riderId: rider._id,
    status: "OFFERED",
    expiresAt: { $gt: new Date() }
  })
    .sort({ createdAt: 1 })
    .lean();

  return {
    offers: offers.map((offer) => ({
      offer_id: offer._id.toString(),
      order_id: offer.orderId.toString(),
      order_ids: offer.orderIds.map((id) => id.toString()),
      expires_at: offer.expiresAt,
      surge_multiplier: offer.surgeMultiplier
    }))
  };
}
type AcceptOfferResult = {
  accepted: true;
  batchId: string;
  orderIds: string[];
};

export async function acceptOffer(
  userId: string,
  offerId: string
): Promise<AcceptOfferResult> {
  const userObjectId = validateObjectId(userId, "user ID");
  const offerObjectId = validateObjectId(offerId, "offer ID");
  const now = new Date();

  const riderProfile = await Rider.findOne({
    userId: userObjectId
  }).lean();

  if (!riderProfile) {
    throw new AppError(
      404,
      "RIDER_PROFILE_NOT_FOUND",
      "Rider profile not found."
    );
  }

  const session = await mongoose.startSession();
  const batchId = new mongoose.Types.ObjectId();

  try {
    let result: AcceptOfferResult | null = null;

    await session.withTransaction(async () => {
      const offer = await DispatchOffer.findOne({
        _id: offerObjectId,
        riderId: riderProfile._id,
        status: "OFFERED",
        expiresAt: { $gt: now }
      }).session(session);

      if (!offer) {
        throw new AppError(
          409,
          "OFFER_UNAVAILABLE",
          "Offer is expired, already answered, or does not belong to this rider."
        );
      }

      const orderCount = offer.orderIds.length;

      if (orderCount < 1 || orderCount > MAX_BATCH_ORDERS) {
        throw new AppError(
          409,
          "INVALID_OFFER_BATCH",
          "Offer contains an invalid number of orders."
        );
      }

      const orders = await Order.find({
        _id: { $in: offer.orderIds }
      }).session(session);

      if (orders.length !== orderCount) {
        throw new AppError(
          409,
          "OFFER_ORDERS_MISSING",
          "One or more offered orders no longer exist."
        );
      }

      const versions = new Map(
        offer.orderVersions.map((entry) => [
          entry.orderId.toString(),
          entry.dispatchVersion
        ])
      );

      for (const order of orders) {
        const expectedVersion = versions.get(order._id.toString());

        if (
          order.status !== "READY" ||
          order.paymentStatus !== "SUCCEEDED" ||
          order.dispatchState !== "OFFERING" ||
          order.dispatchOfferId?.toString() !== offer._id.toString() ||
          expectedVersion === undefined ||
          order.dispatchVersion !== expectedVersion
        ) {
          throw new AppError(
            409,
            "OFFER_ORDER_STALE",
            "An order in this offer is no longer eligible for assignment."
          );
        }
      }

      const rider = await Rider.findById(
        riderProfile._id
      ).session(session);

      if (!rider) {
        throw new AppError(
          404,
          "RIDER_PROFILE_NOT_FOUND",
          "Rider profile no longer exists."
        );
      }

      const activeLoad = rider.activeLoad ?? 0;
      const reservedLoad = rider.reservedLoad ?? 0;
      const cutoff = new Date(
  now.getTime() - env.RIDER_OFFLINE_SECONDS * 1000
);

if (
  !["AVAILABLE", "BUSY"].includes(rider.status) ||
  !rider.lastSeenAt ||
  rider.lastSeenAt < cutoff ||
  !rider.locationUpdatedAt ||
  rider.locationUpdatedAt < cutoff ||
  !hasValidCoordinates(rider.location)
) {
  throw new AppError(
    409,
    "RIDER_NOT_AVAILABLE",
    "Rider is offline, suspended, or has stale presence/location."
  );
}
      if (
        reservedLoad < orderCount ||
        activeLoad + reservedLoad > rider.capacity
      ) {
        throw new AppError(
          409,
          "RIDER_CAPACITY_RESERVATION_INVALID",
          "The rider's reserved capacity is inconsistent."
        );
      }

      const acceptedOffer = await DispatchOffer.updateOne(
        {
          _id: offer._id,
          riderId: rider._id,
          status: "OFFERED",
          expiresAt: { $gt: now }
        },
        {
          $set: {
            status: "ACCEPTED",
            respondedAt: now
          }
        },
        { session }
      );

      if (acceptedOffer.modifiedCount !== 1) {
        throw new AppError(
          409,
          "OFFER_ALREADY_ANSWERED",
          "This offer has already been answered."
        );
      }

      const nextActiveLoad = activeLoad + orderCount;
      const nextReservedLoad = reservedLoad - orderCount;

      const riderUpdate = await Rider.updateOne(
  {
    _id: rider._id,
    status: { $in: ["AVAILABLE", "BUSY"] },
    lastSeenAt: { $gte: cutoff },
    locationUpdatedAt: { $gte: cutoff },
    activeLoad,
    reservedLoad: { $gte: orderCount },
    $expr: {
      $and: [
        {
          $eq: [
            { $ifNull: ["$reservedLoad", 0] },
            reservedLoad
          ]
        },
        {
          $lte: [
            {
              $add: [
                "$activeLoad",
                "$reservedLoad"
              ]
            },
            "$capacity"
          ]
        }
      ]
    }
  },
  {
    $inc: {
      reservedLoad: -orderCount,
      activeLoad: orderCount
    },
    $set: {
      status:
        nextActiveLoad + nextReservedLoad >= rider.capacity
          ? "BUSY"
          : "AVAILABLE"
    }
  },
  { session }
);

      if (riderUpdate.modifiedCount !== 1) {
        throw new AppError(
          409,
          "RIDER_RESERVATION_CHANGED",
          "Rider capacity reservation changed during acceptance."
        );
      }

      const sortedOrders = [...orders].sort((a, b) => {
        const aIndex = offer.orderIds.findIndex(
          (id) => id.toString() === a._id.toString()
        );
        const bIndex = offer.orderIds.findIndex(
          (id) => id.toString() === b._id.toString()
        );
        return aIndex - bIndex;
      });

      const batch = new DeliveryBatch({
        _id: batchId,
        restaurantId: sortedOrders[0]!.restaurantId,
        riderId: rider._id,
        maxOrders: Math.min(rider.capacity, MAX_BATCH_ORDERS),
        status: "ASSIGNED",
        routeVersion: 0,
        orders: sortedOrders.map((order, index) => ({
          orderId: order._id,
          sequence: index + 1,
          status: "ASSIGNED",
          addedAt: now
        }))
      });

      await batch.save({ session });

      for (const order of sortedOrders) {
        const expectedVersion = versions.get(order._id.toString());

        if (
          typeof expectedVersion !== "number" ||
          !Number.isSafeInteger(expectedVersion) ||
          expectedVersion < 0
        ) {
          throw new AppError(
            409,
            "INVALID_DISPATCH_VERSION",
            "Order dispatch version is invalid"
          );
        }

        const assigned = await Order.updateOne(
          {
            _id: order._id,
            status: "READY",
            paymentStatus: "SUCCEEDED",
            dispatchState: "OFFERING",
            dispatchOfferId: offer._id,
            dispatchVersion: expectedVersion
          },
          {
            $set: {
              riderId: rider._id,
              batchId: batch._id,
              dispatchState: "ASSIGNED",
              dispatchOfferId: null
            }
          },
          { session }
        );

        if (assigned.modifiedCount !== 1) {
          throw new AppError(
            409,
            "ORDER_ASSIGNMENT_CONFLICT",
            "An order changed while the batch was being assigned."
          );
        }
      }

      result = {
        accepted: true,
        batchId: batchId.toString(),
        orderIds: sortedOrders.map((order) => order._id.toString())
      };
    });

    if (!result) {
      throw new AppError(
        409,
        "OFFER_ACCEPTANCE_FAILED",
        "The offer could not be accepted."
      );
    }

    return result;
  } finally {
    await session.endSession();
  }
}
type RejectOfferResult = {
  rejected: true;
  requeuedOrderIds: string[];
};

export async function rejectOffer(
  userId: string,
  offerId: string
): Promise<RejectOfferResult> {
  const userObjectId = validateObjectId(userId, "user ID");
  const offerObjectId = validateObjectId(offerId, "offer ID");
  const now = new Date();

  const riderProfile = await Rider.findOne({
    userId: userObjectId
  }).lean();

  if (!riderProfile) {
    throw new AppError(
      404,
      "RIDER_PROFILE_NOT_FOUND",
      "Rider profile not found."
    );
  }

  const session = await mongoose.startSession();

  try {
    let result: RejectOfferResult | null = null;

    await session.withTransaction(async () => {
      const offer = await DispatchOffer.findOne({
        _id: offerObjectId,
        riderId: riderProfile._id,
        status: "OFFERED",
        expiresAt: { $gt: now }
      }).session(session);

      if (!offer) {
        throw new AppError(
          409,
          "OFFER_UNAVAILABLE",
          "Offer is expired, already answered, or does not belong to this rider."
        );
      }

      const orderCount = offer.orderIds.length;

      if (orderCount < 1 || orderCount > MAX_BATCH_ORDERS) {
        throw new AppError(
          409,
          "INVALID_OFFER_BATCH",
          "Offer contains an invalid number of orders."
        );
      }

      const rider = await Rider.findById(
        riderProfile._id
      ).session(session);

      if (!rider || (rider.reservedLoad ?? 0) < orderCount) {
        throw new AppError(
          409,
          "RIDER_RESERVATION_INVALID",
          "The rider's reserved capacity cannot be released safely."
        );
      }

      const rejected = await DispatchOffer.updateOne(
        {
          _id: offer._id,
          riderId: rider._id,
          status: "OFFERED",
          expiresAt: { $gt: now }
        },
        {
          $set: {
            status: "REJECTED",
            respondedAt: now
          }
        },
        { session }
      );

      if (rejected.modifiedCount !== 1) {
        throw new AppError(
          409,
          "OFFER_ALREADY_ANSWERED",
          "This offer has already been answered."
        );
      }

      const remainingReservedLoad =
        (rider.reservedLoad ?? 0) - orderCount;

      const remainingTotalLoad =
        (rider.activeLoad ?? 0) + remainingReservedLoad;

      const riderUpdate = await Rider.updateOne(
        {
          _id: rider._id,
          reservedLoad: { $gte: orderCount }
        },
        {
          $inc: {
            reservedLoad: -orderCount
          },
          $set: {
            status:
  rider.status === "OFFLINE" || rider.status === "SUSPENDED"
    ? rider.status
    : remainingTotalLoad >= rider.capacity
      ? "BUSY"
      : "AVAILABLE"
          }
        },
        { session }
      );

      if (riderUpdate.modifiedCount !== 1) {
        throw new AppError(
          409,
          "RIDER_RESERVATION_CHANGED",
          "Rider reservation changed during rejection."
        );
      }

      const requeuedOrderIds: string[] = [];

     for (const entry of offer.orderVersions) {
  const orderId = entry.orderId;
  const currentVersion = entry.dispatchVersion;

  if (
    !Number.isSafeInteger(currentVersion) ||
    currentVersion < 0
  ) {
    throw new AppError(
      409,
      "INVALID_OFFER_ORDER_VERSION",
      "Offer contains an invalid order dispatch version."
    );
  }

  const nextVersion = currentVersion + 1;

  const requeued = await Order.findOneAndUpdate(
    {
      _id: orderId,
      status: "READY",
      paymentStatus: "SUCCEEDED",
      dispatchState: "OFFERING",
      dispatchOfferId: offer._id,
      dispatchVersion: currentVersion
    },
          {
            $set: {
              dispatchState: "QUEUED",
              dispatchOfferId: null
            },
            $inc: {
              dispatchVersion: 1
            }
          },
          {
            returnDocument: "after",
            session
          }
        );

        // Cancelled or otherwise changed orders are not requeued.
        if (!requeued) {
          continue;
        }

        await OutboxEvent.create(
          [
            {
              eventId: randomUUID(),
              aggregateType: "ORDER",
              aggregateId: requeued._id,
              eventType: "ORDER_READY",
              payload: {
                orderId: requeued._id.toString(),
                dispatchVersion: nextVersion
              },
              status: "PENDING",
              attemptCount: 0,
              availableAt: now
            }
          ],
          { session }
        );

        requeuedOrderIds.push(requeued._id.toString());
      }

      result = {
        rejected: true,
        requeuedOrderIds
      };
    });

    if (!result) {
      throw new AppError(
        409,
        "OFFER_REJECTION_FAILED",
        "The offer could not be rejected."
      );
    }

    return result;
  } finally {
    await session.endSession();
  }
}
