import express from "express";
import mongoose from "mongoose";
import { redis } from "./config/redis.js";
import helmet from "helmet";
import cors from "cors";
import { pinoHttp } from "pino-http";

import authRoutes from "./modules/auth/auth.routes.js";
import orderRoutes from "./modules/orders/order.routes.js";
import dispatchRoutes from "./modules/dispatch/dispatch.routes.js";
import { logger } from "./infrastructure/logger/logger.js";
import { requestIdMiddleware } from "./middleware/request-id.js";
import { errorHandler } from "./middleware/error-handler.js";
import { AppError } from "./shared/errors/app-error.js";
import paymentRoutes from "./modules/payments/payment.routes.js";
import riderRoutes from "./modules/riders/rider.routes.js";
import trackingRoutes, { evaluatorTrackingRouter } from "./modules/tracking/tracking.routes.js";
import evalRoutes from "./modules/eval/eval.routes.js";
import { env } from "./config/env.js";
import supportRoutes from "./modules/support/support.routes.js";
import { mountOpenApiDocs } from "./docs/openapi.js";
import path from "node:path";

const app = express();

app.disable("x-powered-by");

// Security middleware
app.use(helmet());
app.use(cors());

// Request identification
app.use(requestIdMiddleware);

// Logging must be registered before routes.
app.use(
  pinoHttp({
    logger,
    customProps: (_req, res) => ({
      requestId: res.locals.requestId
    })
  })
);

// Preserve the original bytes before JSON parsing.
// Payment webhook signature verification will use req.rawBody.
app.use(
  express.json({
    limit: "1mb",
    verify: (req, _res, buffer) => {
      req.rawBody = Buffer.from(buffer);
    }
  })
);

// Web application
app.use(express.static(path.resolve(process.cwd(), "public")));
app.get("/", (_req, res) => {
  res.sendFile(path.resolve(process.cwd(), "public", "index.html"));
});
app.get(["/app", "/customer", "/restaurant", "/rider"], (_req, res) => {
  res.sendFile(path.resolve(process.cwd(), "public", "index.html"));
});

// Health check
app.get("/health", (_req, res) => {
  res.status(200).json({
    success: true,
    service: "Tomato DispatchOS",
    status: "healthy",
    timestamp: new Date().toISOString()
  });
});

app.get("/health/ready", (_req, res) => {
  const mongoReady = mongoose.connection.readyState === 1;
  const redisReady = redis.isReady;
  const ready = mongoReady && redisReady;
  res.status(ready ? 200 : 503).json({
    success: ready,
    service: "Tomato DispatchOS",
    status: ready ? "ready" : "not_ready",
    dependencies: { mongodb: mongoReady ? "ready" : "not_ready", redis: redisReady ? "ready" : "not_ready" },
    timestamp: new Date().toISOString()
  });
});

// API documentation
mountOpenApiDocs(app);

// API routes
app.use("/api/auth", authRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/riders", riderRoutes);
app.use("/api/tracking", trackingRoutes);
// Exact evaluator alias; isolated router avoids intercepting unrelated /api routes.
app.use("/api/orders", evaluatorTrackingRouter);
app.use("/api/dispatch", dispatchRoutes);
app.use("/api/support", supportRoutes);
if (env.ENABLE_EVAL_HOOKS === "true") {
  app.use("/api/eval", evalRoutes);
}
// 404 handler
app.use((_req, _res, next) => {
  next(
    new AppError(
      404,
      "ROUTE_NOT_FOUND",
      "The requested endpoint does not exist."
    )
  );
});

// Central error handler
app.use(errorHandler);

export default app;
