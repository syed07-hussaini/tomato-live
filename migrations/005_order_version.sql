-- A number that grows with every change a customer can see, so a reader can tell which of two copies is newer.
-- updated_at cannot do this: now() is when a transaction STARTED, so a change that waited behind a lock
-- would look older than it is.
ALTER TABLE orders ADD COLUMN version int NOT NULL DEFAULT 1;

-- A trigger, so no present or future UPDATE can forget to raise it. The row lock makes the numbers follow commit order.
CREATE FUNCTION raise_order_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER orders_version BEFORE UPDATE OF status, rider_id ON orders
  FOR EACH ROW EXECUTE FUNCTION raise_order_version();
