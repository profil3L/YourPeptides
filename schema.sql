-- The API creates this automatically on first request.
-- Included so you can run it by hand in the Neon SQL editor if you'd rather.
CREATE TABLE IF NOT EXISTS protocol_state (
  id          text PRIMARY KEY,
  data        jsonb       NOT NULL,
  revision    bigint      NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
