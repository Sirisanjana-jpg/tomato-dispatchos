# Tomato DispatchOS

A TypeScript/Express backend for customer orders, payment-gated fulfilment, rider presence, asynchronous dispatch, batched delivery and live tracking.

## Architecture

- **API:** Express 5 + TypeScript. Routes are mounted under `/api`.
- **Persistence:** MongoDB through Mongoose. Multi-document business transitions use MongoDB transactions; use a replica set.
- **Spatial discovery:** Redis GEO narrows rider candidates. MongoDB remains authoritative for rider freshness, status and capacity.
- **Dispatch:** Restaurant READY transitions write `ORDER_READY` outbox events in the same MongoDB transaction. `dispatch-worker` claims these events with a lease and lock token, then calls the existing dispatch service. No eligible rider causes delayed retry. `dispatch-expiry-worker` expires offers and requeues orders.
- **Payments:** `POST /api/payments/webhook` verifies a timestamped HMAC-SHA256 signature over the exact raw request body.
- **Refunds:** Refund requests are processed by a separate idempotent worker.
- **Tracking:** Customer-authorized SSE streams publish persisted order/rider snapshots and ETA estimates.
- **Support:** `/api/support/ask` retrieves the authenticated customer's actual order and tracking snapshot, classifies delay conditions, and returns a grounded response. It does not invent order status or location.

## Requirements

- Node.js 22 or later
- MongoDB replica set (transactions required)
- Redis 6 or later (GEO commands required)

## Setup

```bash
npm ci
Copy-Item .env.example .env
```

Set the values in `.env` for your environment. At minimum configure:

| Variable | Purpose |
|---|---|
| `NODE_ENV` | `development`, `test` or `production` |
| `PORT` | HTTP port; defaults to 5000 |
| `MONGODB_URI` | MongoDB replica-set connection string |
| `REDIS_URL` | Redis connection string |
| `JWT_SECRET` | At least 32 characters; use a unique production secret |
| `JWT_ACCESS_EXPIRES_IN` | Access-token lifetime, e.g. `15m` |
| `JWT_REFRESH_EXPIRES_IN` | Refresh-token lifetime, e.g. `7d` |
| `PAYMENT_WEBHOOK_SECRET` | HMAC webhook secret; evaluator contract uses `whsec_aiopen_r2_test` |
| `ENABLE_EVAL_HOOKS` | `false` by default; set `true` only in evaluator environments |
| `DISPATCH_RADIUS_KM` | Rider discovery radius; default 3 km |
| `OFFER_TIMEOUT_SECONDS` | Offer expiry; default 30 seconds |
| `RIDER_OFFLINE_SECONDS` | Rider freshness threshold; default 60 seconds |
| `LOCATION_PING_INTERVAL_SECONDS` | Expected location ping cadence; default 5 seconds |

Do not commit `.env` or production secrets.

## Start API and workers

In separate terminals:

```bash
npm run dev
npm run dev:dispatch
npm run dev:dispatch-expiry
npm run dev:refund
npm run dev:rider-presence
```

Production builds and starts:

```bash
npm run build
npm start
npm run start:dispatch
npm run start:dispatch-expiry
npm run start:refund
npm run start:rider-presence
```

The dispatch outbox worker is required for automatic READY-to-offer processing. Starting only the API does not start the worker.

## API documentation and health

- `GET /health` — API liveness.
- `GET /health/ready` — MongoDB and Redis readiness.
- `GET /docs` — Swagger UI (the UI assets are loaded from unpkg).
- `GET /openapi.json` — OpenAPI 3.1 document.

The readiness endpoint checks MongoDB and Redis connectivity. Neither health endpoint proves that every background worker is running.

## Authentication

Public registration creates CUSTOMER accounts. Login returns an access token and refresh token. Send the access token as:

```http
Authorization: Bearer <access-token>
```

Refresh tokens are rotated. Reuse of a consumed refresh token revokes its token family.

## Orders and payments

Create orders with `POST /api/orders` as a CUSTOMER and provide an `Idempotency-Key` header. Order totals and payment webhook amounts are integer **paise**.

The mock payment webhook accepts:

```json
{
  "id": "provider-event-id",
  "type": "payment.succeeded",
  "data": { "order_id": "24-hex-order-id", "amount": 25000 }
}
```

Signature format:

```text
X-Signature: t=<unix-seconds>,v1=<hex-hmac-sha256>
```

The HMAC input is `<timestamp>.<exact raw request body>`. The timestamp must be within five minutes. Never use the evaluator secret in a real production deployment.

## Rider dispatch and tracking

Riders submit monotonically increasing location `sequence` values at approximately five-second intervals. The exact evaluator route is `POST /api/riders/:id/location`; the existing self-service route `PATCH /api/riders/me/location` remains available.

Restaurant transitions `ACCEPTED` then `READY` after successful payment. READY creates an outbox event. The dispatch worker selects the nearest eligible nearby rider, reserves capacity in MongoDB, and creates 30-second offers. A bounded demand-pressure surge multiplier is recorded on offers for operations; it does not widen the radius, reorder riders by distance or weaken capacity checks, and it is not a customer price multiplier. Compatible delivery offers are capped at two orders per rider route. Riders accept through `POST /api/riders/:id/offers/:offerId/accept` or the original dispatch route.

Customers can use `GET /api/orders/:id/track` as an SSE stream. The stream sends an initial snapshot, then updates when persisted tracking data changes, with heartbeat comments.

## Evaluator actor hook

The route is not mounted unless `ENABLE_EVAL_HOOKS=true`:

```http
POST /api/eval/actors
Content-Type: application/json
```

```json
{
  "riders": 2,
  "restaurants": 1,
  "customers": 1,
  "near": { "lat": 17.385, "lng": 78.4867 },
  "rider_capacity": 2
}
```

It creates persisted users and sessions, restaurant/rider profiles, real access JWTs, and Redis GEO rider entries. Rider response `id` is the Rider profile ID used in `/api/riders/:id/*`; the token subject remains the associated User ID. Keep this hook disabled outside evaluator/test environments.

## Tests

```bash
npm run build
npm run typecheck:test
npm test
```

MongoDB/Redis integration tests are opt-in and use isolated database names ending in `_test`:

```powershell
$env:RUN_DB_INTEGRATION_TESTS = "true"
npx vitest run tests/integration --maxWorkers=1
```

Ensure the MongoDB test URI used by each test is reachable and is a replica set. Do not point integration tests at a production database.

## Simulator

The simulator exercises order creation, payment webhooks, restaurant state transitions, rider location ingestion, offers, acceptance, pickup and delivery through the real HTTP API. It creates a menu-item fixture directly in the test database because the assignment does not define a menu-management API.

Start the API and all workers first, set `ENABLE_EVAL_HOOKS=true`, then run:

```bash
npm run simulator
```

It targets 200 orders and 100 moving riders, keeps an SSE stream open through a real order lifecycle, deliberately leaves one offer unanswered to verify expiry/requeue, and exercises offer acceptance, pickup and delivery. The output reports delivered/unresolved orders, assignment latency samples, rider ping errors, capacity violations and duplicate accepted offer assignments. A successful run is not a 50,000-orders/day capacity benchmark.

## Deployment notes and limitations

For the supplied Compose deployment, copy `.env.example` to `.env`, replace the JWT secret, and run `docker compose up --build -d`; MongoDB replica-set initialization and dependency health checks are configured in Compose. Inspect with `docker compose ps` and `docker compose logs -f api dispatch-worker`. Deploy the API and each worker as independently supervised processes with the same MongoDB/Redis configuration. Use a MongoDB replica set, TLS, strong unique JWT/webhook secrets, restricted network access, log aggregation and process restart policies. Configure liveness/readiness probes and monitor outbox backlog, expired leases, failed events, offer expiry, rider freshness and Redis availability.

Rate limits use a shared Redis-backed counter store, so API replicas share the same counters. Rider location allows up to 60 requests per 30 seconds, well above the expected five-second ping cadence. No production deployment or 50,000-orders/day load test is claimed by this repository documentation.
