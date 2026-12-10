import { getDb, getDirectDb } from './client';
import { emitStructuredLog } from '../middleware/requestLogger';

let reconciledOnce = false;
let reconcileInFlight: Promise<void> | null = null;

const TARGET_TABLES = [
  'users',
  'user_sessions',
  'rider_profiles',
  'rider_verification_documents',
  'rider_verification_photo_blobs',
] as const;

const RIDER_CONSTRAINT_KEYWORDS = [
  'role',
  'vehicle_type',
  'verification_status',
  'availability_status',
  'operational_state',
  'document_type',
  'mime_type',
  'size_bytes',
  'plate_number',
  'vehicle_model',
  'operating_area',
  'phone',
  'full_name',
  'email',
];

const WIDEN_TEXT_COLUMNS: Array<{ table: string; column: string }> = [
  { table: 'users', column: 'email' },
  { table: 'users', column: 'full_name' },
  { table: 'users', column: 'phone' },
  { table: 'users', column: 'default_area' },
  { table: 'users', column: 'saved_address' },
  { table: 'rider_profiles', column: 'full_name' },
  { table: 'rider_profiles', column: 'phone' },
  { table: 'rider_profiles', column: 'residential_address' },
  { table: 'rider_profiles', column: 'operating_area' },
  { table: 'rider_profiles', column: 'plate_number' },
  { table: 'rider_profiles', column: 'vehicle_model' },
  { table: 'rider_profiles', column: 'emergency_contact_name' },
  { table: 'rider_profiles', column: 'emergency_contact_phone' },
  { table: 'rider_verification_documents', column: 'original_filename' },
  { table: 'rider_verification_documents', column: 'storage_path' },
  { table: 'rider_verification_photo_blobs', column: 'storage_path' },
];

const CANONICAL_CONSTRAINTS: Array<{ table: string; name: string; checkSql: string }> = [
  {
    table: 'users',
    name: 'users_role_check',
    checkSql: "CHECK (role IN ('CUSTOMER', 'MERCHANT_OWNER', 'MERCHANT_STAFF', 'ADMIN', 'RIDER'))",
  },
  {
    table: 'user_sessions',
    name: 'user_sessions_role_check',
    checkSql: "CHECK (role IN ('CUSTOMER', 'MERCHANT_OWNER', 'MERCHANT_STAFF', 'ADMIN', 'RIDER'))",
  },
  {
    table: 'rider_profiles',
    name: 'rider_profiles_vehicle_type_check',
    checkSql: "CHECK (vehicle_type IN ('MOTORCYCLE'))",
  },
  {
    table: 'rider_profiles',
    name: 'rider_profiles_verification_status_check',
    checkSql:
      "CHECK (verification_status IN ('NOT_SUBMITTED', 'PENDING_REVIEW', 'APPROVED', 'REJECTED', 'SUSPENDED'))",
  },
  {
    table: 'rider_profiles',
    name: 'rider_profiles_availability_status_check',
    checkSql: "CHECK (availability_status IN ('OFFLINE', 'ONLINE', 'ON_DELIVERY'))",
  },
  {
    table: 'rider_profiles',
    name: 'rider_profiles_operational_state_check',
    checkSql:
      "CHECK (operational_state IN ('OFFLINE', 'ONLINE_AVAILABLE', 'OFFER_RECEIVED', 'DELIVERY_ACCEPTED', 'TRAVELLING_TO_PICKUP', 'AT_PICKUP', 'TRAVELLING_TO_CUSTOMER', 'DELIVERY_COMPLETED'))",
  },
  {
    table: 'rider_verification_documents',
    name: 'rider_verification_documents_document_type_check',
    checkSql: "CHECK (document_type IN ('MOTORCYCLE_OWNERSHIP', 'PROFILE_PHOTO'))",
  },
  {
    table: 'rider_verification_documents',
    name: 'rider_verification_documents_mime_type_check',
    checkSql: "CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp'))",
  },
  {
    table: 'rider_verification_documents',
    name: 'rider_verification_documents_size_bytes_check',
    checkSql: 'CHECK (size_bytes > 0 AND size_bytes <= 5242880)',
  },
  {
    table: 'rider_verification_documents',
    name: 'rider_verification_documents_verification_status_check',
    checkSql:
      "CHECK (verification_status IN ('NOT_SUBMITTED', 'PENDING_REVIEW', 'APPROVED', 'REJECTED', 'SUSPENDED'))",
  },
  {
    table: 'rider_verification_photo_blobs',
    name: 'rider_verification_photo_blobs_mime_type_check',
    checkSql: "CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp'))",
  },
  {
    table: 'rider_verification_photo_blobs',
    name: 'rider_verification_photo_blobs_size_bytes_check',
    checkSql: 'CHECK (size_bytes > 0 AND size_bytes <= 5242880)',
  },
];

const CANONICAL_REQUIRED_COLUMNS: Record<string, ReadonlySet<string>> = {
  users: new Set(['id', 'full_name', 'phone', 'role']),
  user_sessions: new Set(['id', 'user_id', 'role', 'expires_at']),
  rider_profiles: new Set(['id', 'user_id', 'full_name', 'phone']),
  rider_verification_documents: new Set([
    'id',
    'rider_id',
    'document_type',
    'original_filename',
    'mime_type',
    'size_bytes',
    'storage_path',
    'verification_status',
  ]),
  rider_verification_photo_blobs: new Set(['storage_path', 'mime_type', 'size_bytes', 'data']),
};

export function isCanonicalRequiredColumn(table?: string | null, column?: string | null): boolean {
  if (!table || !column) return false;
  const cols = CANONICAL_REQUIRED_COLUMNS[table];
  return cols ? cols.has(column) : false;
}

const resetListeners: Array<() => void> = [];

export function registerRiderSchemaCacheResetListener(listener: () => void): void {
  resetListeners.push(listener);
}

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

export function resetRiderConstraintsCacheForTest(): void {
  reconciledOnce = false;
  reconcileInFlight = null;
  for (const listener of resetListeners) {
    listener();
  }
}

/**
 * Reconciles legacy CHECK constraints, narrow VARCHAR column lengths, and extra legacy
 * NOT NULL columns without defaults on rider onboarding tables when an existing
 * PostgreSQL/Supabase database predates canonical constraints.
 * Only runs on-demand when a constraint/truncation/not-null error is observed, at most once per instance.
 */
export async function reconcileRiderTableConstraints(): Promise<void> {
  if (reconciledOnce) return;
  if (reconcileInFlight) return reconcileInFlight;

  reconcileInFlight = (async () => {
    const db = process.env.DIRECT_DATABASE_URL?.trim() ? getDirectDb() : getDb();
    try {
      const tableListSql = TARGET_TABLES.map((t) => `'${t}'`).join(', ');
      const existingConstraints = await db.query<{
        table_name: string;
        constraint_name: string;
        definition: string;
      }>(
        `SELECT c.relname AS table_name,
                con.conname AS constraint_name,
                pg_get_constraintdef(con.oid) AS definition
         FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = current_schema()
           AND con.contype = 'c'
           AND c.relname IN (${tableListSql})`,
      );

      for (const row of existingConstraints.rows) {
        const defLower = (row.definition || '').toLowerCase();
        const isTargeted = RIDER_CONSTRAINT_KEYWORDS.some((kw) => defLower.includes(kw));
        if (!isTargeted) continue;

        await db
          .exec(
            `ALTER TABLE ${quoteIdent(row.table_name)} DROP CONSTRAINT IF EXISTS ${quoteIdent(row.constraint_name)}`,
          )
          .catch(() => {});
      }

      const shortCols = await db.query<{
        table_name: string;
        column_name: string;
      }>(
        `SELECT table_name, column_name
         FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name IN (${tableListSql})
           AND character_maximum_length IS NOT NULL
           AND character_maximum_length < 255`,
      );

      for (const col of shortCols.rows) {
        const shouldWiden = WIDEN_TEXT_COLUMNS.some(
          (target) => target.table === col.table_name && target.column === col.column_name,
        );
        if (!shouldWiden) continue;
        await db
          .exec(
            `ALTER TABLE ${quoteIdent(col.table_name)} ALTER COLUMN ${quoteIdent(col.column_name)} TYPE TEXT`,
          )
          .catch(() => {});
      }

      const requiredCols = await db.query<{
        table_name: string;
        column_name: string;
      }>(
        `SELECT table_name, column_name
         FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name IN (${tableListSql})
           AND is_nullable = 'NO'
           AND column_default IS NULL`,
      );

      let relaxedNotNullCount = 0;
      for (const col of requiredCols.rows) {
        if (isCanonicalRequiredColumn(col.table_name, col.column_name)) continue;
        await db
          .exec(
            `ALTER TABLE ${quoteIdent(col.table_name)} ALTER COLUMN ${quoteIdent(col.column_name)} DROP NOT NULL`,
          )
          .then(() => {
            relaxedNotNullCount += 1;
          })
          .catch(() => {});
      }

      for (const spec of CANONICAL_CONSTRAINTS) {
        await db
          .exec(
            `ALTER TABLE ${quoteIdent(spec.table)} ADD CONSTRAINT ${quoteIdent(spec.name)} ${spec.checkSql}`,
          )
          .catch(() => {});
      }

      reconciledOnce = true;
      for (const listener of resetListeners) {
        listener();
      }
      emitStructuredLog('warn', 'rider_constraints_reconciled', {
        droppedScanned: existingConstraints.rows.length,
        widenedColumns: shortCols.rows.length,
        relaxedNotNullCount,
      });
    } finally {
      reconcileInFlight = null;
    }
  })();

  return reconcileInFlight;
}
