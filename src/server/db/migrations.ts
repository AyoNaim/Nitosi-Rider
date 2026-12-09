import { getDb, getDirectDb, type DbExecutor } from './client';
import {
  extractSafeErrorCode,
  extractSafeSchemaErrorHint,
  isDatabaseConnectivityError,
} from '../middleware/errorHandler';
import { emitStructuredLog } from '../middleware/requestLogger';

export interface PostgresMigration {
  id: string;
  sql: string;
}

export class MigrationExecutionError extends Error {
  readonly migrationId: string;
  readonly code?: string;
  readonly schemaHint?: string;
  readonly causeErr: unknown;

  constructor(migrationId: string, causeErr: unknown) {
    const code = extractSafeErrorCode(causeErr);
    const schemaHint = extractSafeSchemaErrorHint(causeErr);
    super(
      `Migration ${migrationId} failed${code ? ` (${code})` : ''}${schemaHint ? `: ${schemaHint}` : ''}`,
    );
    this.migrationId = migrationId;
    this.code = code;
    this.schemaHint = schemaHint;
    this.causeErr = causeErr;
  }
}

/**
 * Canonical PostgreSQL schema aligned with supabase/migrations/001_initial_nitosi_postgres.sql.
 * Bundled directly in TypeScript so Vercel serverless cold-start checks do not depend on
 * external filesystem .sql files inside /var/task.
 */
export const INITIAL_POSTGRES_MIGRATION_SQL = `
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT,
  password_hash TEXT,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  phone_normalized TEXT,
  is_ussd_guest BOOLEAN NOT NULL DEFAULT FALSE,
  role TEXT NOT NULL CHECK (role IN ('CUSTOMER', 'MERCHANT_OWNER', 'MERCHANT_STAFF', 'ADMIN')),
  default_area TEXT NOT NULL DEFAULT 'Oke-Fia',
  saved_address TEXT NOT NULL DEFAULT '',
  notify_sms BOOLEAN NOT NULL DEFAULT TRUE,
  notify_email BOOLEAN NOT NULL DEFAULT TRUE,
  is_suspended BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS full_name TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_normalized TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_ussd_guest BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'CUSTOMER';
ALTER TABLE users ADD COLUMN IF NOT EXISTS default_area TEXT NOT NULL DEFAULT 'Oke-Fia';
ALTER TABLE users ADD COLUMN IF NOT EXISTS saved_address TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_sms BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_email BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_suspended BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower
  ON users (LOWER(email))
  WHERE email IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_phone_normalized
  ON users (phone_normalized)
  WHERE phone_normalized IS NOT NULL;

CREATE TABLE IF NOT EXISTS user_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('CUSTOMER', 'MERCHANT_OWNER', 'MERCHANT_STAFF', 'ADMIN')),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'CUSTOMER';
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_user_sessions_user_active
  ON user_sessions (user_id, revoked_at, expires_at);

CREATE TABLE IF NOT EXISTS organisations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE organisations ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT '';
ALTER TABLE organisations ADD COLUMN IF NOT EXISTS slug TEXT;
ALTER TABLE organisations ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS organisation_memberships (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('MERCHANT_OWNER', 'MERCHANT_STAFF')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organisation_id, user_id)
);

ALTER TABLE organisation_memberships ADD COLUMN IF NOT EXISTS organisation_id TEXT;
ALTER TABLE organisation_memberships ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE organisation_memberships ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'MERCHANT_STAFF';
ALTER TABLE organisation_memberships ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS idx_org_memberships_user_unique
  ON organisation_memberships (user_id);

CREATE TABLE IF NOT EXISTS businesses (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('PHARMACY', 'RESTAURANT', 'LOCAL_BUSINESS')),
  category_label TEXT NOT NULL,
  tagline TEXT NOT NULL,
  description TEXT NOT NULL,
  verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED'
    CHECK (verification_status IN (
      'UNVERIFIED', 'PENDING', 'PENDING_REVIEW', 'VERIFIED', 'REJECTED', 'RESUBMISSION_REQUIRED', 'SUSPENDED'
    )),
  pcn_license_ref TEXT,
  superintendent_pharmacist TEXT,
  area TEXT NOT NULL,
  address TEXT NOT NULL,
  landmark TEXT NOT NULL DEFAULT '',
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  phone TEXT NOT NULL,
  email TEXT NOT NULL,
  hero_image_url TEXT NOT NULL,
  is_featured BOOLEAN NOT NULL DEFAULT FALSE,
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  hours_verified BOOLEAN NOT NULL DEFAULT FALSE,
  average_response_minutes INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE businesses ADD COLUMN IF NOT EXISTS organisation_id TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS slug TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS type TEXT NOT NULL DEFAULT 'LOCAL_BUSINESS';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS category_label TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS tagline TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS pcn_license_ref TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS superintendent_pharmacist TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS area TEXT NOT NULL DEFAULT 'Oke-Fia';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS address TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS landmark TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION NOT NULL DEFAULT 7.771;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION NOT NULL DEFAULT 4.556;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS phone TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS email TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS hero_image_url TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS is_featured BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS hours_verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS average_response_minutes INTEGER;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_businesses_type_area ON businesses (type, area);
CREATE INDEX IF NOT EXISTS idx_businesses_org ON businesses (organisation_id);
CREATE INDEX IF NOT EXISTS idx_businesses_pub ON businesses (verification_status, is_demo);
CREATE INDEX IF NOT EXISTS idx_businesses_discovery_cursor ON businesses (verification_status, is_demo, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_businesses_fts ON businesses USING GIN (
  to_tsvector('simple', coalesce(name, '') || ' ' || coalesce(category_label, '') || ' ' || coalesce(tagline, '') || ' ' || coalesce(area, ''))
);
CREATE INDEX IF NOT EXISTS idx_businesses_name_trgm ON businesses USING GIN (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_businesses_category_trgm ON businesses USING GIN (category_label gin_trgm_ops);

CREATE TABLE IF NOT EXISTS business_hours (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  day_of_week INTEGER NOT NULL CHECK (day_of_week >= 0 AND day_of_week <= 6),
  open_time TEXT NOT NULL,
  close_time TEXT NOT NULL,
  is_closed BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (business_id, day_of_week)
);

CREATE TABLE IF NOT EXISTS business_verifications (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  submitted_business_name TEXT NOT NULL DEFAULT '',
  submitted_category TEXT NOT NULL DEFAULT '',
  submitted_address TEXT NOT NULL DEFAULT '',
  submitted_area TEXT NOT NULL DEFAULT '',
  submitted_phone TEXT NOT NULL DEFAULT '',
  submitted_license_ref TEXT NOT NULL DEFAULT '',
  submitted_pharmacist_name TEXT NOT NULL DEFAULT '',
  submitted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  submitted_at TIMESTAMPTZ,
  reviewer_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  decision_status TEXT NOT NULL CHECK (decision_status IN (
    'UNVERIFIED', 'PENDING', 'PENDING_REVIEW', 'VERIFIED', 'REJECTED', 'RESUBMISSION_REQUIRED', 'SUSPENDED'
  )),
  review_note TEXT NOT NULL DEFAULT '',
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE business_verifications ADD COLUMN IF NOT EXISTS business_id TEXT;
ALTER TABLE business_verifications ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ;
ALTER TABLE business_verifications ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
ALTER TABLE business_verifications ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_business_verifications_biz
  ON business_verifications (business_id, reviewed_at DESC, submitted_at DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS business_verification_photos (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  verification_id TEXT REFERENCES business_verifications(id) ON DELETE SET NULL,
  original_filename TEXT NOT NULL,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
  storage_key TEXT NOT NULL UNIQUE,
  uploaded_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE business_verification_photos ADD COLUMN IF NOT EXISTS business_id TEXT;
ALTER TABLE business_verification_photos ADD COLUMN IF NOT EXISTS verification_id TEXT;

CREATE INDEX IF NOT EXISTS idx_verification_photos_biz
  ON business_verification_photos (business_id, verification_id);

CREATE TABLE IF NOT EXISTS business_verification_photo_blobs (
  storage_key TEXT PRIMARY KEY REFERENCES business_verification_photos(storage_key) ON DELETE CASCADE,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS pharmacy_products (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  brand TEXT NOT NULL DEFAULT '',
  generic_name TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  image_url TEXT,
  strength_or_pack TEXT NOT NULL,
  category TEXT NOT NULL,
  requires_pharmacist_review BOOLEAN NOT NULL DEFAULT FALSE,
  requires_prescription BOOLEAN NOT NULL DEFAULT FALSE,
  regulatory_classification TEXT NOT NULL DEFAULT 'NOT_APPROVED'
    CHECK (regulatory_classification IN (
      'ELIGIBLE_ORDINARY',
      'REQUIRES_PHARMACIST_REVIEW',
      'REQUIRES_PRESCRIPTION',
      'PROHIBITED_CONTROLLED',
      'NOT_APPROVED'
    )),
  listing_status TEXT NOT NULL DEFAULT 'PENDING_ADMIN_APPROVAL'
    CHECK (listing_status IN ('ACTIVE', 'PAUSED', 'PENDING_ADMIN_APPROVAL')),
  availability_confidence TEXT NOT NULL DEFAULT 'UNVERIFIED'
    CHECK (availability_confidence IN ('PROVIDER_CONFIRMED', 'AWAITING_CONFIRMATION', 'UNVERIFIED', 'UNAVAILABLE')),
  indicative_price_kobo INTEGER,
  stock_quantity INTEGER NOT NULL DEFAULT 15 CHECK (stock_quantity >= 0),
  last_confirmed_at TIMESTAMPTZ,
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS business_id TEXT;
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT '';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS brand TEXT NOT NULL DEFAULT '';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS generic_name TEXT NOT NULL DEFAULT '';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS image_url TEXT;
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS strength_or_pack TEXT NOT NULL DEFAULT '';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT '';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS requires_pharmacist_review BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS requires_prescription BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS regulatory_classification TEXT NOT NULL DEFAULT 'NOT_APPROVED';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS listing_status TEXT NOT NULL DEFAULT 'PENDING_ADMIN_APPROVAL';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS availability_confidence TEXT NOT NULL DEFAULT 'UNVERIFIED';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS indicative_price_kobo INTEGER;
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS stock_quantity INTEGER NOT NULL DEFAULT 15;
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS last_confirmed_at TIMESTAMPTZ;
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS notes TEXT NOT NULL DEFAULT '';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_pharmacy_products_biz ON pharmacy_products (business_id);
CREATE INDEX IF NOT EXISTS idx_pharmacy_products_fts ON pharmacy_products USING GIN (
  to_tsvector('simple', coalesce(name, '') || ' ' || coalesce(brand, '') || ' ' || coalesce(generic_name, '') || ' ' || coalesce(category, ''))
);
CREATE INDEX IF NOT EXISTS idx_pharmacy_products_name_trgm ON pharmacy_products USING GIN (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_pharmacy_products_generic_trgm ON pharmacy_products USING GIN (generic_name gin_trgm_ops);

CREATE TABLE IF NOT EXISTS availability_enquiries (
  id TEXT PRIMARY KEY,
  reference_code TEXT NOT NULL UNIQUE,
  customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  pharmacy_product_id TEXT REFERENCES pharmacy_products(id) ON DELETE SET NULL,
  requested_query TEXT NOT NULL,
  quantity_requested INTEGER NOT NULL DEFAULT 1,
  customer_note TEXT NOT NULL DEFAULT '',
  fulfilment_preference TEXT NOT NULL CHECK (fulfilment_preference IN ('COLLECTION', 'DELIVERY')),
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'RESPONDED', 'CONFIRMED_AVAILABLE', 'UNAVAILABLE', 'EXPIRED', 'CANCELLED')),
  expires_at TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE availability_enquiries ADD COLUMN IF NOT EXISTS business_id TEXT;
ALTER TABLE availability_enquiries ADD COLUMN IF NOT EXISTS customer_id TEXT;
ALTER TABLE availability_enquiries ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'PENDING';

CREATE INDEX IF NOT EXISTS idx_enquiries_biz_status ON availability_enquiries (business_id, status);
CREATE INDEX IF NOT EXISTS idx_enquiries_customer ON availability_enquiries (customer_id);

CREATE TABLE IF NOT EXISTS enquiry_responses (
  id TEXT PRIMARY KEY,
  enquiry_id TEXT NOT NULL UNIQUE REFERENCES availability_enquiries(id) ON DELETE CASCADE,
  responder_user_id TEXT NOT NULL REFERENCES users(id),
  responder_name TEXT NOT NULL,
  status_set TEXT NOT NULL CHECK (status_set IN ('RESPONDED', 'CONFIRMED_AVAILABLE', 'UNAVAILABLE')),
  availability_confidence TEXT NOT NULL CHECK (availability_confidence IN ('PROVIDER_CONFIRMED', 'AWAITING_CONFIRMATION', 'UNVERIFIED', 'UNAVAILABLE')),
  quoted_price_kobo INTEGER,
  collection_ready_text TEXT,
  eligible_for_local_delivery BOOLEAN NOT NULL DEFAULT FALSE,
  pharmacist_note TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS menu_items (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  menu_category TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  price_kobo INTEGER NOT NULL CHECK (price_kobo > 0),
  prep_time_minutes INTEGER NOT NULL DEFAULT 20,
  is_available BOOLEAN NOT NULL DEFAULT TRUE,
  dietary_note TEXT,
  image_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS business_id TEXT;
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS menu_category TEXT NOT NULL DEFAULT '';
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT '';
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS prep_time_minutes INTEGER NOT NULL DEFAULT 20;
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS is_available BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS dietary_note TEXT;
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS image_url TEXT;
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_menu_items_biz ON menu_items (business_id);
CREATE INDEX IF NOT EXISTS idx_menu_items_fts ON menu_items USING GIN (
  to_tsvector('simple', coalesce(name, '') || ' ' || coalesce(menu_category, '') || ' ' || coalesce(description, ''))
);
CREATE INDEX IF NOT EXISTS idx_menu_items_name_trgm ON menu_items USING GIN (name gin_trgm_ops);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  order_number TEXT NOT NULL UNIQUE,
  order_category TEXT NOT NULL DEFAULT 'RESTAURANT' CHECK (order_category IN ('PHARMACY', 'RESTAURANT')),
  customer_id TEXT NOT NULL REFERENCES users(id),
  business_id TEXT NOT NULL REFERENCES businesses(id),
  fulfilment_method TEXT NOT NULL CHECK (fulfilment_method IN ('DELIVERY', 'COLLECTION')),
  delivery_area TEXT NOT NULL,
  delivery_address TEXT NOT NULL,
  delivery_instructions TEXT NOT NULL DEFAULT '',
  requires_pharmacist_confirmation BOOLEAN NOT NULL DEFAULT FALSE,
  requires_prescription_validation BOOLEAN NOT NULL DEFAULT FALSE,
  prescription_reference TEXT,
  prescription_verified BOOLEAN NOT NULL DEFAULT FALSE,
  subtotal_kobo INTEGER NOT NULL,
  delivery_fee_kobo INTEGER NOT NULL,
  service_fee_kobo INTEGER NOT NULL,
  total_kobo INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN (
      'PENDING',
      'AWAITING_PHARMACY_CONFIRMATION',
      'AWAITING_PRESCRIPTION_VERIFICATION',
      'ACCEPTED',
      'PREPARING',
      'READY',
      'READY_FOR_COLLECTION',
      'READY_FOR_DISPATCH',
      'OUT_FOR_DELIVERY',
      'DELIVERED',
      'REJECTED',
      'CANCELLED',
      'PAYMENT_FAILED',
      'REFUND_PENDING',
      'REFUNDED'
    )),
  payment_status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (payment_status IN ('PENDING', 'INITIALIZED', 'PAID', 'FAILED', 'REFUNDED')),
  payment_provider TEXT NOT NULL CHECK (payment_provider IN ('FLUTTERWAVE', 'PAYSTACK')),
  payment_reference TEXT NOT NULL UNIQUE,
  idempotency_key TEXT,
  order_channel TEXT NOT NULL DEFAULT 'WEB' CHECK (order_channel IN ('WEB', 'USSD')),
  ussd_session_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_number TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_category TEXT NOT NULL DEFAULT 'RESTAURANT';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS business_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS requires_pharmacist_confirmation BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS requires_prescription_validation BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS prescription_reference TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS prescription_verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_reference TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_channel TEXT NOT NULL DEFAULT 'WEB';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ussd_session_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE orders ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_orders_biz_status ON orders (business_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders (customer_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_customer_idempotency
  ON orders (customer_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS order_items (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  menu_item_id TEXT REFERENCES menu_items(id),
  pharmacy_product_id TEXT REFERENCES pharmacy_products(id),
  item_name TEXT NOT NULL,
  unit_price_kobo INTEGER NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  line_total_kobo INTEGER NOT NULL,
  CHECK (menu_item_id IS NOT NULL OR pharmacy_product_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items (order_id);

CREATE TABLE IF NOT EXISTS order_status_history (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  actor_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_order_status_history_order ON order_status_history (order_id, created_at ASC);

CREATE TABLE IF NOT EXISTS delivery_partners (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  zone TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS delivery_requests (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  partner_id TEXT NOT NULL REFERENCES delivery_partners(id),
  status TEXT NOT NULL CHECK (status IN ('REQUESTED', 'ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'DELIVERED', 'ISSUE_REPORTED')),
  estimated_minutes INTEGER NOT NULL DEFAULT 30,
  is_approaching_destination BOOLEAN NOT NULL DEFAULT FALSE,
  proof_note TEXT,
  issue_report TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('FLUTTERWAVE', 'PAYSTACK')),
  reference TEXT NOT NULL UNIQUE,
  amount_kobo INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN',
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'INITIALIZED', 'PAID', 'FAILED', 'REFUNDED')),
  gateway_transaction_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payment_webhook_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  reference TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('ENQUIRY', 'ORDER', 'SYSTEM')),
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE notifications ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS is_read BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications (user_id, is_read);

CREATE TABLE IF NOT EXISTS support_tickets (
  id TEXT PRIMARY KEY,
  reference_code TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('ENQUIRY_ISSUE', 'ORDER_DELIVERY', 'VERIFICATION', 'PAYMENT', 'GENERAL')),
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'IN_PROGRESS', 'RESOLVED')),
  resolution_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  actor_id TEXT NOT NULL,
  actor_email TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'SUCCESS' CHECK (outcome IN ('SUCCESS', 'FAILURE')),
  request_id TEXT,
  details TEXT NOT NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS actor_id TEXT NOT NULL DEFAULT '';
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS action TEXT NOT NULL DEFAULT '';
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS outcome TEXT NOT NULL DEFAULT 'SUCCESS';
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS request_id TEXT;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs (action, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs (actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_request_id ON audit_logs (request_id) WHERE request_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS system_configurations (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  description TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS background_jobs (
  id TEXT PRIMARY KEY,
  job_type TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  run_at TIMESTAMPTZ NOT NULL,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE background_jobs ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE background_jobs ADD COLUMN IF NOT EXISTS run_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_jobs_status_run ON background_jobs (status, run_at);

CREATE TABLE IF NOT EXISTS analytics_events (
  id TEXT PRIMARY KEY,
  event_name TEXT NOT NULL,
  actor_role TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS oauth_accounts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('GOOGLE')),
  provider_subject TEXT NOT NULL,
  email TEXT NOT NULL,
  email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  avatar_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider, provider_subject)
);

CREATE INDEX IF NOT EXISTS idx_oauth_accounts_user ON oauth_accounts (user_id);

CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  return_route TEXT NOT NULL DEFAULT 'home',
  intent_id TEXT,
  flow_mode TEXT NOT NULL DEFAULT 'popup',
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_oauth_states_expires ON oauth_states (expires_at);

CREATE TABLE IF NOT EXISTS oauth_handoffs (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  intent_id TEXT,
  return_route TEXT NOT NULL DEFAULT 'home',
  is_new_account BOOLEAN NOT NULL DEFAULT FALSE,
  linked_existing_account BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_oauth_handoffs_expires ON oauth_handoffs (expires_at);

CREATE TABLE IF NOT EXISTS purchase_intents (
  id TEXT PRIMARY KEY,
  intent_type TEXT NOT NULL CHECK (intent_type IN ('DIRECT_CHECKOUT', 'CART_CHECKOUT', 'PHARMACY_ENQUIRY')),
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  business_slug TEXT NOT NULL,
  return_route TEXT NOT NULL DEFAULT 'business-detail',
  payload_json JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_purchase_intents_expires ON purchase_intents (expires_at);

CREATE TABLE IF NOT EXISTS ussd_sessions (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'AFRICAS_TALKING',
  provider_session_id TEXT NOT NULL,
  phone_number TEXT NOT NULL,
  service_code TEXT NOT NULL,
  menu_state TEXT NOT NULL,
  context_json JSONB NOT NULL,
  last_input_seq INTEGER NOT NULL DEFAULT 0,
  order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  UNIQUE (provider, provider_session_id)
);

CREATE INDEX IF NOT EXISTS idx_ussd_sessions_phone ON ussd_sessions (phone_number);
CREATE INDEX IF NOT EXISTS idx_ussd_sessions_expires ON ussd_sessions (expires_at);

CREATE TABLE IF NOT EXISTS ussd_callback_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  provider_session_id TEXT NOT NULL,
  input_seq INTEGER NOT NULL,
  raw_text TEXT NOT NULL,
  response_text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider, provider_session_id, input_seq, raw_text)
);

ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE organisations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organisation_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_hours ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_verification_photos ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_verification_photo_blobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE pharmacy_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE availability_enquiries ENABLE ROW LEVEL SECURITY;
ALTER TABLE enquiry_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE menu_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_partners ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE system_configurations ENABLE ROW LEVEL SECURITY;
ALTER TABLE background_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE analytics_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_handoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE ussd_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ussd_callback_events ENABLE ROW LEVEL SECURITY;
`;

export const PAYMENT_INTEGRITY_MIGRATION_SQL = `
ALTER TABLE payment_webhook_events ADD COLUMN IF NOT EXISTS reference TEXT NOT NULL DEFAULT '';
ALTER TABLE payments ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS payment_mode TEXT NOT NULL DEFAULT 'LIVE'
    CHECK (payment_mode IN ('LIVE', 'SANDBOX')),
  ADD COLUMN IF NOT EXISTS reconciliation_status TEXT NOT NULL DEFAULT 'NONE'
    CHECK (reconciliation_status IN ('NONE', 'PENDING_RECONCILIATION', 'RECONCILED')),
  ADD COLUMN IF NOT EXISTS reconciliation_note TEXT,
  ADD COLUMN IF NOT EXISTS last_error_code TEXT,
  ADD COLUMN IF NOT EXISTS last_error_message TEXT,
  ADD COLUMN IF NOT EXISTS failed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_payment_webhook_events_ref
  ON payment_webhook_events (reference);

CREATE INDEX IF NOT EXISTS idx_payments_reconciliation
  ON payments (reconciliation_status, status)
  WHERE reconciliation_status <> 'NONE';
`;

export const RIDER_DISPATCH_POSTGIS_MIGRATION_SQL = `
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users
  ADD CONSTRAINT users_role_check
  CHECK (role IN ('CUSTOMER', 'MERCHANT_OWNER', 'MERCHANT_STAFF', 'ADMIN', 'RIDER'));

ALTER TABLE user_sessions DROP CONSTRAINT IF EXISTS user_sessions_role_check;
ALTER TABLE user_sessions
  ADD CONSTRAINT user_sessions_role_check
  CHECK (role IN ('CUSTOMER', 'MERCHANT_OWNER', 'MERCHANT_STAFF', 'ADMIN', 'RIDER'));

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
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_rider_profiles_status
  ON rider_profiles (verification_status, availability_status, operating_area);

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

CREATE INDEX IF NOT EXISTS idx_rider_verif_docs_rider
  ON rider_verification_documents (rider_id, created_at DESC);

CREATE TABLE IF NOT EXISTS rider_verification_photo_blobs (
  storage_path TEXT PRIMARY KEY REFERENCES rider_verification_documents(storage_path) ON DELETE CASCADE,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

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

CREATE INDEX IF NOT EXISTS idx_rider_latest_location_coords
  ON rider_latest_location (latitude, longitude, received_at DESC);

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

CREATE INDEX IF NOT EXISTS idx_rider_location_history_rider_time
  ON rider_location_history (rider_id, received_at DESC);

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

CREATE INDEX IF NOT EXISTS idx_delivery_requests_rider
  ON delivery_requests (rider_id, status);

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
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'SEARCHING';
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS next_wave_at TIMESTAMPTZ;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS is_emergency_rescue BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS candidates_snapshot_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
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

ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS rider_id TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS order_id TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_delivery_offers_rider_status
  ON delivery_offers (rider_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_delivery_offers_order_status
  ON delivery_offers (order_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_delivery_offers_unique_active_rider_order
  ON delivery_offers (order_id, rider_id)
  WHERE status = 'PENDING';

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

ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS order_id TEXT;
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_dispatch_audit_order
  ON dispatch_audit_events (order_id, created_at DESC);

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
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS order_id TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'OPEN';
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS rescue_dispatch_triggered BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS rescue_offer_id TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_emergency_incidents_status
  ON emergency_incidents (status, created_at DESC);

ALTER TABLE rider_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE rider_verification_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE rider_verification_photo_blobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE rider_latest_location ENABLE ROW LEVEL SECURITY;
ALTER TABLE rider_location_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispatch_cycles ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispatch_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE emergency_incidents ENABLE ROW LEVEL SECURITY;
`;

export const DEMO_ISOLATION_MIGRATION_SQL = `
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
`;

export const SCHEMA_COLUMN_RECONCILIATION_SQL = `
ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS full_name TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_normalized TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_ussd_guest BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'CUSTOMER';
ALTER TABLE users ADD COLUMN IF NOT EXISTS default_area TEXT NOT NULL DEFAULT 'Oke-Fia';
ALTER TABLE users ADD COLUMN IF NOT EXISTS saved_address TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_sms BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_email BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_suspended BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'CUSTOMER';
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE businesses ADD COLUMN IF NOT EXISTS is_featured BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS hours_verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS average_response_minutes INTEGER;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS pcn_license_ref TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS superintendent_pharmacist TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS landmark TEXT NOT NULL DEFAULT '';

ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_category TEXT NOT NULL DEFAULT 'RESTAURANT';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_channel TEXT NOT NULL DEFAULT 'WEB';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ussd_session_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS outcome TEXT NOT NULL DEFAULT 'SUCCESS';
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS request_id TEXT;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS operational_state TEXT NOT NULL DEFAULT 'OFFLINE';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS location_permission_granted BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS idle_since_at TIMESTAMPTZ;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS completed_deliveries_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS declined_offers_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS expired_offers_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
`;

export const MIGRATIONS: PostgresMigration[] = [
  {
    id: '001_initial_nitosi_postgres',
    sql: INITIAL_POSTGRES_MIGRATION_SQL,
  },
  {
    id: '002_payment_integrity_and_reconciliation',
    sql: PAYMENT_INTEGRITY_MIGRATION_SQL,
  },
  {
    id: '003_rider_dispatch_postgis',
    sql: RIDER_DISPATCH_POSTGIS_MIGRATION_SQL,
  },
  {
    id: '004_demo_record_isolation',
    sql: DEMO_ISOLATION_MIGRATION_SQL,
  },
  {
    id: '005_schema_column_reconciliation',
    sql: SCHEMA_COLUMN_RECONCILIATION_SQL,
  },
];

let postGisSupportChecked = false;
let postGisEnabled = false;

export async function isPostGisEnabled(executor?: DbExecutor): Promise<boolean> {
  if (postGisSupportChecked) return postGisEnabled;
  try {
    const db = executor ?? getDb();
    const row = await db.queryOne<{ extname: string }>(
      "SELECT extname FROM pg_extension WHERE extname = 'postgis' LIMIT 1",
    );
    postGisEnabled = Boolean(row);
  } catch {
    postGisEnabled = false;
  }
  postGisSupportChecked = true;
  return postGisEnabled;
}

export async function ensureOptionalPostGisSpatialIndex(executor?: DbExecutor): Promise<boolean> {
  const candidates: DbExecutor[] = executor
    ? [executor]
    : process.env.DIRECT_DATABASE_URL?.trim()
      ? [getDirectDb(), getDb()]
      : [getDb()];

  for (const db of candidates) {
    try {
      await db.exec('CREATE EXTENSION IF NOT EXISTS postgis');
      await db.exec(
        `ALTER TABLE rider_latest_location
         ADD COLUMN IF NOT EXISTS geo_point geography(Point, 4326)
         GENERATED ALWAYS AS (ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)::geography) STORED`,
      );
      await db.exec(
        'CREATE INDEX IF NOT EXISTS idx_rider_latest_location_gist ON rider_latest_location USING GIST (geo_point)',
      );
      postGisSupportChecked = true;
      postGisEnabled = true;
      return true;
    } catch (err) {
      if (isDatabaseConnectivityError(err) && db !== candidates[candidates.length - 1]) {
        continue;
      }
      postGisSupportChecked = true;
      postGisEnabled = false;
      return false;
    }
  }
  postGisSupportChecked = true;
  postGisEnabled = false;
  return false;
}

const MIGRATION_ADVISORY_LOCK_KEY = 72839104;

async function runMigrationsOnExecutor(db: DbExecutor): Promise<{ applied: string[]; skipped: string[] }> {
  const applied: string[] = [];
  const skipped: string[] = [];

  await db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const preCheckRes = await db.query<{ id: string }>('SELECT id FROM schema_migrations');
  const preCheckSet = new Set(preCheckRes.rows.map((r) => r.id));
  if (MIGRATIONS.every((m) => preCheckSet.has(m.id))) {
    return {
      applied: [],
      skipped: MIGRATIONS.map((m) => m.id),
    };
  }

  return db.withTransaction(async (tx) => {
    // Transaction-scoped advisory lock works safely across both direct PG and Supavisor transaction pooling (:6543)
    await tx
      .withTransaction(async (lockTx) => {
        await lockTx.queryOne('SELECT pg_advisory_xact_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
      })
      .catch(() => {});

    const appliedRes = await tx.query<{ id: string }>('SELECT id FROM schema_migrations');
    const appliedSet = new Set(appliedRes.rows.map((r) => r.id));

    for (const migration of MIGRATIONS) {
      if (appliedSet.has(migration.id)) {
        skipped.push(migration.id);
        continue;
      }

      try {
        await tx.withTransaction(async (savepointTx) => {
          await savepointTx.exec(migration.sql);
          await savepointTx.execute(
            'INSERT INTO schema_migrations (id, applied_at) VALUES ($1, NOW()) ON CONFLICT (id) DO NOTHING',
            [migration.id],
          );
        });
      } catch (migrationErr) {
        if (isDatabaseConnectivityError(migrationErr)) {
          throw migrationErr;
        }
        throw new MigrationExecutionError(migration.id, migrationErr);
      }
      applied.push(migration.id);
    }

    return { applied, skipped };
  });
}

export async function runMigrations(executor?: DbExecutor): Promise<{ applied: string[]; skipped: string[] }> {
  if (executor) {
    return runMigrationsOnExecutor(executor);
  }

  const hasDirectUrl = Boolean(process.env.DIRECT_DATABASE_URL?.trim());
  const primary = hasDirectUrl ? getDirectDb() : getDb();

  try {
    return await runMigrationsOnExecutor(primary);
  } catch (err) {
    if (hasDirectUrl && isDatabaseConnectivityError(err)) {
      emitStructuredLog('warn', 'migrations_direct_db_fallback_to_pool', {
        errorCode: extractSafeErrorCode(err) || 'CONNECTIVITY_ERROR',
      });
      return runMigrationsOnExecutor(getDb());
    }
    throw err;
  }
}
