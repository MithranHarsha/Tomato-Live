-- One row per provider event that was applied. The primary key is what makes
-- webhook processing idempotent: a redelivered event cannot be inserted twice.
CREATE TABLE payment_events (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL,
  order_id     UUID NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  amount_minor BIGINT NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX payment_events_order_idx ON payment_events (order_id);
