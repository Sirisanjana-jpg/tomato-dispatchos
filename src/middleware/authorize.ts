import type { RequestHandler } from "express";
import { AppError } from "../shared/errors/app-error.js";
import type { UserRole } from "../modules/auth/token.service.js";

export function authorize(
  ...allowedRoles: UserRole[]
): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) {
      return next(
        new AppError(
          401,
          "AUTHENTICATION_REQUIRED",
          "Authentication is required."
        )
      );
    }

    if (!allowedRoles.includes(req.auth.role)) {
      return next(
        new AppError(
          403,
          "FORBIDDEN",
          "You do not have permission to access this resource."
        )
      );
    }

    next();
  };
}