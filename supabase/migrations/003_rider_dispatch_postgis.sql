-- ============================================================================
-- Nítòsí PostgreSQL Schema Extension
-- Migration: 003_rider_dispatch_postgis
--
-- Preserves existing users, businesses, orders, payments, delivery_partners,
-- and delivery_requests tables without deleting or recreating any table.
-- Adds:
--   - RIDER role boundary support & Better Auth identity linking columns
--   - rider_profiles (1-to-1 with users.id)
--   - rider_verification_documents & private rider_verification_photo_blobs
--   - rider_latest_location (geospatial coordinates + optional PostGIS GiST)
--   - rider_location_history (retention-bounded GPS trail)
--   - dispatch_cycles & delivery_offers (persistent wave-based dispatch)
--   - dispatch_audit_events (observability & candidate scoring logs)
--   - emergency_incidents (SOS, accident, breakdown, rescue dispatch)
--   - Extends delivery_requests with rider_id and lifecycle timestamps
-- ============================================================================

-- 1. Safely extend users & user_sessions role constraints to support 'RIDER'
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users
  ADD CONSTRAINT users_role_check
  CHECK (role IN ('CUSTOMER', 'MERCHANT_OWNER', 'MERCHANT_STAFF', 'ADMIN', 'RIDER'));

ALTER TABLE user_sessions DROP CONSTRAINT IF EXISTS user_sessions_role_check;
ALTER TABLE user_sessions
  ADD CONSTRAINT user_sessions_role_check
  CHECK (role IN ('CUSTOMER', 'MERCHANT_OWNER', 'MERCHANT_STAFF', 'ADMIN', 'RIDER'));

-- 2. Rider profiles (explicit rider identity & permission boundary)
CREATE TABLE IF NOT EXISTS rider_profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  residential_address TEXT NOT NULL DEFAULT '',
  operating_area TEXT NOT NULL DEFAULT 'Oke-Fia',
  vehicle_type TEXT NOT NULL DEFAULT 'MOTORCYCLE' CHECK (vehicle_type IN ('MOTORCYCLE')),
  plate_number TEXT NOT NULL DEFAULT '',
  vehicle_model TEXT NOT NULL DEFAULT 'Bajaj Boxer BM150',
  emergency_contact_name TEXT NOT NULL DEFAULT '',
  emergency_contact_phone TEXT NOT NULL DEFAULT '',
  verification_status TEXT NOT NULL DEFAULT 'NOT_SUBMITTED'
    CHECK (verification_status IN ('NOT_SUBMITTED', 'PENDING_REVIEW', 'APPROVED', 'REJECTED', 'SUSPENDED')),
  availability_status TEXT NOT NULL DEFAULT 'OFFLINE'
    CHECK (availability_status IN ('OFFLINE', 'ONLINE', 'ON_DELIVERY')),
  operational_state TEXT NOT NULL DEFAULT 'OFFLINE'
    CHECK (operational_state IN (
      'OFFLINE',
      'ONLINE_AVAILABLE',
      'OFFER_RECEIVED',
      'DELIVERY_ACCEPTED',
      'TRAVELLING_TO_PICKUP',
      'AT_PICKUP',
      'TRAVELLING_TO_CUSTOMER',
      'DELIVERY_COMPLETED'
    )),
  location_permission_granted BOOLEAN NOT NULL DEFAULT FALSE,
  approved_at TIMESTAMPTZ,
  approved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  rejected_at TIMESTAMPTZ,
  rejection_reason TEXT,
  suspended_at TIMESTAMPTZ,
  suspension_reason TEXT,
  last_active_at TIMESTAMPTZ,
  idle_since_at TIMESTAMPTZ,
  completed_deliveries_count INTEGER NOT NULL DEFAULT 0,
  declined_offers_count INTEGER NOT NULL DEFAULT 0,
  expired_offers_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS full_name TEXT NOT NULL DEFAULT '';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS phone TEXT NOT NULL DEFAULT '';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS residential_address TEXT NOT NULL DEFAULT '';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS operating_area TEXT NOT NULL DEFAULT 'Oke-Fia';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS vehicle_type TEXT NOT NULL DEFAULT 'MOTORCYCLE';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS plate_number TEXT NOT NULL DEFAULT '';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS vehicle_model TEXT NOT NULL DEFAULT 'Bajaj Boxer BM150';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS emergency_contact_name TEXT NOT NULL DEFAULT '';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS emergency_contact_phone TEXT NOT NULL DEFAULT '';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'NOT_SUBMITTED';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS availability_status TEXT NOT NULL DEFAULT 'OFFLINE';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS operational_state TEXT NOT NULL DEFAULT 'OFFLINE';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS location_permission_granted BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS approved_by TEXT;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS rejection_reason TEXT;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS suspension_reason TEXT;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS idle_since_at TIMESTAMPTZ;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS completed_deliveries_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS declined_offers_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS expired_offers_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_rider_profiles_status
  ON rider_profiles (verification_status, availability_status, operating_area);

-- 3. Rider verification documents & private binary storage
CREATE TABLE IF NOT EXISTS rider_verification_documents (
  id TEXT PRIMARY KEY,
  rider_id TEXT NOT NULL REFERENCES rider_profiles(id) ON DELETE CASCADE,
  document_type TEXT NOT NULL CHECK (document_type IN ('MOTORCYCLE_OWNERSHIP', 'PROFILE_PHOTO')),
  original_filename TEXT NOT NULL,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
  storage_path TEXT NOT NULL UNIQUE,
  verification_status TEXT NOT NULL DEFAULT 'PENDING_REVIEW'
    CHECK (verification_status IN ('NOT_SUBMITTED', 'PENDING_REVIEW', 'APPROVED', 'REJECTED', 'SUSPENDED')),
  reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  rejection_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS rider_id TEXT;
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS document_type TEXT NOT NULL DEFAULT 'MOTORCYCLE_OWNERSHIP';
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS original_filename TEXT NOT NULL DEFAULT '';
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS mime_type TEXT NOT NULL DEFAULT 'image/jpeg';
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS size_bytes INTEGER NOT NULL DEFAULT 1;
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS storage_path TEXT;
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'PENDING_REVIEW';
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS reviewed_by TEXT;
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS rejection_reason TEXT;
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_rider_verif_docs_rider
  ON rider_verification_documents (rider_id, created_at DESC);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
    WHERE n.nspname = current_schema()
      AND c.relname = 'rider_verification_documents'
      AND i.indisunique
      AND array_length(i.indkey, 1) = 1
      AND a.attname = 'storage_path'
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS idx_rider_verif_docs_storage_path
      ON rider_verification_documents (storage_path);
  END IF;
EXCEPTION
  WHEN unique_violation THEN
    NULL;
END $$;

CREATE TABLE IF NOT EXISTS rider_verification_photo_blobs (
  storage_path TEXT PRIMARY KEY,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'rider_verification_photo_blobs'::regclass
      AND contype = 'f'
  ) AND EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
    WHERE n.nspname = current_schema()
      AND c.relname = 'rider_verification_documents'
      AND i.indisunique
      AND array_length(i.indkey, 1) = 1
      AND a.attname = 'storage_path'
  ) THEN
    ALTER TABLE rider_verification_photo_blobs
      ADD CONSTRAINT fk_rider_verification_photo_blobs_doc
      FOREIGN KEY (storage_path)
      REFERENCES rider_verification_documents(storage_path)
      ON DELETE CASCADE;
  END IF;
END $$;

ALTER TABLE rider_verification_photo_blobs ADD COLUMN IF NOT EXISTS mime_type TEXT NOT NULL DEFAULT 'image/jpeg';
ALTER TABLE rider_verification_photo_blobs ADD COLUMN IF NOT EXISTS size_bytes INTEGER NOT NULL DEFAULT 1;
ALTER TABLE rider_verification_photo_blobs ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 4. Rider latest location (separate from rider_profiles so GPS updates never lock profile rows)
CREATE TABLE IF NOT EXISTS rider_latest_location (
  rider_id TEXT PRIMARY KEY REFERENCES rider_profiles(id) ON DELETE CASCADE,
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  accuracy_meters DOUBLE PRECISION NOT NULL DEFAULT 15,
  heading_degrees DOUBLE PRECISION,
  speed_mps DOUBLE PRECISION,
  recorded_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  active_delivery_id TEXT
);

ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS accuracy_meters DOUBLE PRECISION NOT NULL DEFAULT 15;
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS heading_degrees DOUBLE PRECISION;
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS speed_mps DOUBLE PRECISION;
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS active_delivery_id TEXT;

CREATE INDEX IF NOT EXISTS idx_rider_latest_location_coords
  ON rider_latest_location (latitude, longitude, received_at DESC);

-- 5. Retention-bounded rider location history (purged periodically by jobScheduler)
CREATE TABLE IF NOT EXISTS rider_location_history (
  id TEXT PRIMARY KEY,
  rider_id TEXT NOT NULL REFERENCES rider_profiles(id) ON DELETE CASCADE,
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  accuracy_meters DOUBLE PRECISION NOT NULL DEFAULT 15,
  heading_degrees DOUBLE PRECISION,
  speed_mps DOUBLE PRECISION,
  active_delivery_id TEXT,
  recorded_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS rider_id TEXT;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS accuracy_meters DOUBLE PRECISION NOT NULL DEFAULT 15;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS heading_degrees DOUBLE PRECISION;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS speed_mps DOUBLE PRECISION;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS active_delivery_id TEXT;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_rider_location_history_rider_time
  ON rider_location_history (rider_id, received_at DESC);

-- 6. Extend existing delivery_requests to support direct rider assignment + lifecycle timestamps
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS partner_id TEXT;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'REQUESTED';
ALTER TABLE delivery_requests ALTER COLUMN partner_id DROP NOT NULL;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS rider_id TEXT REFERENCES rider_profiles(id) ON DELETE SET NULL;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS arrived_pickup_at TIMESTAMPTZ;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS picked_up_at TIMESTAMPTZ;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS arrived_dropoff_at TIMESTAMPTZ;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS emergency_status TEXT;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS estimated_earnings_kobo INTEGER NOT NULL DEFAULT 60000;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS estimated_minutes INTEGER NOT NULL DEFAULT 30;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS is_approaching_destination BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS proof_note TEXT;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS issue_report TEXT;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_delivery_requests_rider
  ON delivery_requests (rider_id, status);

-- 7. Persistent dispatch cycles & offer waves
CREATE TABLE IF NOT EXISTS dispatch_cycles (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  current_wave INTEGER NOT NULL DEFAULT 1,
  current_radius_meters INTEGER NOT NULL DEFAULT 2000,
  status TEXT NOT NULL DEFAULT 'SEARCHING'
    CHECK (status IN ('SEARCHING', 'ASSIGNED', 'ESCALATED_TO_OPS', 'CANCELLED', 'EMERGENCY_RESCUE')),
  is_emergency_rescue BOOLEAN NOT NULL DEFAULT FALSE,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  next_wave_at TIMESTAMPTZ,
  assigned_rider_id TEXT REFERENCES rider_profiles(id) ON DELETE SET NULL,
  assigned_at TIMESTAMPTZ,
  escalation_reason TEXT,
  candidates_snapshot_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS order_id TEXT;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS current_wave INTEGER NOT NULL DEFAULT 1;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS current_radius_meters INTEGER NOT NULL DEFAULT 2000;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'SEARCHING';
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS is_emergency_rescue BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS next_wave_at TIMESTAMPTZ;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS assigned_rider_id TEXT;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS escalation_reason TEXT;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS candidates_snapshot_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_dispatch_cycles_active
  ON dispatch_cycles (status, next_wave_at);

CREATE TABLE IF NOT EXISTS delivery_offers (
  id TEXT PRIMARY KEY,
  dispatch_cycle_id TEXT NOT NULL REFERENCES dispatch_cycles(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id TEXT NOT NULL REFERENCES rider_profiles(id) ON DELETE CASCADE,
  dispatch_wave INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED')),
  estimated_pickup_seconds INTEGER NOT NULL,
  estimated_pickup_distance_meters INTEGER NOT NULL,
  estimated_earnings_kobo INTEGER NOT NULL DEFAULT 60000,
  is_emergency_rescue BOOLEAN NOT NULL DEFAULT FALSE,
  ranking_summary TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ,
  declined_at TIMESTAMPTZ
);

ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS dispatch_cycle_id TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS order_id TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS rider_id TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS dispatch_wave INTEGER NOT NULL DEFAULT 1;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS estimated_pickup_seconds INTEGER NOT NULL DEFAULT 300;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS estimated_pickup_distance_meters INTEGER NOT NULL DEFAULT 1000;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS estimated_earnings_kobo INTEGER NOT NULL DEFAULT 60000;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS is_emergency_rescue BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS ranking_summary TEXT NOT NULL DEFAULT '';
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS responded_at TIMESTAMPTZ;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS declined_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_delivery_offers_rider_status
  ON delivery_offers (rider_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_delivery_offers_order_status
  ON delivery_offers (order_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_delivery_offers_unique_active_rider_order
  ON delivery_offers (order_id, rider_id)
  WHERE status = 'PENDING';

-- 8. Dispatch observability & diagnostics log
CREATE TABLE IF NOT EXISTS dispatch_audit_events (
  id TEXT PRIMARY KEY,
  dispatch_cycle_id TEXT REFERENCES dispatch_cycles(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  dispatch_wave INTEGER,
  rider_id TEXT REFERENCES rider_profiles(id) ON DELETE SET NULL,
  details_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS dispatch_cycle_id TEXT;
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS order_id TEXT;
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS event_type TEXT NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS dispatch_wave INTEGER;
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS rider_id TEXT;
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS details_json JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_dispatch_audit_order
  ON dispatch_audit_events (order_id, created_at DESC);

-- 9. Emergency SOS & rescue dispatch incidents
CREATE TABLE IF NOT EXISTS emergency_incidents (
  id TEXT PRIMARY KEY,
  rider_id TEXT NOT NULL REFERENCES rider_profiles(id) ON DELETE CASCADE,
  delivery_id TEXT REFERENCES delivery_requests(id) ON DELETE SET NULL,
  order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  incident_type TEXT NOT NULL CHECK (
    incident_type IN ('ACCIDENT', 'MEDICAL', 'VEHICLE_BREAKDOWN', 'SECURITY_THREAT', 'PHARMACY_URGENT_ISSUE')
  ),
  severity TEXT NOT NULL DEFAULT 'CRITICAL' CHECK (severity IN ('HIGH', 'CRITICAL')),
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ACKNOWLEDGED', 'RESCUE_DISPATCHED', 'RESOLVED')),
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  description TEXT NOT NULL,
  rescue_dispatch_triggered BOOLEAN NOT NULL DEFAULT FALSE,
  rescue_offer_id TEXT,
  acknowledged_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  acknowledged_at TIMESTAMPTZ,
  resolved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ,
  resolution_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS rider_id TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS delivery_id TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS order_id TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS incident_type TEXT NOT NULL DEFAULT 'VEHICLE_BREAKDOWN';
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS severity TEXT NOT NULL DEFAULT 'CRITICAL';
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'OPEN';
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS rescue_dispatch_triggered BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS rescue_offer_id TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS acknowledged_by TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMPTZ;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS resolved_by TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS resolution_note TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_emergency_incidents_status
  ON emergency_incidents (status, created_at DESC);

-- 10. Row Level Security enabled (zero public anon policies; backend owns all access)
ALTER TABLE rider_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE rider_verification_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE rider_verification_photo_blobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE rider_latest_location ENABLE ROW LEVEL SECURITY;
ALTER TABLE rider_location_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispatch_cycles ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispatch_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE emergency_incidents ENABLE ROW LEVEL SECURITY;
