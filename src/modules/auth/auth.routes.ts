
import { Router } from "express";
import type { RequestHandler } from "express";

import { AppError } from "../../shared/errors/app-error.js";
import { authenticate } from "../../middleware/authenticate.js";
import { validateBody } from "../../middleware/validate.js";
import { authRateLimit } from "../../middleware/rate-limit.js";

import { User } from "./user.model.js";
import {
  login,
  logout,
  refreshTokens,
  register
} from "./auth.service.js";

import {
  loginSchema,
  refreshSchema,
  registerSchema
} from "./auth.validation.js";

const router = Router();

const registerHandler: RequestHandler = async (req, res) => {
  const result = await register({
    name: req.body.name,
    email: req.body.email,
    password: req.body.password
  });

  res.status(201).json({
    success: true,
    data: result
  });
};


const loginHandler: RequestHandler = async (req, res) => {
  const userAgent = req.get("user-agent");
  const ipAddress = req.ip;

  const metadata = {
    ...(userAgent !== undefined && userAgent !== null
      ? { userAgent }
      : {}),
    ...(ipAddress !== undefined ? { ipAddress } : {})
  };

  const result = await login(
    {
      email: req.body.email,
      password: req.body.password
    },
    metadata
  );

  res.status(200).json({
    success: true,
    data: result
  });
};


const refreshHandler: RequestHandler = async (req, res) => {
  const result = await refreshTokens(req.body.refreshToken);

  res.status(200).json({
    success: true,
    data: result
  });
};

const logoutHandler: RequestHandler = async (req, res) => {
  if (!req.auth) {
    throw new AppError(401, "AUTHENTICATION_REQUIRED", "Authentication required.");
  }

  await logout(req.auth.userId, req.auth.sessionId);

  res.status(200).json({
    success: true,
    data: { message: "Logged out successfully." }
  });
};

const meHandler: RequestHandler = async (req, res) => {
  if (!req.auth) {
    throw new AppError(401, "AUTHENTICATION_REQUIRED", "Authentication required.");
  }

  const user = await User.findById(req.auth.userId)
    .select("name email role isActive createdAt")
    .lean();

  if (!user || !user.isActive) {
    throw new AppError(401, "SESSION_INVALID", "User session is no longer valid.");
  }

  res.status(200).json({
    success: true,
    data: { user }
  });
};

router.post("/register", authRateLimit, validateBody(registerSchema), registerHandler);
router.post("/login", authRateLimit, validateBody(loginSchema), loginHandler);
router.post("/refresh", authRateLimit, validateBody(refreshSchema), refreshHandler);

router.post("/logout", authenticate, logoutHandler);
router.get("/me", authenticate, meHandler);

export default router;
