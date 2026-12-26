# Tomato Live

Backend for a food delivery platform: order intake, asynchronous rider dispatch,
high-frequency rider location ingestion and live order tracking.

**Live:** https://tomato-live-b5dv.onrender.com ([API docs](https://tomato-live-b5dv.onrender.com/docs),
[health](https://tomato-live-b5dv.onrender.com/health))

There is no page at `/`; start with the API docs. The server is on a free plan and sleeps
after 15 minutes without traffic. Waking it takes up to a minute, during which requests can
fail, so open the health link first and wait for `"status":"ok"`.

## What it does

- **Orders:** one order per `Idempotency-Key`, and only legal status changes, each by the right role.
- **Payments:** signed webhooks; forged, altered, old and repeated events change nothing.
- **Dispatch:** the nearest free rider gets 30 seconds to accept, then the next one is asked.
  An order never has two riders, and a rider never has more than they can carry.
- **Tracking:** rider position, status and ETA over server-sent events.
- **Support:** answers about an order come from its real data, checked before they are sent.
- **Also:** two orders on one route, surge handling, rate limits and a load simulator.

## Try it

With `curl` and `jq`, against the live server:

```bash
URL=https://tomato-live-b5dv.onrender.com

# A restaurant and a customer, each with a token
ACTORS=$(curl -s -X POST $URL/api/eval/actors -H "Content-Type: application/json" \
  -d '{"riders": 1, "restaurants": 1, "customers": 1, "near": {"lat": 12.97, "lng": 77.59}, "rider_capacity": 2}')
CUSTOMER_TOKEN=$(echo "$ACTORS" | jq -r '.customers[0].token')
RESTAURANT_ID=$(echo "$ACTORS" | jq -r '.restaurants[0].id')

# Place an order
ORDER_ID=$(curl -s -X POST $URL/api/orders \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" -H "Idempotency-Key: $(uuidgen)" -H "Content-Type: application/json" \
  -d "{\"restaurant_id\": \"$RESTAURANT_ID\", \"items\": [{\"name\": \"Masala Dosa\", \"quantity\": 2, \"price\": 89.5}]}" | jq -r .id)

# Ask about it
curl -s -X POST $URL/api/support/ask \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" -H "Content-Type: application/json" \
  -d "{\"question\": \"Where is my order?\", \"order_id\": \"$ORDER_ID\"}" | jq
```

To watch whole orders go through, from payment to delivery, run the [simulator](#simulator).

## How it fits together

```
 customer / restaurant / rider / payment provider
                      |
                  HTTP + SSE
                      |
   +------------------v-------------------+
   |  API: auth, orders, payments, riders |----> Postgres   orders, offers, riders, payments
   |  Tracking streams                    |<---- Redis      pub/sub: locations, order changes
   +------------------+-------------------+      Redis      GEO index of live positions
                      | order READY
                      v
              dispatch queue (Redis)
                      |
   +------------------v-------------------+
   |  Dispatch worker and reconciler      |----> Postgres   offers, row locks
   +--------------------------------------+
```

It runs as one process with clear modules. Postgres is the source of truth for orders
and assignments; Redis holds live positions, the queue and messages. Several instances
can run side by side.

## Stack

- Node.js 22, TypeScript, Fastify
- PostgreSQL (orders, riders, payments)
- Redis (rider locations via GEO, dispatch queue via BullMQ)
- Gemini API (support assistant, optional)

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

Needs Node.js 22 and Docker.

```bash
git clone https://github.com/MithranHarsha/Tomato-Live.git
cd Tomato-Live
cp .env.example .env
docker compose up -d
npm install
npm run dev
```

Migrations run automatically on startup (`npm run migrate` runs them on demand).
API docs are served at http://localhost:3000/docs (OpenAPI JSON at `/docs/json`).
Set `EVAL_HOOKS_ENABLED=true` in `.env` to use the test hooks and the simulator.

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

## Payments

`POST /api/payments/webhook` receives the payment provider's events. A restaurant
can only accept an order after a `payment.succeeded` event for its exact total.

- **Signature:** `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`,
  checked against the raw bytes in constant time using `PAYMENT_WEBHOOK_SECRET`.
  Missing, forged or altered requests return `401 INVALID_SIGNATURE`.
- **Replay:** signatures more than five minutes old return `401 SIGNATURE_EXPIRED`.
- **Idempotency:** event ids are stored in the same transaction that marks the
  order paid. Redelivery returns 200 with `"outcome": "duplicate"` and changes nothing.

To pay for an order locally, use the mock provider:

```bash
npm run pay -- <order_id> <total>
```

## Rider locations

| Endpoint | Who | Purpose |
| --- | --- | --- |
| `POST /api/riders/:id/location` | that rider | Report `{lat, lng}` every 5 seconds |
| `GET /api/riders/:id` | that rider, admin | Presence, load and last known position |
| `GET /api/riders/nearby?lat=&lng=` | admin | Online riders around a point, nearest first |

Live positions are kept only in Redis, in two sorted sets: a GEO index and the
time of each rider's last ping. A ping overwrites the rider's previous entry in
both, so memory depends on the number of riders rather than the number of pings, and
Postgres takes no load from them. Pings that arrive within 20 ms of each other are
stored in a single round trip.

A rider comes online with their first ping and goes offline after 60 seconds of
silence. Searches check the last ping themselves, so a silent rider is never
matched. A sweeper runs every 5 seconds to remove silent riders from Redis and
save their final position to Postgres.

## Dispatch

When an order becomes `READY` it is queued, and a worker offers it to the nearest
available rider within `DISPATCH_RADIUS_M` (5 km by default) of the restaurant. The
rider has 30 seconds to accept before the order moves to the next rider. Riders'
checks for new offers that arrive together share one query, so polling stays cheap.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/riders/:id/offers` | Open offers: `{"offers": [{"offer_id", "order_id", ...}]}` |
| `GET /api/riders/:id/route` | Pickups and dropoffs for accepted orders, in the best order |
| `POST /api/riders/:id/offers/:offerId/accept` | Take the order |
| `POST /api/riders/:id/offers/:offerId/reject` | Pass, so the order moves on immediately |

A rider is available when they are online and have room. Open offers count as room
taken, so riders are never offered more than they can carry. An order reaches every
available rider in range before anyone is asked twice.

### Preventing double assignment

- **Locks:** accepting an offer locks the order, then the offer, then the rider.
  Timeouts, cancellations and other accepts for the same order wait their turn, and
  the fixed order means they cannot deadlock.
- **Database constraints:** partial unique indexes allow one open offer and one
  accepted offer per order, and a check constraint keeps a rider's load within
  capacity. These hold even if application code is wrong.

### Late accepts

Expiry is checked against the database clock when the accept arrives, so an accept
after 30 seconds gets `409 OFFER_EXPIRED` even if the worker has not processed the
timeout yet. If an accept and the timeout arrive together, whichever locks first
wins and the other sees the result.

### Two orders on one route

A rider who already has an order is offered another one before anyone else, even if
someone is nearer, when it is on their way. That means it adds at most half the time it
would take on its own and holds up the customer they already have by at most 5 minutes.
Such offers have `"batched": true`. Otherwise the nearest rider gets it as usual.

### Surge

There is a surge when at least 3 orders are waiting around a restaurant and they
outnumber the places free with riders there. Dispatch then:

- searches twice as far for riders,
- accepts longer detours for batching (80% and 8 minutes),
- serves the longest-waiting orders first, by holding new ones back for up to 3 seconds.

`GET /api/dispatch/demand?lat=&lng=` (restaurants and admins) shows the current numbers.

### Recovery

Queue jobs only say "look at this order"; Postgres holds the actual state. Running
a job twice is harmless, and losing one is too: every two seconds a reconciler pairs
`READY` orders that have no rider and no open offer with riders who have room, and
queues those. When every rider is busy, a backlog costs almost nothing. The same mechanism
assigns waiting orders once a rider comes online or finishes a delivery.

Each offer's 30 seconds run on a timer in the server. If a restart loses the timer, the
reconciler finds the expired offer and moves the order on.

## Live tracking

`GET /api/orders/:id/track` streams an order as server-sent events to its customer,
restaurant, assigned rider and admins.

```bash
curl -N http://localhost:3000/api/orders/<order_id>/track \
  -H "Authorization: Bearer $CUSTOMER_TOKEN"
```

```
event: location
id: PICKED_UP
data: {"type":"location","order_id":"...","status":"PICKED_UP","payment_status":"PAID",
       "rider":{"id":"...","online":true,"location":{"lat":12.97,"lng":77.59},"last_seen_at":"..."},
       "eta_seconds":390,"eta_at":"..."}
```

(`data` is a single line; it is wrapped here to fit.)

| Event | Sent when |
| --- | --- |
| `snapshot` | On connect, then every 15 seconds |
| `status` | The status or payment changed, or a rider was assigned |
| `location` | The rider moved |

Every event carries the full state, so clients only need the latest one. The stream
closes after `DELIVERED` or `CANCELLED`, and the rider is no longer shown from then on.

Browsers' `EventSource` cannot set headers, so this endpoint also accepts the token as
`?token=`. It reconnects by itself when a stream ends; after the final status it gets a
`204`, which tells it to stop.

**How it works:** location pings and order changes are published through Redis, so a
client can be connected to any instance. A location goes straight from the ping to the
stream without touching Postgres. An order change makes the stream re-read the order, and
the 15 second snapshot does the same, which recovers anything Redis failed to deliver.

**ETA:** the remaining cooking time (15 minutes from acceptance), the rider's trip to the
restaurant, a 2 minute pickup stop and the ride to the customer, leaving out the parts
already done. Rides assume 20 km/h over 1.3 times the straight-line distance. The estimate
is recalculated for every event and includes any stop the rider makes for another order
first. It is `null` until the restaurant accepts and once the order is finished. If the
rider goes offline, it uses their last known position.

## Support assistant

`POST /api/support/ask` answers questions such as "where is my order?" and "why is it late?".

```bash
curl -X POST http://localhost:3000/api/support/ask \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"question": "Why is it late?", "order_id": "<uuid>"}'
```

```json
{
  "answer": "Your order is running about 20 minutes late because the food took longer than usual to prepare. ...",
  "order": { "id": "<uuid>", "status": "READY", "eta_minutes": 14 },
  "tools_used": [{ "name": "get_order_status", "order_id": "<uuid>" }, { "name": "get_delay_reason", "order_id": "<uuid>" }],
  "answered_by": "template"
}
```

`order_id` is optional; without it the assistant looks at your most recent orders.

Set `GEMINI_API_KEY` to have a Gemini model (`GEMINI_MODEL`) answer. If it is over its
quota or overloaded, `GEMINI_BACKUP_MODEL` is asked instead. Without a key, answers come
from templates filled with the same data.

### Why it cannot invent a status

- **Tool calls:** the model has to look the order up before it can reply. The tools are
  read-only and run with the caller's permissions, so no question can reach someone
  else's order.
- **Grounding check:** the reply is compared with what the tools returned. Numbers must
  appear in the data, claims about status, lateness or causes must match it, and "soon"
  needs an ETA behind it.
- **Fallback:** a reply that fails the check is replaced by a template, as is a timeout or
  a question neither model could take. `answered_by` says which one answered.
- **Real status:** `order.status` always comes from the database, not from the text.

Questions and the looked-up facts (order ids, status, total, ETA, restaurant name,
cancellation reason) are sent to Google when a key is set. Names of customers and
riders, locations and tokens are not.

### Delay reasons

`GET /api/support/delays?hours=1` lists late orders for admins, with totals per reason.
It covers orders in progress and those delivered within the last `hours`.

Each stage of an order is compared with how long it should take. Time saved in one
finished stage makes up for time lost in another. The reason is the stage that overran most:

| Reason | Expected |
| --- | --- |
| `RESTAURANT_SLOW_TO_ACCEPT` | 5 minutes from payment |
| `KITCHEN_DELAY` | 15 minutes from acceptance |
| `NO_RIDER_AVAILABLE`, `RIDERS_DECLINED` | 1 minute to assign a rider |
| `RIDER_SLOW_TO_PICKUP` | Ride to the restaurant plus a 2 minute stop |
| `SLOW_DELIVERY` | Ride to the customer |
| `RIDER_OFFLINE` | Same as the two above, when the rider has stopped sending locations |

These come from fixed rules rather than the model, so the same order always gets the
same reason.

## Rate limits

| Requests | Limit per minute |
| --- | --- |
| Signed-in requests | 1200 per user (`RATE_LIMIT_PER_MINUTE`) |
| `POST /api/support/ask` | 30 per user (`SUPPORT_LIMIT_PER_MINUTE`) |
| `POST /api/auth/login` | 20 per account |
| `POST /api/auth/register` | 120 per address |

Over the limit, requests get `429 RATE_LIMITED` with a `Retry-After` header. Limits are
per user because many riders can share one address. The general limit is counted in
memory by each instance, which keeps pings cheap. The others are counted in Redis and
hold across instances; if Redis is down, those requests are let through.

## Simulator

```bash
npm run simulate                                     # 200 orders, 100 riders
npm run simulate -- --orders 300 --window 20 --speed 60
npm run simulate -- --url https://your-deployment
```

Riders move, ping every 5 seconds, and accept, reject or ignore offers (some accept
twice) while customers order and follow along. At the end it checks on the server that
every order was delivered by the one rider who accepted it and that nobody carried too
much. It exits with 1 if anything is wrong. The server needs `EVAL_HOOKS_ENABLED=true`
and the same `PAYMENT_WEBHOOK_SECRET`.

Results with 300 orders and 100 riders, who check for offers once a second:

| Server | Orders placed over | Delivered | Double assigned | Highest load | Time to offer |
| --- | --- | --- | --- | --- | --- |
| Live, free plan (0.1 CPU) | 115 s | 300 | 0 | 2 of 2 | 0.9 s median, 2.4 s p95 |
| Laptop | 20 s | 300 | 0 | 2 of 2 | 0.7 s median, 3.1 s p95 |

## Deployment

The image needs only Postgres and Redis. Migrations run on startup.

```bash
docker compose --profile app up --build   # everything in containers, on port 3000
```

`render.yaml` sets up the API, Postgres and Redis on [Render](https://render.com): choose
**New > Blueprint** and pick this repository. It generates `JWT_SECRET` and
`ADMIN_PASSWORD`, and asks for the optional `GEMINI_API_KEY`.

On any other host, set these:

| Variable | Value |
| --- | --- |
| `DATABASE_URL`, `REDIS_URL` | Connection strings. Redis must use the `noeviction` policy |
| `JWT_SECRET`, `ADMIN_PASSWORD` | Long random strings |
| `PAYMENT_WEBHOOK_SECRET` | Shared with the payment provider |
| `EVAL_HOOKS_ENABLED` | `true` only where the test hooks are wanted |
| `GEMINI_API_KEY` | Optional; support answers use templates without it |

[`.env.example`](.env.example) lists the remaining settings and their defaults.

`GET /health` checks Postgres and Redis. On `SIGTERM` the server ends open streams and
finishes current work before it exits.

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
riders, restaurants and customers and returns a token for each. Restaurants are
placed at `near` (within 50 m) and customers within 2 km of it. Riders are offline
until their first location ping. When disabled, `/api/eval/*` returns 404.
