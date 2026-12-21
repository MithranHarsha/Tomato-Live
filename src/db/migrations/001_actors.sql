CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  role          TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name          TEXT NOT NULL,
  email         TEXT UNIQUE,
  password_hash TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX users_role_idx ON users (role);

-- Restaurant profile: one row per restaurant user (same id).
CREATE TABLE restaurants (
  id         UUID PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  lat        DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng        DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
  is_open    BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Rider profile. active_orders <= capacity is enforced by the database so that
-- no code path (including concurrent accepts) can overload a rider.
CREATE TABLE riders (
  id            UUID PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  capacity      INTEGER NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  active_orders INTEGER NOT NULL DEFAULT 0,
  online        BOOLEAN NOT NULL DEFAULT false,
  last_lat      DOUBLE PRECISION,
  last_lng      DOUBLE PRECISION,
  last_seen_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT riders_load_within_capacity CHECK (active_orders >= 0 AND active_orders <= capacity)
);

-- Customer profile with a default delivery location.
CREATE TABLE customers (
  id         UUID PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  lat        DOUBLE PRECISION CHECK (lat BETWEEN -90 AND 90),
  lng        DOUBLE PRECISION CHECK (lng BETWEEN -180 AND 180),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
