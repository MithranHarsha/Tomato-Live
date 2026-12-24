CREATE TABLE offers (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     UUID NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  rider_id     UUID NOT NULL REFERENCES riders (id) ON DELETE CASCADE,
  -- WITHDRAWN: the order was cancelled while the offer was open.
  status       TEXT NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'WITHDRAWN')),
  distance_m   DOUBLE PRECISION NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at   TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ
);

-- An order is offered to one rider at a time, and can be accepted only once.
CREATE UNIQUE INDEX offers_one_pending_per_order ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX offers_one_accepted_per_order ON offers (order_id) WHERE status = 'ACCEPTED';

CREATE INDEX offers_order_idx ON offers (order_id, rider_id);
CREATE INDEX offers_rider_pending_idx ON offers (rider_id) WHERE status = 'PENDING';
