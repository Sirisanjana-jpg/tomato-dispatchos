
import type { RequestHandler } from "express";
import type { ZodType } from "zod";

import { AppError } from "../shared/errors/app-error.js";

export function validateBody(schema: ZodType): RequestHandler {
  return (req, _res, next) => {
    const result = schema.safeParse(req.body);

    if (!result.success) {
      return next(
        new AppError(
          422,
          "VALIDATION_ERROR",
          "Request body validation failed.",
          result.error.issues.map((issue) => ({
            field: issue.path.join("."),
            message: issue.message
          }))
        )
      );
    }

    req.body = result.data;
    next();
  };
}
