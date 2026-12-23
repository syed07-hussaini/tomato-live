-- load = slots in use: pending offers + assigned orders not yet delivered or cancelled.
ALTER TABLE riders ADD COLUMN load int NOT NULL DEFAULT 0;
UPDATE riders r SET load = (
  SELECT count(*) FROM orders o WHERE o.rider_id = r.user_id AND o.status IN ('READY', 'PICKED_UP'));
-- Even a bug in the code cannot put a rider over capacity: the database refuses the write.
ALTER TABLE riders ADD CONSTRAINT load_within_capacity CHECK (load BETWEEN 0 AND capacity);

ALTER TABLE orders
  ADD COLUMN dispatch_tried_at timestamptz,
  ADD CONSTRAINT no_rider_before_ready CHECK (rider_id IS NULL OR status NOT IN ('PLACED', 'ACCEPTED'));
CREATE INDEX orders_waiting_for_rider ON orders (created_at) WHERE status = 'READY' AND rider_id IS NULL;

-- Rows are never deleted: they are the history that decides who is asked next.
CREATE TABLE offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders(id),
  rider_id     uuid NOT NULL REFERENCES riders(user_id),
  status       text NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED')),
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz,
  CHECK ((status = 'PENDING') = (responded_at IS NULL))
);
-- At most one live offer per order, so two riders can never hold the same order.
CREATE UNIQUE INDEX one_live_offer_per_order ON offers (order_id) WHERE status IN ('PENDING', 'ACCEPTED');
CREATE INDEX offers_history ON offers (order_id, rider_id);
CREATE INDEX offers_pending_by_rider ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX offers_pending_by_expiry ON offers (expires_at) WHERE status = 'PENDING';
