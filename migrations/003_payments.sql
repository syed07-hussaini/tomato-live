-- One row per payment event. The provider's event id is the primary key, so an event can only count once.
CREATE TABLE payment_events (
  id           text PRIMARY KEY,
  order_id     uuid NOT NULL REFERENCES orders(id),
  amount_paise int NOT NULL,
  outcome      text NOT NULL CHECK (outcome IN ('PAID', 'ALREADY_PAID', 'REFUND_DUE')),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payment_events_by_order ON payment_events (order_id);
