-- Explicit isolation column separating simulated/seeded demo records from live production data
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS slug TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'NOT_SUBMITTED';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS availability_status TEXT NOT NULL DEFAULT 'OFFLINE';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_number TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_reference TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS order_id TEXT;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS rider_id TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS order_id TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_users_is_demo ON users (is_demo);
CREATE INDEX IF NOT EXISTS idx_rider_profiles_demo_status
  ON rider_profiles (is_demo, verification_status, availability_status);
CREATE INDEX IF NOT EXISTS idx_orders_is_demo_created
  ON orders (is_demo, created_at DESC);

-- Non-destructive backfill tagging only known legacy seeded demo records
UPDATE businesses
SET is_demo = TRUE
WHERE slug IN (
  'oluyole-care-pharmacy-oke-fia',
  'alafia-communal-pharmacy-olaiya',
  'ibukun-oluwa-pharmacy-oja-oba',
  'ori-olokun-heritage-kitchen-dada-estate',
  'asawa-contemporary-bistro-lameco',
  'odua-botanical-home-goods-alekuwodo'
);

UPDATE users
SET is_demo = TRUE
WHERE LOWER(email) IN (
  'ada.customer@nitosi.ng',
  'pharmacist@oluyolecare.ng',
  'desk@alafiacommunal.ng',
  'kitchen@oriolokun.ng',
  'orders@asawabistro.ng',
  'rider.tunde@nitosi.ng',
  'rider.sadiq@nitosi.ng',
  'rider.kunle@nitosi.ng',
  'rider.damilola@nitosi.ng'
);

UPDATE rider_profiles
SET is_demo = TRUE
WHERE user_id IN (SELECT id FROM users WHERE is_demo = TRUE);

UPDATE orders
SET is_demo = TRUE
WHERE order_number IN ('ORD-OSG-2081', 'ORD-OSG-3014')
   OR payment_reference LIKE 'FLW-NIT-%-DEMO'
   OR payment_reference LIKE 'PSK-NIT-%-DEMO'
   OR payment_reference LIKE 'SIM-%'
   OR order_number LIKE 'ORD-OPS-%';

UPDATE dispatch_cycles
SET is_demo = TRUE
WHERE order_id IN (SELECT id FROM orders WHERE is_demo = TRUE);

UPDATE emergency_incidents
SET is_demo = TRUE
WHERE rider_id IN (SELECT id FROM rider_profiles WHERE is_demo = TRUE)
   OR order_id IN (SELECT id FROM orders WHERE is_demo = TRUE);
