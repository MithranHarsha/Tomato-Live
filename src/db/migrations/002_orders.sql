CREATE TABLE orders (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     UUID NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
  restaurant_id   UUID NOT NULL REFERENCES restaurants (id) ON DELETE CASCADE,
  -- A single nullable column: an order can only ever point at one rider.
  rider_id        UUID REFERENCES riders (id),
  status          TEXT NOT NULL DEFAULT 'PLACED'
                  CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status  TEXT NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING', 'PAID')),
  -- Money is stored in minor units (1/100) to avoid floating point drift.
  total_minor     BIGINT NOT NULL CHECK (total_minor > 0),
  delivery_lat    DOUBLE PRECISION NOT NULL CHECK (delivery_lat BETWEEN -90 AND 90),
  delivery_lng    DOUBLE PRECISION NOT NULL CHECK (delivery_lng BETWEEN -180 AND 180),
  notes           TEXT,
  idempotency_key TEXT NOT NULL,
  request_hash    TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Keys are scoped to the customer. This index is what stops duplicate orders,
  -- including when identical requests arrive at the same instant.
  CONSTRAINT orders_idempotency_unique UNIQUE (customer_id, idempotency_key),
  CONSTRAINT orders_paid_before_accept CHECK (status IN ('PLACED', 'CANCELLED') OR payment_status = 'PAID'),
  CONSTRAINT orders_rider_before_pickup CHECK (status NOT IN ('PICKED_UP', 'DELIVERED') OR rider_id IS NOT NULL)
);

CREATE INDEX orders_restaurant_idx ON orders (restaurant_id, created_at DESC);
CREATE INDEX orders_rider_active_idx ON orders (rider_id) WHERE status IN ('READY', 'PICKED_UP');
-- Orders waiting for a rider, oldest first.
CREATE INDEX orders_awaiting_rider_idx ON orders (updated_at) WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE order_items (
  order_id         UUID NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  position         INTEGER NOT NULL,
  name             TEXT NOT NULL,
  quantity         INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_minor BIGINT NOT NULL CHECK (unit_price_minor > 0),
  PRIMARY KEY (order_id, position)
);

-- Append-only status history: who moved the order, when and why.
CREATE TABLE order_events (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id    UUID NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  from_status TEXT,
  to_status   TEXT NOT NULL,
  actor_id    UUID,
  actor_role  TEXT NOT NULL,
  reason      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX order_events_order_idx ON order_events (order_id, id);
