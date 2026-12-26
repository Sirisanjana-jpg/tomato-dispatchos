import mongoose from "mongoose";
import { AppError } from "../../shared/errors/app-error.js";
import { Order } from "../orders/order.model.js";
import { getTrackingSnapshot } from "../tracking/tracking.service.js";
import {
  runSupportAgent,
  type SupportToolHandlers
} from "./support-ai.service.js";

const RIDER_LOCATION_FRESH_SECONDS = 60;
const PREPARATION_DELAY_THRESHOLD_MINUTES = 15;

type DelayReason =
  | "PAYMENT_PENDING"
  | "RESTAURANT_PREPARATION_NOT_UPDATED"
  | "AWAITING_DISPATCH"
  | "RIDER_OFFER_PENDING"
  | "RIDER_LOCATION_STALE"
  | "IN_TRANSIT"
  | "ORDER_DELIVERED"
  | "ORDER_CANCELLED"
  | "NO_DELAY_INDICATED";

function classifyDelay(
  snapshot: Awaited<ReturnType<typeof getTrackingSnapshot>>
): DelayReason {
  if (snapshot.status === "DELIVERED") return "ORDER_DELIVERED";
  if (snapshot.status === "CANCELLED") return "ORDER_CANCELLED";
  if (snapshot.paymentStatus !== "SUCCEEDED") return "PAYMENT_PENDING";

  if (snapshot.status === "PLACED" || snapshot.status === "ACCEPTED") {
    const elapsedMinutes =
      (Date.now() - new Date(snapshot.updatedAt).getTime()) / 60_000;

    return elapsedMinutes >= PREPARATION_DELAY_THRESHOLD_MINUTES
      ? "RESTAURANT_PREPARATION_NOT_UPDATED"
      : "NO_DELAY_INDICATED";
  }

  if (snapshot.status === "READY" && snapshot.dispatchState === "QUEUED") {
    return "AWAITING_DISPATCH";
  }

  if (snapshot.dispatchState === "OFFERING") {
    return "RIDER_OFFER_PENDING";
  }

  if (snapshot.status === "PICKED_UP") {
    const lastSeen = snapshot.rider?.lastSeenAt
      ? new Date(snapshot.rider.lastSeenAt).getTime()
      : 0;

    return Date.now() - lastSeen > RIDER_LOCATION_FRESH_SECONDS * 1000
      ? "RIDER_LOCATION_STALE"
      : "IN_TRANSIT";
  }

  if (snapshot.rider) {
    const lastSeen = snapshot.rider.lastSeenAt
      ? new Date(snapshot.rider.lastSeenAt).getTime()
      : 0;

    if (Date.now() - lastSeen > RIDER_LOCATION_FRESH_SECONDS * 1000) {
      return "RIDER_LOCATION_STALE";
    }
  }

  return "NO_DELAY_INDICATED";
}

function describeDelay(reason: DelayReason, elapsedMinutes: number): string {
  switch (reason) {
    case "PAYMENT_PENDING":
      return "Payment has not been confirmed, so the order has not entered the normal fulfilment flow.";
    case "RESTAURANT_PREPARATION_NOT_UPDATED":
      return `The restaurant has not sent a newer order-status update for approximately ${Math.floor(elapsedMinutes)} minutes. The system cannot determine the physical cause from the available data.`;
    case "AWAITING_DISPATCH":
      return "The order is marked READY but remains queued for rider assignment. No rider assignment is currently recorded.";
    case "RIDER_OFFER_PENDING":
      return "A rider offer is pending. The system has not yet recorded an accepted assignment.";
    case "RIDER_LOCATION_STALE":
      return "The latest rider location is older than the 60-second freshness window, so a reliable live ETA is unavailable.";
    case "IN_TRANSIT":
      return "The order is marked PICKED_UP and the rider has a recent location update.";
    case "ORDER_DELIVERED":
      return "The order is marked DELIVERED in the order record.";
    case "ORDER_CANCELLED":
      return "The order is marked CANCELLED in the order record.";
    case "NO_DELAY_INDICATED":
      return "The latest persisted order state does not currently show a specific delay condition.";
  }
}

export async function askOrderSupport(input: {
  customerId: string;
  orderId: string;
  question: string;
}) {
  if (!mongoose.Types.ObjectId.isValid(input.orderId)) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found.");
  }

  // Never trust an order ID without checking its authenticated owner.
  const order = await Order.findOne({
    _id: input.orderId,
    customerId: input.customerId
  }).lean();

  if (!order) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found.");
  }

  const snapshot = await getTrackingSnapshot(
    input.customerId,
    input.orderId
  );

  const reason = classifyDelay(snapshot);
  const elapsedMinutes =
    (Date.now() - new Date(order.updatedAt).getTime()) / 60_000;

  const normalizedQuestion = input.question.toLowerCase();
  const asksLocation = /where|location|track|rider|eta|arriv/.test(
    normalizedQuestion
  );

  const delayExplanation = describeDelay(reason, elapsedMinutes);

  let fallbackAnswer: string;

  if (asksLocation) {
    if (
      snapshot.status === "DELIVERED" ||
      snapshot.status === "CANCELLED"
    ) {
      fallbackAnswer = `Your order is ${snapshot.status.toLowerCase()}. ${delayExplanation}`;
    } else if (!snapshot.rider) {
      fallbackAnswer = `Your order is ${snapshot.status.toLowerCase().replaceAll("_", " ")}. A rider has not been assigned yet. ${delayExplanation}`;
    } else {
      const location = snapshot.rider.location;
      const locationTime = snapshot.rider.locationUpdatedAt;

      const isFresh =
        snapshot.rider.lastSeenAt !== null &&
        Date.now() -
          new Date(snapshot.rider.lastSeenAt).getTime() <=
          RIDER_LOCATION_FRESH_SECONDS * 1000;

      fallbackAnswer =
        isFresh && location.lat !== null && location.lng !== null
          ? `Your order is ${snapshot.status.toLowerCase().replaceAll("_", " ")}. The latest persisted rider location is latitude ${location.lat}, longitude ${location.lng}. The current estimated arrival time is ${snapshot.etaMinutes === null ? "unavailable" : `${snapshot.etaMinutes} minutes`}.`
          : `Your order is ${snapshot.status.toLowerCase().replaceAll("_", " ")}. The last rider location update was ${locationTime ? new Date(locationTime).toISOString() : "not recorded"} and is not fresh enough to provide a reliable live location or ETA.`;
    }
  } else {
    fallbackAnswer = `Your order is ${snapshot.status.toLowerCase().replaceAll("_", " ")}. ${delayExplanation}`;
  }

  // These closures are bound to the already-authorized order.
  // The model cannot supply or change customer IDs or order IDs.
  const handlers: SupportToolHandlers = {
    get_customer_order: async () => ({
      status: snapshot.status,
      paymentStatus: snapshot.paymentStatus,
      createdAt: snapshot.createdAt,
      updatedAt: snapshot.updatedAt
    }),

    get_tracking_snapshot: async () => {
      const locationFresh =
        snapshot.rider?.lastSeenAt !== null &&
        snapshot.rider?.lastSeenAt !== undefined &&
        Date.now() -
          new Date(snapshot.rider.lastSeenAt).getTime() <=
          RIDER_LOCATION_FRESH_SECONDS * 1000;

      return {
        status: snapshot.status,
        dispatchState: snapshot.dispatchState,
        riderAssigned: Boolean(snapshot.rider),
        riderStatus: snapshot.rider?.status ?? null,
        locationAvailable:
          Boolean(snapshot.rider) &&
          snapshot.rider!.location.lat !== null &&
          snapshot.rider!.location.lng !== null,
        locationFresh,
        locationUpdatedAt: snapshot.rider?.locationUpdatedAt ?? null,
        etaMinutes: snapshot.etaMinutes
      };
    },

    classify_delay: async () => ({
      reason,
      explanation: delayExplanation
    })
  };

  const agent = await runSupportAgent({
    question: input.question,
    fallbackAnswer,
    handlers
  });

  return {
    orderId: snapshot.orderId,
    answer: agent.answer,
    orderStatus: snapshot.status,
    paymentStatus: snapshot.paymentStatus,
    dispatchState: snapshot.dispatchState,
    etaMinutes: snapshot.etaMinutes,
    delayReason: reason,
    rider: snapshot.rider,
    dataAsOf: new Date().toISOString(),
    assistantMode: agent.mode,
    fallbackReason: agent.fallbackReason ?? null,
    toolsUsed: agent.toolsUsed
  };
}
