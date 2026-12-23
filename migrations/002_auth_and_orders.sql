-- Test actors have no email: they receive a token directly and cannot log in with a password.
ALTER TABLE users
  ADD COLUMN email         text UNIQUE,
  ADD COLUMN password_hash text,
  ADD COLUMN lat           double precision CHECK (lat BETWEEN -90 AND 90),
  ADD COLUMN lng           double precision CHECK (lng BETWEEN -180 AND 180),
  ADD CONSTRAINT login_is_complete CHECK ((email IS NULL) = (password_hash IS NULL)),
  ADD CONSTRAINT location_is_complete CHECK ((lat IS NULL) = (lng IS NULL)),
  ADD CONSTRAINT restaurant_has_location CHECK (role <> 'restaurant' OR lat IS NOT NULL);

CREATE TABLE riders (
  user_id  uuid PRIMARY KEY REFERENCES users(id),
  capacity int NOT NULL CHECK (capacity > 0)
);

CREATE TABLE orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid NOT NULL REFERENCES users(id),
  restaurant_id   uuid NOT NULL REFERENCES users(id),
  rider_id        uuid REFERENCES riders(user_id),
  status          text NOT NULL DEFAULT 'PLACED'
                  CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status  text NOT NULL DEFAULT 'PENDING'
                  CHECK (payment_status IN ('PENDING', 'PAID', 'REFUND_DUE')),
  items           jsonb NOT NULL,
  total_paise     int NOT NULL CHECK (total_paise > 0), -- whole paise: decimals like 0.1 are not exact in floats
  drop_lat        double precision NOT NULL,
  drop_lng        double precision NOT NULL,
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  -- The rule that makes duplicate orders impossible, even for requests arriving at the same moment.
  UNIQUE (customer_id, idempotency_key),
  CHECK (status NOT IN ('PICKED_UP', 'DELIVERED') OR rider_id IS NOT NULL)
);

-- One row per status change: the order's timeline.
CREATE TABLE order_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id),
  from_status text,
  to_status   text NOT NULL,
  actor_id    uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_events_by_order ON order_events (order_id, id);
