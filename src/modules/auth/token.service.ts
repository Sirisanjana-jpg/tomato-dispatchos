
import crypto from "node:crypto";
import jwt, { type SignOptions } from "jsonwebtoken";
import { env } from "../../config/env.js";
import type { StringValue } from "ms";

export type UserRole =
  | "CUSTOMER"
  | "RESTAURANT"
  | "RIDER"
  | "ADMIN";

export interface AccessTokenPayload {
  sub: string;
  role: UserRole;
  sid: string;
}

const JWT_ISSUER = "tomato-dispatchos-api";
const JWT_AUDIENCE = "tomato-dispatchos-client";

// Create a short-lived access JWT.
export function createAccessToken(
  userId: string,
  role: UserRole,
  sessionId: string
): string {
  const payload: AccessTokenPayload = {
    sub: userId,
    role,
    sid: sessionId,
  };

  const expiresIn = env.JWT_ACCESS_EXPIRES_IN as StringValue;

const options: SignOptions = {
  algorithm: "HS256",
  expiresIn,
  issuer: JWT_ISSUER,
  audience: JWT_AUDIENCE,
};

return jwt.sign(payload, env.JWT_SECRET, options);

  return jwt.sign(payload, env.JWT_SECRET, options);
}
// Verify the signature and standard JWT claims.
export function verifyAccessToken(
  token: string
): AccessTokenPayload {
  const decoded = jwt.verify(token, env.JWT_SECRET, {
    algorithms: ["HS256"],
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
  });

  if (
    typeof decoded === "string" ||
    !decoded.sub ||
    !decoded.sid ||
    !["CUSTOMER", "RESTAURANT", "RIDER", "ADMIN"].includes(
      decoded.role as string
    )
  ) {
    throw new Error("Invalid access token payload");
  }

  return {
    sub: decoded.sub,
    role: decoded.role as UserRole,
    sid: decoded.sid,
  };
}

// Refresh tokens are random opaque values, not JWTs.
export function createRefreshToken(): string {
  return crypto.randomBytes(48).toString("base64url");
}

// Store only the SHA-256 hash of a refresh token.
export function hashRefreshToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

// Generate an independent session/family identifier.
export function createSessionId(): string {
  return crypto.randomUUID();
}
