-- ============================================================================
-- Nítòsí Rider PostgreSQL Migration
-- Migration: 010_auth_otp_and_email_verification
--
-- Purpose (idempotent; safe on both fresh dev databases and shared Supabase DB
-- where nitosi's 010_tracking_otp_alerts_and_push may already have been applied):
--   1. Adds email verification columns on users (existing rows default TRUE;
--      new email/password signups explicitly start with email_verified = FALSE).
--   2. Adds auth_otp_codes (hashed, purpose-bound, rate-limited 6-digit OTPs).
-- ============================================================================

ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS auth_otp_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('EMAIL_VERIFY', 'PASSWORD_RESET')),
  code_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  requested_ip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_auth_otp_lookup
  ON auth_otp_codes (LOWER(email), purpose, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_auth_otp_user
  ON auth_otp_codes (user_id, purpose, created_at DESC);

ALTER TABLE auth_otp_codes ENABLE ROW LEVEL SECURITY;
