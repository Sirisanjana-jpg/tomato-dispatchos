# Tomato DispatchOS — Architecture

## 1. Overview

Tomato DispatchOS is a backend-driven food ordering and delivery platform designed around reliable order processing, asynchronous dispatch, rider coordination, real-time tracking, and explicit payment/refund workflows.

**Technology stack**
- **Runtime and language:** Node.js, TypeScript
- **HTTP layer:** Express.js
- **Primary database:** MongoDB with Mongoose
- **Coordination and background processing:** Redis
- **Client interface:** Web-based frontend served from the backend
- **AI capability:** AI-powered customer support

The system is being developed toward a target workload of **50,000 orders per day in one city**. This is a design and validation target, not a claim of already-proven production capacity.

## 2. High-Level Architecture

```mermaid
flowchart TB
    C[Customer UI] --> API[Express API]
    R[Restaurant UI] --> API
    D[Rider UI] --> API

    API --> AUTH[Authentication and Authorization]
    API --> ORD[Order Module]
    API --> MENU[Menu Module]
    API --> PAY[Payment Workflow]
    API --> RIDER[Rider Management]
    API --> TRACK[Tracking and Updates]
    API --> SUPPORT[AI Support]

    AUTH --> DB[(MongoDB)]
    ORD --> DB
    MENU --> DB
    PAY --> DB
    RIDER --> DB
    TRACK --> DB
    SUPPORT --> DB

    ORD --> REDIS[(Redis)]
    PAY --> REDIS
    RIDER --> REDIS

    REDIS --> DISPATCH[Dispatch Worker]
    REDIS --> EXPIRY[Dispatch Expiry Worker]
    REDIS --> PRESENCE[Rider Presence Worker]
    REDIS --> REFUND[Refund Worker]

    DISPATCH --> DB
    EXPIRY --> DB
    PRESENCE --> DB
    REFUND --> DB
```

The Express API handles synchronous client requests and delegates suitable operational work to background workers. MongoDB is the system of record for application entities and workflow state. Redis supports coordination and background processing. The workers process dispatch, offer expiry, rider presence, and refunds independently of the request-response path.

## 3. Main Backend Modules

### Authentication and authorization
- Supports authenticated customer, restaurant, rider, and administrator roles.
- Uses access-token authentication and refresh-token handling.
- Applies role-aware authorization to protected routes.
- The API derives identity and permissions from the authenticated session rather than trusting client-supplied ownership information.

### Menu
- Provides an authenticated `GET /api/orders/menu` endpoint.
- Returns menu items belonging to active restaurants that are accepting orders.
- Includes each item's MongoDB `_id`, restaurant details, name, description, price in paise, and availability.
- The customer interface uses the returned `_id` when creating an order; unavailable items are displayed as disabled choices.
- Order validation and single-restaurant restrictions remain enforced by the backend.

### Orders
- Creates and retrieves customer orders through REST APIs.
- Uses an idempotency key for order creation so retries do not unintentionally create duplicate orders.
- Validates menu-item identifiers, quantities, availability, and restaurant consistency.
- Maintains order lifecycle state and emits operational events for downstream processing.

### Payments and refunds
- Verifies payment webhook signatures and payment amounts before accepting payment state changes.
- Uses explicit refund records and workflow states.
- Applies cancellation/refund rules according to order status.
- Uses idempotency keys for refund processing to reduce the risk of duplicate provider requests.
- A refund is not considered complete merely because it was requested; completion depends on the provider workflow confirming the result.

### Rider management and dispatch
- Tracks rider status, capacity, active workload, and latest location.
- Supports rider availability and location updates.
- Dispatch work is processed asynchronously rather than making the customer wait for the entire assignment workflow.
- Dispatch and expiry processing coordinate offers and assignment state to reduce conflicting assignments.
- Order batching is an area for continued development and validation; batches must respect rider capacity, order compatibility, and delivery correctness.

### Tracking
- Exposes order tracking updates to the customer interface.
- Uses real-time streaming updates so the client can follow order progress without repeatedly submitting ordinary status-change requests.
- Rider location updates feed the delivery-tracking experience.

### AI-powered support
- Provides an AI-assisted customer support workflow for order-related questions.
- The support capability complements, rather than replaces, authoritative order and payment records.
- Any action affecting order state must continue to go through validated backend workflows.

## 4. Background Workers

The deployment currently starts the API and the following workers within the same Render service process group:

| Worker | Responsibility |
|---|---|
| Dispatch worker | Processes dispatch-related events and rider offers. |
| Dispatch expiry worker | Handles expired dispatch offers and related recovery. |
| Rider presence worker | Maintains rider-presence processing. |
| Refund worker | Processes pending refund workflows and provider outcomes. |

Keeping workers outside the HTTP request path improves responsiveness and allows retryable work to continue asynchronously. The current combined-process deployment is operationally convenient, but a worker crash may require restarting the shared service. A future production deployment should run workers as separately managed services with independent health checks, scaling, and restart policies.

## 5. Key Workflows

### Customer order placement
1. The customer authenticates and loads the available menu.
2. The frontend displays real menu records returned by `GET /api/orders/menu`.
3. The customer selects an available item and submits its actual MongoDB identifier, quantity, and delivery location.
4. The API validates the request, checks menu and restaurant constraints, and applies idempotency.
5. The order is persisted and progresses through the payment and restaurant workflow.

### Payment confirmation
1. The payment provider sends a webhook.
2. The backend verifies the webhook signature.
3. The backend validates the payment amount against the order.
4. The payment and order state are updated only after successful validation.
5. Relevant events are made available for downstream processing.

### Dispatch and delivery
1. An order reaches the state at which dispatch is permitted.
2. Dispatch work is handled asynchronously by a background worker.
3. Eligible riders are evaluated using availability and capacity information.
4. Assignment and offer state are persisted with concurrency safeguards.
5. Rider location and order-state updates feed customer tracking.

### Cancellation and refund
1. A cancellation request is checked against the order's current state and applicable policy.
2. The backend calculates the eligible refund amount.
3. A refund record and processing request are created idempotently.
4. The refund worker communicates with the payment provider.
5. The refund reaches a completed state only after provider confirmation; failures remain visible for retry or investigation.

## 6. Reliability and Security Principles

- **Idempotency:** Retried order and refund requests should not create duplicate business operations.
- **Server-side validation:** Client input is never treated as authoritative for identity, price, availability, payment, or ownership.
- **Payment integrity:** Webhook signatures and payment amounts are verified before state changes.
- **Concurrency safety:** Dispatch and rider assignment must prevent conflicting assignments and capacity over-allocation.
- **Explicit state transitions:** Orders, payments, dispatch offers, and refunds move through validated workflow states.
- **Asynchronous processing:** Long-running or retryable work is handled by background workers.
- **Observability:** Health checks and structured logs support deployment verification and troubleshooting.

## 7. Deployment

The API is deployed on Render and connects to hosted MongoDB and Redis services through environment-based configuration. The web frontend is served by the Express application. The current deployment starts the API and background workers together.

**Production hardening priorities**
1. Separate API and worker processes into independently deployable services.
2. Add worker-specific health checks, restart policies, and queue/lag monitoring.
3. Load-test order creation, dispatch, tracking, and refunds under concurrent traffic.
4. Validate batching and rider allocation against capacity and delivery constraints.
5. Add production payment-provider and mapping integrations.
6. Define service-level metrics for API latency, dispatch time, assignment success, refund completion, and delivery completion.
7. Test recovery from Redis interruptions, database connectivity failures, worker restarts, and provider timeouts.

## 8. Current Scope and Next Steps

The implemented system includes authenticated APIs, menu retrieval, order creation and validation, payment verification, rider management, asynchronous dispatch-related workers, tracking, cancellation/refund workflows, and AI-assisted support.

The next engineering focus is to validate end-to-end behavior under realistic concurrency, complete and test safe order batching, improve route-aware rider allocation, and harden worker operations. The 50,000-orders-per-day objective should be treated as a measurable capacity target and accepted only after repeatable load tests and operational validation.

---

*This document describes the architecture and implementation context currently established for Tomato DispatchOS. Update it as routes, schemas, deployment topology, and worker responsibilities evolve.*
