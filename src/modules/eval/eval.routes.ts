import { Router } from "express";
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import { z } from "zod";

import { validateBody } from "../../middleware/validate.js";
import { AppError } from "../../shared/errors/app-error.js";
import { env } from "../../config/env.js";
import { redis } from "../../config/redis.js";
import { User } from "../auth/user.model.js";
import { RefreshSession } from "../auth/refresh-session.model.js";
import { hashPassword } from "../auth/password.service.js";
import {
  createAccessToken,
  createRefreshToken,
  createSessionId,
  hashRefreshToken,
  type UserRole
} from "../auth/token.service.js";
import { RestaurantProfile } from "../restaurants/restaurant-profile.model.js";
import { Rider } from "../riders/rider.model.js";

const actorsSchema = z.object({
  riders: z.number().int().min(0).max(50),
  restaurants: z.number().int().min(0).max(50),
  customers: z.number().int().min(0).max(50),
  near: z.object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180)
  }).strict(),
  rider_capacity: z.number().int().min(1).max(10).default(2)
}).strict();

type Actor = { id: string; token: string; capacity?: number };
const router = Router();

function refreshExpiry(): Date {
  const match = /^(\d+)([smhd])$/.exec(env.JWT_REFRESH_EXPIRES_IN);
  if (!match) throw new Error("Invalid JWT_REFRESH_EXPIRES_IN configuration.");
  const amount = Number(match[1]);
  const units: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  const duration = units[match[2]!];
  if (!duration || !Number.isSafeInteger(amount) || amount < 1) throw new Error("Invalid JWT refresh duration.");
  return new Date(Date.now() + amount * duration);
}

async function createActor(
  role: UserRole,
  passwordHash: string,
  session: mongoose.ClientSession,
  location: { lat: number; lng: number },
  capacity: number
): Promise<{ actor: Actor; riderId?: string; userId: string }> {
  const unique = randomUUID();
  const name = `${role.toLowerCase()}-${unique.slice(0, 8)}`;
  const email = `${role.toLowerCase()}-${unique}@eval.tomato.invalid`;
  const user = new User({ name, email, passwordHash, role, isActive: true });
  await user.save({ session });

  const sessionId = createSessionId();
  const refreshToken = createRefreshToken();
  await RefreshSession.create([{
    userId: user._id,
    familyId: sessionId,
    tokenHash: hashRefreshToken(refreshToken),
    expiresAt: refreshExpiry(),
    consumedAt: null,
    revokedAt: null,
    userAgent: "tomato-evaluator",
    ipAddress: null
  }], { session });

  const actor: Actor = {
    id: user._id.toString(),
    token: createAccessToken(user._id.toString(), role, sessionId)
  };

  if (role === "RESTAURANT") {
    await RestaurantProfile.create([{
      userId: user._id,
      name: `Evaluation Restaurant ${unique.slice(0, 8)}`,
      address: "Evaluation pickup location, Hyderabad, Telangana, India",
      location,
      isAcceptingOrders: true,
      isActive: true
    }], { session });
  }

  if (role === "RIDER") {
    const rider = await Rider.create([{
      userId: user._id,
      status: "AVAILABLE",
      capacity,
      activeLoad: 0,
      reservedLoad: 0,
      location,
      locationUpdatedAt: new Date(),
      lastSeenAt: new Date(),
      locationSequence: 0
    }], { session });
    actor.id = rider[0]!._id.toString();
    actor.capacity = capacity;
    return { actor, riderId: rider[0]!._id.toString(), userId: user._id.toString() };
  }

  return { actor, userId: user._id.toString() };
}

router.post("/actors", validateBody(actorsSchema), async (req, res) => {
  if (env.ENABLE_EVAL_HOOKS !== "true") {
    throw new AppError(404, "ROUTE_NOT_FOUND", "The requested endpoint does not exist.");
  }
  if (!redis.isReady) {
    throw new AppError(503, "REDIS_UNAVAILABLE", "Redis must be ready to create evaluator riders.");
  }

  const input = req.body as z.infer<typeof actorsSchema>;
  const total = input.riders + input.restaurants + input.customers;
  if (total < 1 || total > 100) {
    throw new AppError(422, "INVALID_ACTOR_COUNT", "Create between 1 and 100 actors per request.");
  }

  const passwordHash = await hashPassword(`${randomUUID()}-Evaluator-Only!`);
  const session = await mongoose.startSession();
  let committed: {
    response: { riders: Actor[]; restaurants: Actor[]; customers: Actor[] };
    geoMembers: string[];
    createdUserIds: string[];
  } | undefined;

  try {
    committed = await session.withTransaction(async () => {
      // Keep all mutable result arrays inside the transaction callback.
      // MongoDB may retry this callback; returning fresh arrays prevents
      // duplicate response actors or stale GEO cleanup IDs.
      const response = { riders: [] as Actor[], restaurants: [] as Actor[], customers: [] as Actor[] };
      const geoMembers: string[] = [];
      const createdUserIds: string[] = [];

      for (let i = 0; i < input.riders; i += 1) {
        const created = await createActor("RIDER", passwordHash, session, input.near, input.rider_capacity);
        response.riders.push(created.actor);
        createdUserIds.push(created.userId);
        if (created.riderId) geoMembers.push(created.riderId);
      }
      for (let i = 0; i < input.restaurants; i += 1) {
        const created = await createActor("RESTAURANT", passwordHash, session, input.near, input.rider_capacity);
        response.restaurants.push(created.actor);
        createdUserIds.push(created.userId);
      }
      for (let i = 0; i < input.customers; i += 1) {
        const created = await createActor("CUSTOMER", passwordHash, session, input.near, input.rider_capacity);
        response.customers.push(created.actor);
        createdUserIds.push(created.userId);
      }
      return { response, geoMembers, createdUserIds };
    });

    if (!committed) throw new Error("Evaluator actor transaction returned no result.");

    for (const riderId of committed.geoMembers) {
      await redis.geoAdd("dispatch:riders:geo", {
        longitude: input.near.lng,
        latitude: input.near.lat,
        member: riderId
      });
    }

    res.status(201).json(committed.response);
  } catch (error) {
    if (committed?.geoMembers.length) {
      await redis.zRem("dispatch:riders:geo", committed.geoMembers).catch(() => undefined);
    }
    // If GEO registration failed after Mongo committed, roll back every actor
    // and its authentication session created by this request.
    if (committed?.createdUserIds.length) {
      await Promise.all([
        Rider.deleteMany({ userId: { $in: committed.createdUserIds } }),
        RestaurantProfile.deleteMany({ userId: { $in: committed.createdUserIds } }),
        RefreshSession.deleteMany({ userId: { $in: committed.createdUserIds } }),
        User.deleteMany({ _id: { $in: committed.createdUserIds } })
      ]);
    }
    throw error;
  } finally {
    await session.endSession();
  }
});

export default router;
