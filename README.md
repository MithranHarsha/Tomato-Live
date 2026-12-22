# Tomato Live

Backend for a food delivery platform: order intake, asynchronous rider dispatch,
high-frequency rider location ingestion and live order tracking.

## Stack

- Node.js 22, TypeScript, Fastify
- PostgreSQL (orders, riders, payments)
- Redis (rider locations via GEO, dispatch queue via BullMQ)

## Layout

```
src/
  config/        environment and settings
  lib/           shared infrastructure (db, redis, errors)
  db/            migrations and migration runner
  modules/
    auth/        JWT auth and role guards
    orders/      order API and state machine
    riders/      rider location ingestion and presence
    dispatch/    queue-driven assignment worker
    tracking/    realtime gateway for customers
    payments/    payment provider webhook
    support/     AI support assistant
    eval/        test hooks used by automated evaluation
scripts/         operational scripts
tests/           integration tests
```

## Running locally

```bash
cp .env.example .env
docker compose up -d
npm install
npm run dev
```

Migrations run automatically on startup (`npm run migrate` runs them on demand).
API docs are served at http://localhost:3000/docs (OpenAPI JSON at `/docs/json`).

## Tests

```bash
createdb tomato_live_test   # once
npm test
```

Integration tests run against `TEST_DATABASE_URL` and Redis database 1.

## Authentication

`POST /api/auth/register` and `POST /api/auth/login` return a JWT. Send it as
`Authorization: Bearer <token>`. Roles are `customer`, `restaurant`, `rider` and
`admin`; the admin account is created on startup from `ADMIN_EMAIL` / `ADMIN_PASSWORD`.

## Orders

| Endpoint | Who | Purpose |
| --- | --- | --- |
| `POST /api/orders` | customer | Place an order (requires `Idempotency-Key`) |
| `GET /api/orders/:id` | people on the order, admin | Current state, items and status history |
| `POST /api/orders/:id/status` | depends on the transition | Move the order: `{"status": "ACCEPTED"}` |

```bash
curl -X POST http://localhost:3000/api/orders \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Idempotency-Key: 5b1f0c1e-order-1" \
  -H "Content-Type: application/json" \
  -d '{"restaurant_id": "<uuid>", "items": [{"name": "Masala Dosa", "quantity": 2, "price": 89.5}]}'
```

`delivery_location` (`{lat, lng}`) is optional and defaults to the customer's saved location.

### Status transitions

| From | To | Allowed for |
| --- | --- | --- |
| `PLACED` | `ACCEPTED` | restaurant, once payment has succeeded |
| `ACCEPTED` | `READY` | restaurant |
| `READY` | `PICKED_UP` | assigned rider |
| `PICKED_UP` | `DELIVERED` | assigned rider |
| `PLACED` | `CANCELLED` | customer, restaurant |
| `ACCEPTED`, `READY` | `CANCELLED` | restaurant |

Admins can make any legal transition. Everything else returns `409 ILLEGAL_TRANSITION`.
Each change locks the order row before checking its status, so when requests race
only the first one applies.

### Idempotency

Keys are scoped to the customer and backed by a unique index, so identical
requests arriving at the same moment still create one order. A retry returns the
original order with an `Idempotency-Replayed: true` header. Reusing a key for a
different order returns `422 IDEMPOTENCY_KEY_REUSED`.

## Errors

Every error uses one shape:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": [{ "path": "body.email", "message": "Invalid email address" }],
    "request_id": "6f1c..."
  }
}
```

## Test hooks

Set `EVAL_HOOKS_ENABLED=true` to enable `POST /api/eval/actors`, which creates
riders, restaurants and customers scattered within 2 km of `near` and returns a
token for each. When disabled, `/api/eval/*` returns 404.
