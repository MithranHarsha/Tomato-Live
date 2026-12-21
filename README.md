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
