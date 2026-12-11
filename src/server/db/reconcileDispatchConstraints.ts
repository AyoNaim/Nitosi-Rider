import { getDb, getDirectDb } from './client';
import { emitStructuredLog } from '../middleware/requestLogger';

let dispatchReconciledOnce = false;
let dispatchReconcileInFlight: Promise<void> | null = null;

const TARGET_DISPATCH_TABLES = [
  'delivery_offers',
  'dispatch_cycles',
  'delivery_requests',
  'dispatch_audit_events',
] as const;

const DISPATCH_CONSTRAINT_KEYWORDS = ['status', 'dispatch_source'];

const CANONICAL_DISPATCH_REQUIRED_COLUMNS: Record<string, ReadonlySet<string>> = {
  delivery_offers: new Set([
    'id',
    'dispatch_cycle_id',
    'order_id',
    'rider_id',
    'dispatch_wave',
    'status',
    'estimated_pickup_seconds',
    'estimated_pickup_distance_meters',
    'estimated_earnings_kobo',
    'is_emergency_rescue',
    'ranking_summary',
    'dispatch_source',
    'created_at',
    'expires_at',
  ]),
  dispatch_cycles: new Set([
    'id',
    'order_id',
    'current_wave',
    'current_radius_meters',
    'status',
    'is_emergency_rescue',
    'is_demo',
    'candidates_snapshot_json',
    'started_at',
    'updated_at',
  ]),
  delivery_requests: new Set([
    'id',
    'order_id',
    'status',
    'estimated_minutes',
    'is_approaching_destination',
    'estimated_earnings_kobo',
    'created_at',
    'updated_at',
  ]),
  dispatch_audit_events: new Set(['id', 'order_id', 'event_type', 'details_json', 'created_at']),
};

const CANONICAL_DISPATCH_CONSTRAINTS: Array<{ table: string; name: string; checkSql: string }> = [
  {
    table: 'delivery_offers',
    name: 'delivery_offers_status_check',
    checkSql: "CHECK (status IN ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED'))",
  },
  {
    table: 'delivery_offers',
    name: 'chk_delivery_offers_dispatch_source',
    checkSql: "CHECK (dispatch_source IN ('AUTO_WAVE', 'MANUAL_ADMIN', 'EMERGENCY_RESCUE', 'RECOVERY_RETRY'))",
  },
  {
    table: 'dispatch_cycles',
    name: 'dispatch_cycles_status_check',
    checkSql: "CHECK (status IN ('SEARCHING', 'ASSIGNED', 'ESCALATED_TO_OPS', 'CANCELLED', 'EMERGENCY_RESCUE'))",
  },
  {
    table: 'delivery_requests',
    name: 'delivery_requests_status_check',
    checkSql: "CHECK (status IN ('REQUESTED', 'ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'DELIVERED', 'ISSUE_REPORTED'))",
  },
];

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

export function isDispatchTargetTable(table?: string | null): boolean {
  if (!table) return false;
  return (TARGET_DISPATCH_TABLES as readonly string[]).includes(table);
}

export function isCanonicalDispatchRequiredColumn(table?: string | null, column?: string | null): boolean {
  if (!table || !column) return false;
  const cols = CANONICAL_DISPATCH_REQUIRED_COLUMNS[table];
  return cols ? cols.has(column) : false;
}

export function resetDispatchConstraintsCacheForTest(): void {
  dispatchReconciledOnce = false;
  dispatchReconcileInFlight = null;
}

/**
 * On-demand constraint reconciliation for dispatch tables (`delivery_offers`, `dispatch_cycles`,
 * `delivery_requests`, `dispatch_audit_events`). Never called during normal startup/readiness checks
 * or healthy requests — only invoked when PostgreSQL rejects a dispatch write due to legacy
 * non-canonical NOT NULL columns (such as `delivery_offers.assignment_id`) or stale CHECK constraints
 * before migration 009 has been applied manually.
 */
export async function reconcileDispatchTableConstraints(): Promise<void> {
  if (dispatchReconciledOnce) return;
  if (dispatchReconcileInFlight) return dispatchReconcileInFlight;

  dispatchReconcileInFlight = (async () => {
    const db = process.env.DIRECT_DATABASE_URL?.trim() ? getDirectDb() : getDb();
    try {
      const tableListSql = TARGET_DISPATCH_TABLES.map((t) => `'${t}'`).join(', ');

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
      const relaxedColumns: string[] = [];
      for (const col of requiredCols.rows) {
        if (isCanonicalDispatchRequiredColumn(col.table_name, col.column_name)) continue;
        await db
          .exec(
            `ALTER TABLE ${quoteIdent(col.table_name)} ALTER COLUMN ${quoteIdent(col.column_name)} DROP NOT NULL`,
          )
          .then(() => {
            relaxedNotNullCount += 1;
            relaxedColumns.push(`${col.table_name}.${col.column_name}`);
          })
          .catch(() => {});
      }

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
        const isTargeted = DISPATCH_CONSTRAINT_KEYWORDS.some((kw) => defLower.includes(kw));
        if (!isTargeted) continue;

        await db
          .exec(
            `ALTER TABLE ${quoteIdent(row.table_name)} DROP CONSTRAINT IF EXISTS ${quoteIdent(row.constraint_name)}`,
          )
          .catch(() => {});
      }

      for (const spec of CANONICAL_DISPATCH_CONSTRAINTS) {
        await db
          .exec(
            `ALTER TABLE ${quoteIdent(spec.table)} ADD CONSTRAINT ${quoteIdent(spec.name)} ${spec.checkSql}`,
          )
          .catch(() => {});
      }

      dispatchReconciledOnce = true;
      emitStructuredLog('warn', 'dispatch_constraints_reconciled', {
        tag: '[DISPATCH]',
        message: `[DISPATCH] Reconciled legacy dispatch table constraints (${relaxedColumns.join(', ') || 'check constraints'})`,
        relaxedNotNullCount,
        relaxedColumns,
        droppedChecksScanned: existingConstraints.rows.length,
      });
    } finally {
      dispatchReconcileInFlight = null;
    }
  })();

  return dispatchReconcileInFlight;
}
