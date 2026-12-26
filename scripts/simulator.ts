import "dotenv/config";
import mongoose from "mongoose";
import { createHmac, randomUUID } from "node:crypto";
import { env } from "../src/config/env.js";
import { MenuItem } from "../src/modules/orders/menu-item.model.js";
import { Order } from "../src/modules/orders/order.model.js";
import { Rider } from "../src/modules/riders/rider.model.js";
import { DispatchOffer } from "../src/modules/dispatch/dispatch-offer.model.js";

const API = process.env.SIMULATOR_API_URL ?? `http://127.0.0.1:${env.PORT}`;
const TARGET_ORDERS = 200;
const TARGET_RIDERS = 100;
const NEAR = { lat: 17.385, lng: 78.4867 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function trackUntilDelivered(orderId: string, token: string, controller: AbortController): Promise<boolean> {
  try {
    const response = await fetch(`${API}/api/orders/${orderId}/track`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal
    });
    if (!response.ok || !response.body || !(response.headers.get("content-type") ?? "").includes("text/event-stream")) return false;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let body = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      body += decoder.decode(chunk.value, { stream: true });
    }
    body += decoder.decode();
    return body.includes('"status":"DELIVERED"');
  } catch (error) {
    if (controller.signal.aborted) return false;
    throw error;
  }
}

type Actor = { id: string; token: string; capacity?: number };
type ActorsResponse = { riders: Actor[]; restaurants: Actor[]; customers: Actor[] };

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers ?? {}) }
  });
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) throw new Error(`${options.method ?? "GET"} ${path} failed (${response.status}): ${JSON.stringify(body)}`);
  return body as T;
}

async function createActors(input: { riders: number; restaurants: number; customers: number }): Promise<ActorsResponse> {
  return request<ActorsResponse>("/api/eval/actors", {
    method: "POST",
    body: JSON.stringify({ ...input, near: NEAR, rider_capacity: 2 })
  });
}

async function mapLimit<T, R>(items: T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const output = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      output[index] = await fn(items[index]!, index);
    }
  }));
  return output;
}

async function main() {
  if (env.ENABLE_EVAL_HOOKS !== "true") throw new Error("Set ENABLE_EVAL_HOOKS=true before running the simulator.");
  if (!env.PAYMENT_WEBHOOK_SECRET) throw new Error("PAYMENT_WEBHOOK_SECRET is required.");
  console.log(`Starting real-API simulator: ${TARGET_ORDERS} orders, ${TARGET_RIDERS} riders.`);

  const riders: Actor[] = [];
  const restaurants: Actor[] = [];
  const customers: Actor[] = [];
  for (let i = 0; i < TARGET_RIDERS / 50; i += 1) riders.push(...(await createActors({ riders: 50, restaurants: 0, customers: 0 })).riders);
  restaurants.push(...(await createActors({ riders: 0, restaurants: 1, customers: 0 })).restaurants);
  for (let i = 0; i < TARGET_ORDERS / 50; i += 1) customers.push(...(await createActors({ riders: 0, restaurants: 0, customers: 50 })).customers);

  const restaurant = restaurants[0];
  if (!restaurant || riders.length !== TARGET_RIDERS || customers.length !== TARGET_ORDERS) {
    throw new Error("Evaluator actor factory returned an unexpected actor count.");
  }

  let menuItemId: string;
  try {
    await mongoose.connect(env.MONGODB_URI);
    const menuItem = await MenuItem.create({
      restaurantId: restaurant.id,
      name: `Simulator Meal ${randomUUID().slice(0, 8)}`,
      description: "Simulator fixture; orders are still created through the HTTP API.",
      price: 250,
      pricePaise: 25_000,
      isAvailable: true
    });
    menuItemId = menuItem._id.toString();
  } finally {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  }

  const sequences = new Map<string, number>(riders.map((rider) => [rider.id, 1]));
  const locationErrors: string[] = [];
  let pinging = true;
  const pingRiders = async () => {
    await mapLimit(riders, 25, async (rider) => {
      const sequence = (sequences.get(rider.id) ?? 0) + 1;
      sequences.set(rider.id, sequence);
      const offset = sequence * 0.00001;
      try {
        await request(`/api/riders/${rider.id}/location`, {
          method: "POST",
          headers: { Authorization: `Bearer ${rider.token}` },
          body: JSON.stringify({ latitude: NEAR.lat + offset, longitude: NEAR.lng + offset, sequence })
        });
      } catch (error) {
        locationErrors.push(error instanceof Error ? error.message : String(error));
      }
    });
  };

  await pingRiders();
  const pingTimer = setInterval(() => { if (pinging) void pingRiders(); }, 5_000);
  const readyAt = new Map<string, number>();
  const createdOrderIds: string[] = [];
  const trackingController = new AbortController();
  let trackingStreamPromise: Promise<boolean> | null = null;
  const creationStartedAt = Date.now();

  try {
    await mapLimit(customers, 10, async (customer, index) => {
      const orderResponse = await request<{ data: { id: string; total: number } }>("/api/orders", {
        method: "POST",
        headers: { Authorization: `Bearer ${customer.token}`, "Idempotency-Key": `sim-${randomUUID()}` },
        body: JSON.stringify({
          items: [{ menuItemId, quantity: 1 }],
          deliveryLocation: { lat: NEAR.lat + (index % 10) * 0.0001, lng: NEAR.lng + (index % 10) * 0.0001 }
        })
      });
      const orderId = orderResponse.data.id;
      createdOrderIds.push(orderId);
      if (index === 0) trackingStreamPromise = trackUntilDelivered(orderId, customer.token, trackingController);

      const timestamp = Math.floor(Date.now() / 1000);
      const event = { id: `sim-payment-${randomUUID()}`, type: "payment.succeeded", data: { order_id: orderId, amount: orderResponse.data.total } };
      const rawBody = JSON.stringify(event);
      const signature = createHmac("sha256", env.PAYMENT_WEBHOOK_SECRET).update(`${timestamp}.`).update(rawBody).digest("hex");
      await request("/api/payments/webhook", {
        method: "POST",
        headers: { "X-Signature": `t=${timestamp},v1=${signature}` },
        body: rawBody
      });
      await request(`/api/orders/${orderId}/status`, {
        method: "POST", headers: { Authorization: `Bearer ${restaurant.token}` }, body: JSON.stringify({ status: "ACCEPTED" })
      });
      await request(`/api/orders/${orderId}/status`, {
        method: "POST", headers: { Authorization: `Bearer ${restaurant.token}` }, body: JSON.stringify({ status: "READY" })
      });
      readyAt.set(orderId, Date.now());
    });

    console.log(`Created and paid ${createdOrderIds.length} orders through the API in ${((Date.now() - creationStartedAt) / 1000).toFixed(1)}s.`);

    const delivered = new Set<string>();
    const assignedAt = new Map<string, number>();
    const deadline = Date.now() + 10 * 60_000;
    let pollCount = 0;
    let heldOfferId: string | null = null;
    let heldOfferStartedAt = 0;
    let lastExpiryCheckAt = 0;
    let offerExpiryVerified = false;

    while (delivered.size < TARGET_ORDERS && Date.now() < deadline) {
      pollCount += 1;
      if (heldOfferId && !offerExpiryVerified && Date.now() >= heldOfferStartedAt + 35_000 && Date.now() - lastExpiryCheckAt >= 5_000) {
        lastExpiryCheckAt = Date.now();
        await mongoose.connect(env.MONGODB_URI);
        const expiredOffer = await DispatchOffer.findById(heldOfferId).select("status").lean();
        await mongoose.disconnect();
        offerExpiryVerified = expiredOffer?.status === "EXPIRED";
      }
      await mapLimit(riders, 20, async (rider) => {
        const offerResponse = await request<{ offers: Array<{ offer_id: string; order_id: string }> }>(`/api/riders/${rider.id}/offers`, {
          headers: { Authorization: `Bearer ${rider.token}` }
        });
        for (const offer of offerResponse.offers) {
          if (!heldOfferId) {
            // Leave one genuine offer unanswered so the expiry worker must
            // expire it and requeue the order before the simulator proceeds.
            heldOfferId = offer.offer_id;
            heldOfferStartedAt = Date.now();
            continue;
          }
          if (offer.offer_id === heldOfferId && !offerExpiryVerified) continue;
          const accepted = await request<{ batchId: string; orderIds: string[] }>(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
            method: "POST", headers: { Authorization: `Bearer ${rider.token}` }, body: JSON.stringify({})
          });
          for (const orderId of accepted.orderIds) assignedAt.set(orderId, Date.now());
          await request(`/api/dispatch/batches/${accepted.batchId}/pickup`, {
            method: "POST", headers: { Authorization: `Bearer ${rider.token}` }, body: JSON.stringify({})
          });
          for (const orderId of accepted.orderIds) {
            await request(`/api/dispatch/batches/${accepted.batchId}/orders/${orderId}/deliver`, {
              method: "POST", headers: { Authorization: `Bearer ${rider.token}` }, body: JSON.stringify({})
            });
            delivered.add(orderId);
          }
        }
      });
      if (pollCount % 10 === 0) console.log(`Progress: ${delivered.size}/${TARGET_ORDERS} delivered.`);
      if (delivered.size < TARGET_ORDERS) await sleep(1_000);
    }

    const latencySeconds = [...assignedAt.entries()].map(([orderId, time]) => (time - (readyAt.get(orderId) ?? time)) / 1000);
    const trackingVerified = delivered.size === TARGET_ORDERS && trackingStreamPromise
      ? await Promise.race([trackingStreamPromise, sleep(15_000).then(() => false)])
      : false;
    await mongoose.connect(env.MONGODB_URI);
    const unresolved = await Order.countDocuments({ _id: { $in: createdOrderIds }, status: { $ne: "DELIVERED" } });
    const capacityViolations = await Rider.countDocuments({ $expr: { $gt: [{ $add: ["$activeLoad", "$reservedLoad"] }, "$capacity"] } });
    const duplicateRiderAssignments = await DispatchOffer.aggregate([
      { $match: { status: "ACCEPTED", orderIds: { $in: createdOrderIds.map((id) => new mongoose.Types.ObjectId(id)) } } },
      { $unwind: "$orderIds" },
      { $group: { _id: "$orderIds", acceptedOfferCount: { $sum: 1 } } },
      { $match: { acceptedOfferCount: { $gt: 1 } } }
    ]);
    await mongoose.disconnect();

    const sorted = latencySeconds.sort((a, b) => a - b);
    const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] : null;
    console.log(JSON.stringify({
      requestedOrders: TARGET_ORDERS,
      requestedRiders: TARGET_RIDERS,
      createdOrders: createdOrderIds.length,
      deliveredOrders: delivered.size,
      unresolvedOrders: unresolved,
      capacityViolations,
      duplicateAssignments: duplicateRiderAssignments.length,
      assignmentLatencySeconds: { samples: sorted.length, p95 },
      riderPingErrors: locationErrors.length,
      riderPingErrorSample: locationErrors.slice(0, 3),
      trackingVerified,
      offerExpiryVerified,
      result: delivered.size === TARGET_ORDERS && unresolved === 0 && capacityViolations === 0 && duplicateRiderAssignments.length === 0 && locationErrors.length === 0 && trackingVerified && offerExpiryVerified ? "PASS" : "PARTIAL"
    }, null, 2));
  } finally {
    pinging = false;
    clearInterval(pingTimer);
    if (!trackingController.signal.aborted) trackingController.abort();
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
