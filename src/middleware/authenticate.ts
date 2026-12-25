
import type { RequestHandler } from "express";
import { AppError } from "../shared/errors/app-error.js";
import { User } from "../modules/auth/user.model.js";
import { RefreshSession } from "../modules/auth/refresh-session.model.js";
import { verifyAccessToken } from "../modules/auth/token.service.js";

export const authenticate: RequestHandler = async (
  req,
  _res,
  next
) => {
  try {
    const authorization = req.headers.authorization;

    if (!authorization?.startsWith("Bearer ")) {
      throw new AppError(
        401,
        "AUTHENTICATION_REQUIRED",
        "A valid access token is required."
      );
    }

    const token = authorization.slice(7).trim();

    if (!token) {
      throw new AppError(
        401,
        "AUTHENTICATION_REQUIRED",
        "A valid access token is required."
      );
    }

    let payload;

    try {
      payload = verifyAccessToken(token);
    } catch {
      throw new AppError(
        401,
        "INVALID_ACCESS_TOKEN",
        "Access token is invalid or expired."
      );
    }

    const [user, activeSession] = await Promise.all([
      User.findById(payload.sub).select("role isActive"),
      RefreshSession.exists({
        userId: payload.sub,
        familyId: payload.sid,
        revokedAt: null,
        expiresAt: { $gt: new Date() },
      }),
    ]);

    if (!user || !user.isActive || !activeSession) {
      throw new AppError(
        401,
        "SESSION_INVALID",
        "Your session is no longer active. Please log in again."
      );
    }

    // Reject tokens whose role no longer matches the database.
    if (user.role !== payload.role) {
      throw new AppError(
        401,
        "ROLE_CHANGED",
        "Your authorization has changed. Please log in again."
      );
    }

    req.auth = {
      userId: user._id.toString(),
      role: payload.role,
      sessionId: payload.sid,
    };

    next();
  } catch (error) {
    next(error);
  }
};
