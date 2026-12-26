import mongoose from "mongoose";

import { env } from "../../config/env.js";

import { Order } from "../orders/order.model.js";
import { Rider } from "../riders/rider.model.js";
import { DeliveryBatch } from "../dispatch/delivery-batch.model.js";
import { AppError } from "../../shared/errors/app-error.js";

const AVERAGE_SPEED_KMH = 25;
const STOP_OVERHEAD_MINUTES = 2;

function distanceKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const toRadians = (degrees: number) => degrees * Math.PI / 180;
  const earthRadiusKm = 6371;

  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) ** 2;

  return 2 * earthRadiusKm * Math.atan2(
    Math.sqrt(a),
    Math.sqrt(1 - a)
  );
}

export async function getTrackingSnapshot(
  customerId: string,
  orderId: string
) {
  if (!mongoose.Types.ObjectId.isValid(orderId)) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found.");
  }

  const order = await Order.findOne({
    _id: orderId,
    customerId
  });

  if (!order) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found.");
  }

  let rider: {
    status: string;
    location: { lat: number | null; lng: number | null };
    locationUpdatedAt: Date | null;
    lastSeenAt: Date | null;
  } | null = null;

  let etaMinutes: number | null = null;
  let batchSequence: number | null = null;
  let batchSize = 0;

  if (order.riderId) {
    const riderDocument = await Rider.findById(order.riderId).select(
      "status location locationUpdatedAt lastSeenAt"
    );

    if (riderDocument) {
      rider = {
        status: riderDocument.status,
        location: {
          lat: riderDocument.location?.lat ?? null,
          lng: riderDocument.location?.lng ?? null
        },
        locationUpdatedAt: riderDocument.locationUpdatedAt ?? null,
        lastSeenAt: riderDocument.lastSeenAt ?? null
      };

      const riderLat = riderDocument.location?.lat ?? null;
      const riderLng = riderDocument.location?.lng ?? null;

      const freshnessCutoff =
        Date.now() - env.RIDER_OFFLINE_SECONDS * 1000;

      const hasFreshRiderLocation =
        riderDocument.lastSeenAt !== null &&
        riderDocument.lastSeenAt !== undefined &&
        riderDocument.locationUpdatedAt !== null &&
        riderDocument.locationUpdatedAt !== undefined &&
        riderDocument.lastSeenAt.getTime() >= freshnessCutoff &&
        riderDocument.locationUpdatedAt.getTime() >= freshnessCutoff;

      if (
        hasFreshRiderLocation &&
        riderLat !== null &&
        riderLng !== null &&
        order.deliveryLocation
      ) {
        let totalDistanceKm = 0;
        let previousLat = riderLat;
        let previousLng = riderLng;
        let earlierStops = 0;

        if (order.batchId) {
          const batch = await DeliveryBatch.findById(order.batchId);

          if (batch) {
            const targetMember = batch.orders.find(
              member => member.orderId.toString() === order._id.toString()
            );

            if (targetMember) {
              batchSequence = targetMember.sequence;

              const activeMembers = batch.orders.filter(
                member =>
                  member.status !== "DELIVERED" &&
                  member.status !== "REMOVED"
              );

              batchSize = activeMembers.length;

              const earlierMembers = activeMembers
                .filter(member => member.sequence < targetMember.sequence)
                .sort((a, b) => a.sequence - b.sequence);

              const earlierOrders = await Order.find({
                _id: {
                  $in: earlierMembers.map(member => member.orderId)
                }
              }).select("deliveryLocation status");

              for (const earlierOrder of earlierOrders) {
                if (
                  earlierOrder.status === "DELIVERED" ||
                  earlierOrder.status === "CANCELLED"
                ) {
                  continue;
                }

                const location = earlierOrder.deliveryLocation;
                if (!location) continue;

                totalDistanceKm += distanceKm(
                  previousLat,
                  previousLng,
                  location.lat,
                  location.lng
                );

                previousLat = location.lat;
                previousLng = location.lng;
                earlierStops += 1;
              }
            }
          }
        }

        totalDistanceKm += distanceKm(
          previousLat,
          previousLng,
          order.deliveryLocation.lat,
          order.deliveryLocation.lng
        );

        etaMinutes = Math.max(
          1,
          Math.ceil(
            (totalDistanceKm / AVERAGE_SPEED_KMH) * 60 +
              earlierStops * STOP_OVERHEAD_MINUTES
          )
        );
      }
    }
  }

  return {
    orderId: order._id.toString(),
    status: order.status,
    paymentStatus: order.paymentStatus,
    dispatchState: order.dispatchState,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    rider: rider
      ? {
          status: rider.status,
          location: rider.location,
          locationUpdatedAt: rider.locationUpdatedAt,
          lastSeenAt: rider.lastSeenAt
        }
      : null,
    etaMinutes,
    batch: order.batchId
      ? {
          batchId: order.batchId.toString(),
          sequence: batchSequence,
          activeOrderCount: batchSize
        }
      : null
  };
}
