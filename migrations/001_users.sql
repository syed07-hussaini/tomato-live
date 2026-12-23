-- Everyone who can log in. The role decides what they may do.
CREATE TABLE users (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role       text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
