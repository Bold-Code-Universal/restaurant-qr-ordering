-- Applied to Neon project restaurant-qr-ordering / main / neondb.
-- This file documents the app's incremental schema additions.
ALTER TABLE dining_tables ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;
UPDATE dining_tables SET is_active = (id <= 2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_verified boolean NOT NULL DEFAULT false;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS verified_at bigint;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS kitchen_sent_at bigint;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS edited_at bigint;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS total_amount numeric(12,2) NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancel_reason text;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method text;
CREATE TABLE IF NOT EXISTS table_sessions (table_id integer PRIMARY KEY REFERENCES dining_tables(id) ON DELETE CASCADE, session_no integer NOT NULL, token_hash text, claimed_at bigint, last_activity_at bigint, expires_at bigint, locked_order_id integer REFERENCES orders(id), active boolean NOT NULL DEFAULT false, updated_at bigint NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS payments (id bigserial PRIMARY KEY, order_id integer NOT NULL REFERENCES orders(id), table_id integer NOT NULL REFERENCES dining_tables(id), amount numeric(12,2) NOT NULL, method text NOT NULL CHECK (method IN ('cash','card','upi')), received_at bigint NOT NULL, received_by text NOT NULL DEFAULT 'admin');
CREATE TABLE IF NOT EXISTS admin_audit (id bigserial PRIMARY KEY, action text NOT NULL, table_id integer, order_id integer, detail jsonb NOT NULL DEFAULT '{}'::jsonb, created_at bigint NOT NULL);
CREATE INDEX IF NOT EXISTS orders_status_created_idx ON orders(status, created_at DESC);
CREATE INDEX IF NOT EXISTS payments_received_idx ON payments(received_at DESC);
