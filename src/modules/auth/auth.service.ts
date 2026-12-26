
import mongoose from "mongoose";
import { env } from "../../config/env.js";
import { AppError } from "../../shared/errors/app-error.js";
import { User } from "./user.model.js";
import { RefreshSession } from "./refresh-session.model.js";
import {
  createAccessToken,
  createRefreshToken,
  createSessionId,
  hashRefreshToken,
  type UserRole,
} from "./token.service.js";
import { hashPassword, verifyPassword } from "./password.service.js";

interface RegisterInput {
  name: string;
  email: string;
  password: string;
}

interface LoginInput {
  email: string;
  password: string;
}

interface SessionMetadata {
  userAgent?: string;
  ipAddress?: string;
}

function getRefreshExpiry(): Date {
  const match = /^(\d+)([smhd])$/.exec(
    env.JWT_REFRESH_EXPIRES_IN
  );

  if (!match) {
    throw new Error("Invalid JWT_REFRESH_EXPIRES_IN configuration");
  }

  const amount = Number(match[1]);
  const unit = match[2];

  const millisecondsPerUnit: Record<"s" | "m" | "h" | "d", number> = {
    s: 1_000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
  };

  if (
    !unit ||
    !Object.hasOwn(millisecondsPerUnit, unit)
  ) {
    throw new Error("Unsupported refresh-token duration unit");
  }

  const milliseconds =
    amount * millisecondsPerUnit[unit as keyof typeof millisecondsPerUnit];

  return new Date(Date.now() + milliseconds);
}

function createTokenPair(
  userId: string,
  role: UserRole,
  sessionId: string
) {
  const refreshToken = createRefreshToken();

  return {
    accessToken: createAccessToken(userId, role, sessionId),
    refreshToken,
    refreshTokenHash: hashRefreshToken(refreshToken),
    refreshExpiresAt: getRefreshExpiry(),
  };
}

export async function register(
  input: RegisterInput,
  metadata: SessionMetadata = {}
) {
  const email = input.email.trim().toLowerCase();
  const name = input.name.trim();

  const existingUser = await User.exists({ email });

  if (existingUser) {
    throw new AppError(
      409,
      "EMAIL_ALREADY_REGISTERED",
      "An account with this email already exists."
    );
  }

  const passwordHash = await hashPassword(input.password);
  const sessionId = createSessionId();
  const refreshToken = createRefreshToken();
  const refreshTokenHash = hashRefreshToken(refreshToken);
  const refreshExpiresAt = getRefreshExpiry();

  // Public registration can only create CUSTOMER accounts.
  const role: UserRole = "CUSTOMER";

  const mongoSession = await mongoose.startSession();

  let createdUserId: string | null = null;

  try {
    await mongoSession.withTransaction(async () => {
      const user = new User({
        name,
        email,
        passwordHash,
        role,
        isActive: true,
      });

      await user.save({ session: mongoSession });

      const refreshSession = new RefreshSession({
        userId: user._id,
        familyId: sessionId,
        tokenHash: refreshTokenHash,
        expiresAt:refreshExpiresAt,
        userAgent: metadata.userAgent ?? null,
        ipAddress: metadata.ipAddress ?? null,
      });

      await refreshSession.save({ session: mongoSession });

      createdUserId = user._id.toString();
    });
  } catch (error: unknown) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === 11000
    ) {
      throw new AppError(
        409,
        "EMAIL_ALREADY_REGISTERED",
        "An account with this email already exists."
      );
    }

    throw error;
  } finally {
    await mongoSession.endSession();
  }

  if (!createdUserId) {
    throw new Error("Registration transaction did not create a user");
  }

  // Sign the real user ID, not the temporary placeholder.
  return {
    accessToken: createAccessToken(
      createdUserId,
      role,
      sessionId
    ),
    refreshToken:refreshToken,
    user: {
      id: createdUserId,
      name,
      email,
      role,
    },
  };
}

export async function login(
  input: LoginInput,
  metadata: SessionMetadata = {}
) {
  const email = input.email.trim().toLowerCase();

  const user = await User.findOne({ email }).select("+passwordHash");

  // Use the same response for unknown emails and incorrect passwords.
  if (!user || !user.isActive) {
    throw new AppError(
      401,
      "INVALID_CREDENTIALS",
      "Email or password is incorrect."
    );
  }

  const passwordMatches = await verifyPassword(
    input.password,
    user.passwordHash
  );

  if (!passwordMatches) {
    throw new AppError(
      401,
      "INVALID_CREDENTIALS",
      "Email or password is incorrect."
    );
  }

  const sessionId = createSessionId();
  const refreshToken = createRefreshToken();
  const refreshTokenHash = hashRefreshToken(refreshToken);
  const refreshExpiresAt = getRefreshExpiry();

  const tokens = createTokenPair(
    user._id.toString(),
    user.role as UserRole,
    sessionId
  );

  await RefreshSession.create({
    userId: user._id,
    familyId: sessionId,
    tokenHash: refreshTokenHash,
    expiresAt: refreshExpiresAt,
    userAgent: metadata.userAgent ?? null,
    ipAddress: metadata.ipAddress ?? null,
  });

  return {
    accessToken: tokens.accessToken,
    refreshToken,
    user: {
      id: user._id.toString(),
      name: user.name,
      email: user.email,
      role: user.role,
    },
  };
}



export async function refreshTokens(
  currentRefreshToken: string
) {
  type RefreshOutcome =
    | {
        status: "SUCCESS";
        userId: string;
        role: UserRole;
        sessionId: string;
      }
    | { status: "REUSE" }
    | { status: "INVALID" };

  const currentHash = hashRefreshToken(currentRefreshToken);
  const nextRefreshToken = createRefreshToken();
  const nextRefreshHash = hashRefreshToken(nextRefreshToken);
  const nextExpiry = getRefreshExpiry();

  const mongoSession = await mongoose.startSession();

  let outcome: RefreshOutcome | undefined;

  try {
    outcome = await mongoSession.withTransaction<RefreshOutcome>(
      async () => {
        const now = new Date();

        const currentSession = await RefreshSession.findOne({
          tokenHash: currentHash,
        }).session(mongoSession);

        if (!currentSession) {
          return { status: "INVALID" };
        }

        if (currentSession.consumedAt) {
          await RefreshSession.updateMany(
            {
              familyId: currentSession.familyId,
              revokedAt: null,
            },
            {
              $set: { revokedAt: now },
            },
            { session: mongoSession }
          );

          return { status: "REUSE" };
        }

        if (
          currentSession.revokedAt ||
          currentSession.expiresAt <= now
        ) {
          return { status: "INVALID" };
        }

        const consumedSession =
          await RefreshSession.findOneAndUpdate(
            {
              _id: currentSession._id,
              consumedAt: null,
              revokedAt: null,
              expiresAt: { $gt: now },
            },
            {
              $set: { consumedAt: now },
            },
            {
              returnDocument: "after",
              session: mongoSession,
            }
          );

        if (!consumedSession) {
          return { status: "INVALID" };
        }

        const user = await User.findById(
          consumedSession.userId
        ).session(mongoSession);

        if (!user || !user.isActive) {
          await RefreshSession.updateMany(
            {
              familyId: consumedSession.familyId,
              revokedAt: null,
            },
            {
              $set: { revokedAt: now },
            },
            { session: mongoSession }
          );

          return { status: "INVALID" };
        }

        const replacement = new RefreshSession({
          userId: user._id,
          familyId: consumedSession.familyId,
          tokenHash: nextRefreshHash,
          expiresAt: nextExpiry,
          userAgent: currentSession.userAgent ?? null,
          ipAddress: currentSession.ipAddress ?? null,
        });

        await replacement.save({ session: mongoSession });

        consumedSession.replacedByTokenId = replacement._id;
        await consumedSession.save({ session: mongoSession });

        return {
          status: "SUCCESS",
          userId: user._id.toString(),
          role: user.role as UserRole,
          sessionId: consumedSession.familyId,
        };
      }
    );
  } finally {
    await mongoSession.endSession();
  }

  if (!outcome || outcome.status === "INVALID") {
    throw new AppError(
      401,
      "INVALID_REFRESH_TOKEN",
      "Refresh token is invalid, expired or revoked."
    );
  }

  if (outcome.status === "REUSE") {
    throw new AppError(
      401,
      "REFRESH_TOKEN_REUSE",
      "Refresh-token reuse detected. Please log in again."
    );
  }

  return {
    accessToken: createAccessToken(
      outcome.userId,
      outcome.role,
      outcome.sessionId
    ),
    refreshToken: nextRefreshToken,
  };
}
export async function logout(
  userId: string,
  sessionId: string
): Promise<void> {
  await RefreshSession.updateMany(
    {
      userId,
      familyId: sessionId,
      revokedAt: null,
    },
    {
      $set: { revokedAt: new Date() },
    }
  );
}