
import type {
  ErrorRequestHandler
} from "express";

import { AppError } from "../shared/errors/app-error.js";

export const errorHandler: ErrorRequestHandler = (
  error,
  req,
  res,
  _next
) => {
  const isOperational = error instanceof AppError;

  const statusCode = isOperational
    ? error.statusCode
    : 500;

  const code = isOperational
    ? error.code
    : "INTERNAL_SERVER_ERROR";

  const message = isOperational
    ? error.message
    : "An unexpected error occurred.";

  if (!isOperational) {
    console.error("Unhandled request error:", error);
  }

  res.status(statusCode).json({
    success: false,
    error: {
      code,
      message,
      details: isOperational ? error.details : null
    },
    requestId: res.locals.requestId ?? null
  });
};
