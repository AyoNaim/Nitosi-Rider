-- ============================================================================
-- Nítòsí PostgreSQL Corrective Migration
-- Migration: 006_rider_schema_and_realtime_reconciliation
--
-- Purpose:
--   Safely reconciles any pre-existing legacy/partial rider dispatch tables
--   (even when 001–005 were previously marked applied in schema_migrations)
--   without dropping tables, resetting data, or overwriting existing records.
--   Also ensures all expected rider/dispatch indexes and Supabase Realtime
--   private channel RLS policies (when `realtime.messages` exists) are in place.
-- ============================================================================

-- 1. Rider verification documents & photo blobs (fixes missing created_at on legacy tables)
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

ALTER TABLE rider_verification_photo_blobs ADD COLUMN IF NOT EXISTS mime_type TEXT NOT NULL DEFAULT 'image/jpeg';
ALTER TABLE rider_verification_photo_blobs ADD COLUMN IF NOT EXISTS size_bytes INTEGER NOT NULL DEFAULT 1;
ALTER TABLE rider_verification_photo_blobs ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 2. Rider locations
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

-- 3. Delivery requests, dispatch cycles, delivery offers, dispatch audit events & emergencies
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS estimated_minutes INTEGER NOT NULL DEFAULT 30;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS is_approaching_destination BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS proof_note TEXT;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS issue_report TEXT;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS current_wave INTEGER NOT NULL DEFAULT 1;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS current_radius_meters INTEGER NOT NULL DEFAULT 2000;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS assigned_rider_id TEXT;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS escalation_reason TEXT;

ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS dispatch_cycle_id TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS dispatch_wave INTEGER NOT NULL DEFAULT 1;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS estimated_pickup_seconds INTEGER NOT NULL DEFAULT 300;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS estimated_pickup_distance_meters INTEGER NOT NULL DEFAULT 1000;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS estimated_earnings_kobo INTEGER NOT NULL DEFAULT 60000;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS is_emergency_rescue BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS ranking_summary TEXT NOT NULL DEFAULT '';
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS responded_at TIMESTAMPTZ;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS declined_at TIMESTAMPTZ;

ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS dispatch_cycle_id TEXT;
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS event_type TEXT NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS dispatch_wave INTEGER;
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS rider_id TEXT;
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS details_json JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_dispatch_audit_order
  ON dispatch_audit_events (order_id, created_at DESC);

ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS delivery_id TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS incident_type TEXT NOT NULL DEFAULT 'VEHICLE_BREAKDOWN';
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS severity TEXT NOT NULL DEFAULT 'CRITICAL';
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS acknowledged_by TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMPTZ;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS resolved_by TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS resolution_note TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_emergency_incidents_status
  ON emergency_incidents (status, created_at DESC);

-- 4. Order status history, verification photos & payments timestamp reconciliation
ALTER TABLE order_status_history ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE INDEX IF NOT EXISTS idx_order_status_history_order
  ON order_status_history (order_id, created_at ASC);

ALTER TABLE business_verification_photos ADD COLUMN IF NOT EXISTS original_filename TEXT NOT NULL DEFAULT '';
ALTER TABLE business_verification_photos ADD COLUMN IF NOT EXISTS mime_type TEXT NOT NULL DEFAULT 'image/jpeg';
ALTER TABLE business_verification_photos ADD COLUMN IF NOT EXISTS size_bytes INTEGER NOT NULL DEFAULT 1;
ALTER TABLE business_verification_photos ADD COLUMN IF NOT EXISTS storage_key TEXT;
ALTER TABLE business_verification_photos ADD COLUMN IF NOT EXISTS uploaded_by TEXT;
ALTER TABLE business_verification_photos ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE payments ADD COLUMN IF NOT EXISTS gateway_transaction_id TEXT;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'NGN';
ALTER TABLE payments ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE payments ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 5. Guarded Supabase Realtime RLS policy for private rider:{rider_id} broadcast channels
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'realtime'
      AND table_name = 'messages'
  ) THEN
    BEGIN
      ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;

      DROP POLICY IF EXISTS nitosi_rider_private_realtime_read ON realtime.messages;
      CREATE POLICY nitosi_rider_private_realtime_read
        ON realtime.messages
        FOR SELECT
        TO authenticated
        USING (
          realtime.topic() = ('rider:' || COALESCE(auth.jwt() ->> 'rider_id', ''))
        );
    EXCEPTION
      WHEN insufficient_privilege OR undefined_function OR undefined_object THEN
        NULL;
    END;
  END IF;
END $$;
