-- ============================================================================
-- Nítòsí PostgreSQL Migration
-- Migration: 007_realtime_rls_and_diagnostics
--
-- Purpose:
--   Separates RLS enablement from SELECT policy creation on `realtime.messages`
--   so an insufficient-privilege error on `ALTER TABLE` (common in Supabase
--   where `realtime.messages` already has RLS enabled and is owned by
--   `supabase_admin` / `supabase_realtime_admin`) does not skip creating the
--   `nitosi_rider_private_realtime_read` policy.
--   Note: If the migration connection role does not own `realtime.messages`,
--   execute the CREATE POLICY statement directly in Supabase Dashboard -> SQL Editor.
-- ============================================================================

DO $$
DECLARE
  v_rls_enabled BOOLEAN;
BEGIN
  SELECT c.relrowsecurity
    INTO v_rls_enabled
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'realtime'
     AND c.relname = 'messages'
   LIMIT 1;

  IF FOUND AND COALESCE(v_rls_enabled, FALSE) = FALSE THEN
    BEGIN
      ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
    EXCEPTION
      WHEN insufficient_privilege OR undefined_table OR undefined_object THEN
        RAISE NOTICE 'Skipped ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY due to role privileges; run in Supabase SQL Editor if RLS is disabled.';
    END;
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'realtime'
      AND table_name = 'messages'
  ) THEN
    BEGIN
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
        RAISE NOTICE 'Could not create realtime.messages SELECT policy from migration role; run CREATE POLICY nitosi_rider_private_realtime_read in Supabase SQL Editor.';
    END;
  END IF;
END $$;
