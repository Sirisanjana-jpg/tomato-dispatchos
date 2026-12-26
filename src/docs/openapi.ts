import type { Express } from "express";

function endpoint(method: "get" | "post", summary: string, authenticated = false, extras: Record<string, unknown> = {}) {
  return {
    [method]: {
      summary,
      ...(authenticated ? { security: [{ bearerAuth: [] }] } : {}),
      responses: {
        "200": { description: "Request completed successfully." },
        "201": { description: "Resource created successfully." },
        "400": { description: "Invalid request." },
        "401": { description: "Authentication or signature failed." },
        "403": { description: "Insufficient role or ownership." },
        "404": { description: "Resource not found." },
        "409": { description: "Business-state or concurrency conflict." },
        "422": { description: "Request validation failed." },
        "429": { description: "Rate limit exceeded." }
      },
      ...extras
    }
  };
}

export const openApiDocument = {
  openapi: "3.1.0",
  info: {
    title: "Tomato DispatchOS API",
    version: "1.0.0",
    description: "Order, payment, rider dispatch, delivery tracking and support API. Order totals and webhook amounts are integer paise."
  },
  servers: [{ url: "/", description: "Current deployment" }],
  components: {
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" }
    },
    schemas: {
      OrderCreate: {
        type: "object",
        required: ["items", "deliveryLocation"],
        properties: {
          items: {
            type: "array",
            items: {
              type: "object",
              required: ["menuItemId", "quantity"],
              properties: {
                menuItemId: { type: "string", pattern: "^[a-fA-F0-9]{24}$" },
                quantity: { type: "integer", minimum: 1, maximum: 50 }
              }
            }
          },
          deliveryLocation: {
            type: "object",
            required: ["lat", "lng"],
            properties: {
              lat: { type: "number", minimum: -90, maximum: 90 },
              lng: { type: "number", minimum: -180, maximum: 180 }
            }
          }
        }
      },
      RiderLocation: {
        type: "object",
        required: ["latitude", "longitude", "sequence"],
        properties: {
          latitude: { type: "number", minimum: -90, maximum: 90 },
          longitude: { type: "number", minimum: -180, maximum: 180 },
          sequence: { type: "integer", minimum: 1 }
        }
      },
      Error: {
        type: "object",
        properties: {
          success: { type: "boolean", const: false },
          error: {
            type: "object",
            required: ["code", "message"],
            properties: {
              code: { type: "string" },
              message: { type: "string" },
              details: {}
            }
          }
        }
      }
    }
  },
  paths: {
    "/health": endpoint("get", "API liveness"),
    "/health/ready": endpoint("get", "MongoDB and Redis readiness"),
    "/docs": endpoint("get", "Swagger UI documentation"),
    "/openapi.json": endpoint("get", "OpenAPI 3.1 document"),
    "/api/auth/register": endpoint("post", "Register a customer"),
    "/api/auth/login": endpoint("post", "Create an authenticated session"),
    "/api/auth/refresh": endpoint("post", "Rotate a refresh token"),
    "/api/auth/logout": endpoint("post", "Revoke the current session", true),
    "/api/auth/me": endpoint("get", "Get the authenticated user", true),
    "/api/orders": endpoint("post", "Create an idempotent customer order", true, {
      parameters: [{ in: "header", name: "Idempotency-Key", required: true, schema: { type: "string", minLength: 8, maxLength: 128 } }],
      requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/OrderCreate" } } } }
    }),
    "/api/orders/{id}": endpoint("get", "Get an order visible to the authenticated owner", true, {
      parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }]
    }),
    "/api/orders/{id}/status": endpoint("post", "Restaurant ACCEPTED or READY status update", true, {
      parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["status"], properties: { status: { type: "string", enum: ["ACCEPTED", "READY"] } } } } } }
    }),
    "/api/orders/{id}/cancel": endpoint("post", "Cancel an eligible order and initiate refund workflow", true, {
      parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }]
    }),
    "/api/orders/{id}/track": endpoint("get", "Customer-authorized SSE tracking stream", true, {
      parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
      responses: { "200": { description: "Server-Sent Events", content: { "text/event-stream": { schema: { type: "string" } } } } }
    }),
    "/api/riders/{id}/location": endpoint("post", "Ingest rider location with monotonic sequence", true, {
      parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
      requestBody: { required: true, content: { "application/json": { schema: { "$ref": "#/components/schemas/RiderLocation" } } } }
    }),
    "/api/riders/{id}/offers": endpoint("get", "List active offers for the authenticated rider", true, {
      parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }]
    }),
    "/api/riders/{id}/offers/{offerId}/accept": endpoint("post", "Atomically accept a rider offer", true, {
      parameters: [
        { in: "path", name: "id", required: true, schema: { type: "string" } },
        { in: "path", name: "offerId", required: true, schema: { type: "string" } }
      ]
    }),
    "/api/payments/webhook": endpoint("post", "Verify timestamped HMAC-SHA256 payment webhook", false, {
      parameters: [{ in: "header", name: "X-Signature", required: true, schema: { type: "string", example: "t=unix_seconds,v1=hex_hmac_sha256" } }],
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["id", "type", "data"], properties: { id: { type: "string" }, type: { type: "string", const: "payment.succeeded" }, data: { type: "object", required: ["order_id", "amount"], properties: { order_id: { type: "string" }, amount: { type: "integer", minimum: 0, description: "Amount in paise" } } } } } } } }
    }),
    "/api/support/ask": endpoint("post", "Answer customer order questions using persisted backend tools", true, {
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["question"], properties: { orderId: { type: "string" }, order_id: { type: "string" }, question: { type: "string", minLength: 3, maxLength: 1000 } } } } } }
    }),
    "/api/eval/actors": endpoint("post", "Create evaluator actors; mounted only when ENABLE_EVAL_HOOKS=true", false, {
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["riders", "restaurants", "customers", "near"], properties: { riders: { type: "integer", minimum: 0, maximum: 50 }, restaurants: { type: "integer", minimum: 0, maximum: 50 }, customers: { type: "integer", minimum: 0, maximum: 50 }, near: { type: "object", required: ["lat", "lng"], properties: { lat: { type: "number" }, lng: { type: "number" } } }, rider_capacity: { type: "integer", minimum: 1, maximum: 10, default: 2 } } } } } }
    }),
    "/api/dispatch/offers": endpoint("get", "List rider dispatch offers", true),
    "/api/dispatch/offers/{offerId}/accept": endpoint("post", "Accept a rider dispatch offer", true, {
      parameters: [{ in: "path", name: "offerId", required: true, schema: { type: "string" } }]
    }),
    "/api/dispatch/offers/{offerId}/reject": endpoint("post", "Reject a rider dispatch offer", true, {
      parameters: [{ in: "path", name: "offerId", required: true, schema: { type: "string" } }]
    }),
    "/api/dispatch/batches/{batchId}/pickup": endpoint("post", "Confirm pickup for a delivery batch", true, {
      parameters: [{ in: "path", name: "batchId", required: true, schema: { type: "string" } }]
    }),
    "/api/dispatch/batches/{batchId}/orders/{orderId}/deliver": endpoint("post", "Complete one order in a delivery batch", true, {
      parameters: [
        { in: "path", name: "batchId", required: true, schema: { type: "string" } },
        { in: "path", name: "orderId", required: true, schema: { type: "string" } }
      ]
    })
  }
};

export function mountOpenApiDocs(app: Express) {
  app.get("/openapi.json", (_req, res) => res.status(200).json(openApiDocument));
  app.get("/docs", (_req, res) => {
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline' https://unpkg.com; style-src 'self' 'unsafe-inline' https://unpkg.com; img-src 'self' data: https://unpkg.com; connect-src 'self'");
    res.status(200).type("html").send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tomato DispatchOS API Docs</title><link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css"></head><body><div id="swagger-ui"></div><script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script><script>SwaggerUIBundle({url:'/openapi.json',dom_id:'#swagger-ui'});</script></body></html>`);
  });
}
