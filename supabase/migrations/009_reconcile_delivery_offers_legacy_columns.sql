-- Migration 009: Reconcile legacy dispatch/offer schema drift without data loss
--
-- Root cause addressed:
--   Legacy pre-003 Supabase tables contained `delivery_offers.assignment_id NOT NULL`
--   without a default value, even though Nítòsí's authoritative dispatch lifecycle creates
--   assignments in `delivery_requests` ONLY upon rider acceptance (`acceptDeliveryOffer`).
--   Because `003` used CREATE TABLE IF NOT EXISTS + ADD COLUMN IF NOT EXISTS, legacy
--   non-canonical NOT NULL constraints (like `assignment_id`) persisted and caused
--   PostgreSQL 23502 errors on every automatic wave, GPS recovery retry, and manual admin dispatch.
--
-- This migration safely:
--   1. Drops NOT NULL on `delivery_offers.assignment_id` if present (preserving existing values & FKs).
--   2. Relaxes any other non-canonical legacy NOT NULL columns without defaults across
--      `delivery_offers`, `dispatch_cycles`, `delivery_requests`, and `dispatch_audit_events`.
--   3. Ensures canonical columns & defaults exist on dispatch tables.
--   4. Reconciles canonical CHECK constraints (`delivery_offers.status`, `delivery_offers.dispatch_source`,
--      `dispatch_cycles.status`, `delivery_requests.status`) and cleans up any stranded pre-fix
--      `dispatch_cycles` rows missing `next_wave_at`.

-- 1. Explicitly relax legacy `delivery_offers.assignment_id` NOT NULL constraint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'delivery_offers'
      AND column_name = 'assignment_id'
      AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE delivery_offers ALTER COLUMN assignment_id DROP NOT NULL;
  END IF;
END $$;

-- 2. Ensure delivery_requests.partner_id remains nullable for direct rider dispatch
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'delivery_requests'
      AND column_name = 'partner_id'
      AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE delivery_requests ALTER COLUMN partner_id DROP NOT NULL;
  END IF;
END $$;

-- 3. Ensure canonical columns & safe defaults exist on delivery_offers, dispatch_cycles, delivery_requests
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS dispatch_cycle_id TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS order_id TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS rider_id TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS dispatch_wave INTEGER NOT NULL DEFAULT 1;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS dispatch_source TEXT NOT NULL DEFAULT 'AUTO_WAVE';
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS dispatched_by_admin_id TEXT;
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

ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS next_wave_at TIMESTAMPTZ;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS candidates_snapshot_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 4. Drop NOT NULL on any extra legacy non-canonical columns (e.g., assignment_id, partner_id, etc.)
DO $$
DECLARE
  col_rec RECORD;
  is_canonical BOOLEAN;
BEGIN
  FOR col_rec IN
    SELECT c.table_name, c.column_name
    FROM information_schema.columns c
    WHERE c.table_schema = current_schema()
      AND c.table_name IN ('delivery_offers', 'dispatch_cycles', 'delivery_requests', 'dispatch_audit_events')
      AND c.is_nullable = 'NO'
      AND c.column_default IS NULL
      AND COALESCE(c.is_identity, 'NO') = 'NO'
      AND COALESCE(c.is_generated, 'NEVER') = 'NEVER'
      AND c.column_name <> 'id'
      AND NOT EXISTS (
        SELECT 1
        FROM pg_constraint con
        JOIN pg_class tbl ON tbl.oid = con.conrelid
        JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
        JOIN pg_attribute att ON att.attrelid = tbl.oid AND att.attnum = ANY(con.conkey)
        WHERE ns.nspname = current_schema()
          AND tbl.relname = c.table_name
          AND con.contype = 'p'
          AND att.attname = c.column_name
      )
  LOOP
    is_canonical := (
      (col_rec.table_name = 'delivery_offers' AND col_rec.column_name IN (
        'dispatch_cycle_id', 'order_id', 'rider_id', 'dispatch_wave', 'status',
        'estimated_pickup_seconds', 'estimated_pickup_distance_meters', 'estimated_earnings_kobo',
        'is_emergency_rescue', 'ranking_summary', 'dispatch_source', 'created_at', 'expires_at'
      ))
      OR (col_rec.table_name = 'dispatch_cycles' AND col_rec.column_name IN (
        'order_id', 'current_wave', 'current_radius_meters', 'status',
        'is_emergency_rescue', 'is_demo', 'candidates_snapshot_json', 'started_at', 'updated_at'
      ))
      OR (col_rec.table_name = 'delivery_requests' AND col_rec.column_name IN (
        'order_id', 'status', 'estimated_minutes', 'is_approaching_destination',
        'estimated_earnings_kobo', 'created_at', 'updated_at'
      ))
      OR (col_rec.table_name = 'dispatch_audit_events' AND col_rec.column_name IN (
        'order_id', 'event_type', 'details_json', 'created_at'
      ))
    );

    IF NOT is_canonical THEN
      EXECUTE format(
        'ALTER TABLE %I ALTER COLUMN %I DROP NOT NULL',
        col_rec.table_name,
        col_rec.column_name
      );
    END IF;
  END LOOP;
END $$;

-- 5. Reconcile CHECK constraints on delivery_offers & dispatch_cycles so stale legacy checks never reject canonical states
DO $$
DECLARE
  con_rec RECORD;
  def_lower TEXT;
BEGIN
  FOR con_rec IN
    SELECT tbl.relname AS table_name, con.conname AS constraint_name, pg_get_constraintdef(con.oid) AS def
    FROM pg_constraint con
    JOIN pg_class tbl ON tbl.oid = con.conrelid
    JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
    WHERE ns.nspname = current_schema()
      AND con.contype = 'c'
      AND tbl.relname IN ('delivery_offers', 'dispatch_cycles', 'delivery_requests')
  LOOP
    def_lower := lower(COALESCE(con_rec.def, ''));
    IF (con_rec.table_name = 'delivery_offers' AND (def_lower LIKE '%status%' OR def_lower LIKE '%dispatch_source%'))
       OR (con_rec.table_name = 'dispatch_cycles' AND def_lower LIKE '%status%')
       OR (con_rec.table_name = 'delivery_requests' AND def_lower LIKE '%status%') THEN
      EXECUTE format(
        'ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I',
        con_rec.table_name,
        con_rec.constraint_name
      );
    END IF;
  END LOOP;
END $$;

DO $$ BEGIN
  ALTER TABLE delivery_offers
    ADD CONSTRAINT delivery_offers_status_check
    CHECK (status IN ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE delivery_offers
    ADD CONSTRAINT chk_delivery_offers_dispatch_source
    CHECK (dispatch_source IN ('AUTO_WAVE', 'MANUAL_ADMIN', 'EMERGENCY_RESCUE', 'RECOVERY_RETRY'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE dispatch_cycles
    ADD CONSTRAINT dispatch_cycles_status_check
    CHECK (status IN ('SEARCHING', 'ASSIGNED', 'ESCALATED_TO_OPS', 'CANCELLED', 'EMERGENCY_RESCUE'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE delivery_requests
    ADD CONSTRAINT delivery_requests_status_check
    CHECK (status IN ('REQUESTED', 'ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'DELIVERED', 'ISSUE_REPORTED'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- 6. Recover any dispatch_cycles previously left stranded in SEARCHING with next_wave_at IS NULL
-- and 0 pending offers after earlier offer-persistence failures
UPDATE dispatch_cycles dc
SET status = 'ESCALATED_TO_OPS',
    escalation_reason = COALESCE(dc.escalation_reason, 'Recovered stranded dispatch cycle for retry.'),
    next_wave_at = COALESCE(dc.next_wave_at, NOW()),
    updated_at = NOW()
WHERE dc.status IN ('SEARCHING', 'EMERGENCY_RESCUE')
  AND dc.next_wave_at IS NULL
  AND dc.assigned_rider_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM delivery_offers df
    WHERE df.dispatch_cycle_id = dc.id AND df.status = 'PENDING'
  );
