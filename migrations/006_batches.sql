-- Two orders that one rider carries on one route. Everything here is new or optional, so the version before this
-- one keeps working on the same tables while a deploy is running, and after going back to it.
-- Tables are locked in the order the code locks them (orders, offers, riders), so this cannot deadlock with live
-- traffic. If it has to wait longer than 5 s it fails and is tried again, instead of blocking everyone.
SET LOCAL lock_timeout = '5s';

CREATE INDEX orders_ready_by_restaurant ON orders (restaurant_id) WHERE status = 'READY';

ALTER TABLE offers
  ADD COLUMN batch_id       uuid,
  ADD COLUMN batch_position smallint CHECK (batch_position IN (1, 2)), -- which customer is visited first
  ADD CONSTRAINT batch_is_complete CHECK ((batch_id IS NULL) = (batch_position IS NULL));

CREATE TABLE batches (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id   uuid NOT NULL REFERENCES riders(user_id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id, rider_id)
);
-- The database itself refuses a batch with two riders, or with more than two orders.
ALTER TABLE offers ADD CONSTRAINT one_rider_per_batch FOREIGN KEY (batch_id, rider_id) REFERENCES batches (id, rider_id);
CREATE UNIQUE INDEX two_offers_per_batch ON offers (batch_id, batch_position) WHERE batch_id IS NOT NULL;
