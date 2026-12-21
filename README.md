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
