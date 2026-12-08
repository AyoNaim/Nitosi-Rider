import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Pool } from 'pg';
import { getDatabaseConnectionConfig, validatePostgresUrl } from '../src/server/config/env';
import { INITIAL_POSTGRES_MIGRATION_SQL } from '../src/server/db/migrations';
import type { DbExecutor } from '../src/server/db/client';

const BATCH_SIZE = 200;

interface TableMapping {
  table: string;
  columns: string[];
  booleanColumns?: string[];
  jsonColumns?: string[];
  conflictColumn?: string;
}

const TABLE_MAPPINGS: TableMapping[] = [
  {
    table: 'users',
    columns: [
      'id',
      'email',
      'password_hash',
      'full_name',
      'phone',
      'phone_normalized',
      'is_ussd_guest',
      'role',
      'default_area',
      'saved_address',
      'notify_sms',
      'notify_email',
      'is_suspended',
      'created_at',
      'updated_at',
    ],
    booleanColumns: ['is_ussd_guest', 'notify_sms', 'notify_email', 'is_suspended'],
    conflictColumn: 'id',
  },
  {
    table: 'user_sessions',
    columns: ['id', 'user_id', 'role', 'expires_at', 'revoked_at', 'created_at'],
    conflictColumn: 'id',
  },
  {
    table: 'organisations',
    columns: ['id', 'name', 'slug', 'created_at'],
    conflictColumn: 'id',
  },
  {
    table: 'organisation_memberships',
    columns: ['id', 'organisation_id', 'user_id', 'role', 'created_at'],
    conflictColumn: 'id',
  },
  {
    table: 'businesses',
    columns: [
      'id',
      'organisation_id',
      'slug',
      'name',
      'type',
      'category_label',
      'tagline',
      'description',
      'verification_status',
      'pcn_license_ref',
      'superintendent_pharmacist',
      'area',
      'address',
      'landmark',
      'latitude',
      'longitude',
      'phone',
      'email',
      'hero_image_url',
      'is_featured',
      'is_demo',
      'hours_verified',
      'average_response_minutes',
      'created_at',
      'updated_at',
    ],
    booleanColumns: ['is_featured', 'is_demo', 'hours_verified'],
    conflictColumn: 'id',
  },
  {
    table: 'business_hours',
    columns: ['id', 'business_id', 'day_of_week', 'open_time', 'close_time', 'is_closed'],
    booleanColumns: ['is_closed'],
    conflictColumn: 'id',
  },
  {
    table: 'business_verifications',
    columns: [
      'id',
      'business_id',
      'submitted_business_name',
      'submitted_category',
      'submitted_address',
      'submitted_area',
      'submitted_phone',
      'submitted_license_ref',
      'submitted_pharmacist_name',
      'submitted_by',
      'submitted_at',
      'reviewer_id',
      'decision_status',
      'review_note',
      'reviewed_at',
    ],
    conflictColumn: 'id',
  },
  {
    table: 'business_verification_photos',
    columns: [
      'id',
      'business_id',
      'verification_id',
      'original_filename',
      'mime_type',
      'size_bytes',
      'storage_key',
      'uploaded_by',
      'created_at',
    ],
    conflictColumn: 'id',
  },
  {
    table: 'pharmacy_products',
    columns: [
      'id',
      'business_id',
      'name',
      'brand',
      'generic_name',
      'description',
      'image_url',
      'strength_or_pack',
      'category',
      'requires_pharmacist_review',
      'requires_prescription',
      'regulatory_classification',
      'listing_status',
      'availability_confidence',
      'indicative_price_kobo',
      'stock_quantity',
      'last_confirmed_at',
      'notes',
      'created_at',
      'updated_at',
    ],
    booleanColumns: ['requires_pharmacist_review', 'requires_prescription'],
    conflictColumn: 'id',
  },
  {
    table: 'availability_enquiries',
    columns: [
      'id',
      'reference_code',
      'customer_id',
      'business_id',
      'pharmacy_product_id',
      'requested_query',
      'quantity_requested',
      'customer_note',
      'fulfilment_preference',
      'status',
      'expires_at',
      'responded_at',
      'created_at',
      'updated_at',
    ],
    conflictColumn: 'id',
  },
  {
    table: 'enquiry_responses',
    columns: [
      'id',
      'enquiry_id',
      'responder_user_id',
      'responder_name',
      'status_set',
      'availability_confidence',
      'quoted_price_kobo',
      'collection_ready_text',
      'eligible_for_local_delivery',
      'pharmacist_note',
      'created_at',
    ],
    booleanColumns: ['eligible_for_local_delivery'],
    conflictColumn: 'id',
  },
  {
    table: 'menu_items',
    columns: [
      'id',
      'business_id',
      'menu_category',
      'name',
      'description',
      'price_kobo',
      'prep_time_minutes',
      'is_available',
      'dietary_note',
      'image_url',
      'created_at',
      'updated_at',
    ],
    booleanColumns: ['is_available'],
    conflictColumn: 'id',
  },
  {
    table: 'orders',
    columns: [
      'id',
      'order_number',
      'order_category',
      'customer_id',
      'business_id',
      'fulfilment_method',
      'delivery_area',
      'delivery_address',
      'delivery_instructions',
      'requires_pharmacist_confirmation',
      'requires_prescription_validation',
      'prescription_reference',
      'prescription_verified',
      'subtotal_kobo',
      'delivery_fee_kobo',
      'service_fee_kobo',
      'total_kobo',
      'status',
      'payment_status',
      'payment_provider',
      'payment_reference',
      'idempotency_key',
      'order_channel',
      'ussd_session_id',
      'created_at',
      'updated_at',
    ],
    booleanColumns: [
      'requires_pharmacist_confirmation',
      'requires_prescription_validation',
      'prescription_verified',
    ],
    conflictColumn: 'id',
  },
  {
    table: 'order_items',
    columns: [
      'id',
      'order_id',
      'menu_item_id',
      'pharmacy_product_id',
      'item_name',
      'unit_price_kobo',
      'quantity',
      'line_total_kobo',
    ],
    conflictColumn: 'id',
  },
  {
    table: 'order_status_history',
    columns: ['id', 'order_id', 'status', 'note', 'actor_name', 'created_at'],
    conflictColumn: 'id',
  },
  {
    table: 'delivery_partners',
    columns: ['id', 'name', 'phone', 'zone', 'is_active'],
    booleanColumns: ['is_active'],
    conflictColumn: 'id',
  },
  {
    table: 'delivery_requests',
    columns: [
      'id',
      'order_id',
      'partner_id',
      'status',
      'estimated_minutes',
      'is_approaching_destination',
      'proof_note',
      'issue_report',
      'created_at',
      'updated_at',
    ],
    booleanColumns: ['is_approaching_destination'],
    conflictColumn: 'id',
  },
  {
    table: 'payments',
    columns: [
      'id',
      'order_id',
      'provider',
      'reference',
      'amount_kobo',
      'currency',
      'status',
      'gateway_transaction_id',
      'created_at',
      'updated_at',
    ],
    conflictColumn: 'id',
  },
  {
    table: 'payment_webhook_events',
    columns: ['id', 'provider', 'event_id', 'reference', 'payload_json', 'verified', 'processed_at'],
    booleanColumns: ['verified'],
    jsonColumns: ['payload_json'],
    conflictColumn: 'id',
  },
  {
    table: 'notifications',
    columns: ['id', 'user_id', 'title', 'message', 'category', 'is_read', 'created_at'],
    booleanColumns: ['is_read'],
    conflictColumn: 'id',
  },
  {
    table: 'support_tickets',
    columns: [
      'id',
      'reference_code',
      'user_id',
      'subject',
      'category',
      'description',
      'status',
      'resolution_note',
      'created_at',
      'updated_at',
    ],
    conflictColumn: 'id',
  },
  {
    table: 'system_configurations',
    columns: ['key', 'value', 'description', 'updated_at'],
    conflictColumn: 'key',
  },
  {
    table: 'background_jobs',
    columns: ['id', 'job_type', 'payload_json', 'status', 'attempts', 'run_at', 'last_error', 'created_at', 'updated_at'],
    jsonColumns: ['payload_json'],
    conflictColumn: 'id',
  },
  {
    table: 'analytics_events',
    columns: ['id', 'event_name', 'actor_role', 'metadata_json', 'created_at'],
    jsonColumns: ['metadata_json'],
    conflictColumn: 'id',
  },
  {
    table: 'oauth_accounts',
    columns: ['id', 'user_id', 'provider', 'provider_subject', 'email', 'email_verified', 'avatar_url', 'created_at', 'updated_at'],
    booleanColumns: ['email_verified'],
    conflictColumn: 'id',
  },
  {
    table: 'oauth_states',
    columns: ['state', 'nonce', 'code_verifier', 'redirect_uri', 'return_route', 'intent_id', 'flow_mode', 'expires_at', 'consumed_at', 'created_at'],
    conflictColumn: 'state',
  },
  {
    table: 'purchase_intents',
    columns: [
      'id',
      'intent_type',
      'user_id',
      'business_id',
      'business_slug',
      'return_route',
      'payload_json',
      'expires_at',
      'consumed_order_id',
      'consumed_at',
      'created_at',
      'updated_at',
    ],
    jsonColumns: ['payload_json'],
    conflictColumn: 'id',
  },
  {
    table: 'ussd_sessions',
    columns: [
      'id',
      'provider',
      'provider_session_id',
      'phone_number',
      'service_code',
      'menu_state',
      'context_json',
      'last_input_seq',
      'order_id',
      'created_at',
      'updated_at',
      'expires_at',
    ],
    jsonColumns: ['context_json'],
    conflictColumn: 'id',
  },
  {
    table: 'ussd_callback_events',
    columns: ['id', 'provider', 'provider_session_id', 'input_seq', 'raw_text', 'response_text', 'created_at'],
    conflictColumn: 'id',
  },
];

function normalizeValue(val: unknown, isBool: boolean, isJson: boolean): unknown {
  if (val === undefined || val === null) {
    return isJson ? '{}' : null;
  }
  if (isBool) {
    return Boolean(val) && val !== 0 && val !== '0' && val !== 'false';
  }
  if (isJson) {
    if (typeof val === 'string') {
      try {
        JSON.parse(val);
        return val;
      } catch {
        return JSON.stringify({ raw: val });
      }
    }
    return JSON.stringify(val);
  }
  return val;
}

export async function migrateSqliteFileToPgExecutor(params: {
  sqlitePath: string;
  pg: DbExecutor;
  backupDir?: string;
  uploadDir?: string;
  dryRun?: boolean;
}): Promise<{
  backupPath: string;
  tableCounts: Record<string, { sqlite: number; postgres: number }>;
  financialTotals: { sqliteTotalKobo: number; postgresTotalKobo: number };
}> {
  const sqliteAbsPath = path.resolve(params.sqlitePath);
  if (!fs.existsSync(sqliteAbsPath)) {
    throw new Error(`SQLite file not found at ${sqliteAbsPath}`);
  }

  // 1. Mandatory pre-migration backup
  const backupDir = path.resolve(params.backupDir ?? path.dirname(sqliteAbsPath));
  fs.mkdirSync(backupDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(backupDir, `nitosi.sqlite.backup-${timestamp}`);
  fs.copyFileSync(sqliteAbsPath, backupPath);

  const sqlite = new DatabaseSync(sqliteAbsPath, { readOnly: true });
  try {
    await params.pg.exec(INITIAL_POSTGRES_MIGRATION_SQL);
    await params.pg.execute(
      `INSERT INTO schema_migrations (id, applied_at) VALUES ('001_initial_nitosi_postgres', NOW()) ON CONFLICT (id) DO NOTHING`,
    );

    if (params.dryRun) {
      return {
        backupPath,
        tableCounts: {},
        financialTotals: { sqliteTotalKobo: 0, postgresTotalKobo: 0 },
      };
    }

    const existingTables = new Set(
      (sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name),
    );

    await params.pg.withTransaction(async (tx) => {
      for (const mapping of TABLE_MAPPINGS) {
        if (!existingTables.has(mapping.table)) continue;

        const sqliteCols = new Set(
          (sqlite.prepare(`PRAGMA table_info(${mapping.table})`).all() as { name: string }[]).map((c) => c.name),
        );
        const presentCols = mapping.columns.filter((c) => sqliteCols.has(c));
        if (presentCols.length === 0) continue;

        const boolSet = new Set(mapping.booleanColumns ?? []);
        const jsonSet = new Set(mapping.jsonColumns ?? []);
        const totalRow = sqlite.prepare(`SELECT COUNT(*) AS count FROM ${mapping.table}`).get() as { count: number };

        for (let offset = 0; offset < totalRow.count; offset += BATCH_SIZE) {
          const rows = sqlite
            .prepare(`SELECT ${presentCols.join(', ')} FROM ${mapping.table} LIMIT ? OFFSET ?`)
            .all(BATCH_SIZE, offset) as Record<string, unknown>[];

          for (const row of rows) {
            const values = presentCols.map((col) => normalizeValue(row[col], boolSet.has(col), jsonSet.has(col)));
            const placeholders = presentCols.map((_, idx) => `$${idx + 1}`).join(', ');
            const conflictClause = mapping.conflictColumn ? ` ON CONFLICT (${mapping.conflictColumn}) DO NOTHING` : ' ON CONFLICT DO NOTHING';
            await tx.execute(
              `INSERT INTO ${mapping.table} (${presentCols.join(', ')}) VALUES (${placeholders})${conflictClause}`,
              values,
            );
          }
        }
      }

      // Migrate audit_logs with synthesized event_id and outcome for legacy rows
      if (existingTables.has('audit_logs')) {
        const auditRows = sqlite
          .prepare('SELECT id, actor_id, actor_email, actor_role, action, entity_type, entity_id, details, created_at FROM audit_logs')
          .all() as Array<Record<string, unknown>>;
        for (const row of auditRows) {
          await tx.execute(
            `INSERT INTO audit_logs (id, event_id, actor_id, actor_email, actor_role, action, entity_type, entity_id, outcome, details, metadata_json, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'SUCCESS', $9, '{}'::jsonb, $10)
             ON CONFLICT (id) DO NOTHING`,
            [
              row.id,
              `legacy-${String(row.id)}`,
              row.actor_id,
              row.actor_email,
              row.actor_role,
              row.action,
              row.entity_type,
              row.entity_id,
              row.details,
              row.created_at,
            ],
          );
        }
      }

      // Migrate unconsumed oauth_handoffs securely by hashing plaintext code
      if (existingTables.has('oauth_handoffs')) {
        const handoffRows = sqlite
          .prepare('SELECT code, user_id, intent_id, return_route, is_new_account, linked_existing_account, expires_at, consumed_at, created_at FROM oauth_handoffs')
          .all() as Array<Record<string, unknown>>;
        for (const row of handoffRows) {
          const codeHash = crypto.createHash('sha256').update(String(row.code)).digest('hex');
          await tx.execute(
            `INSERT INTO oauth_handoffs (code_hash, user_id, intent_id, return_route, is_new_account, linked_existing_account, expires_at, consumed_at, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             ON CONFLICT (code_hash) DO NOTHING`,
            [
              codeHash,
              row.user_id,
              row.intent_id,
              row.return_route ?? 'home',
              Boolean(row.is_new_account),
              Boolean(row.linked_existing_account),
              row.expires_at,
              row.consumed_at,
              row.created_at,
            ],
          );
        }
      }

      // Migrate verification photo file blobs if present on disk
      if (existingTables.has('business_verification_photos')) {
        const uploadBase = params.uploadDir ?? path.resolve(path.dirname(sqliteAbsPath), 'verification-uploads');
        const photoMeta = sqlite
          .prepare('SELECT storage_key, mime_type, size_bytes, created_at FROM business_verification_photos')
          .all() as Array<{ storage_key: string; mime_type: string; size_bytes: number; created_at: string }>;
        for (const photo of photoMeta) {
          const safeName = path.basename(photo.storage_key);
          const filePath = path.join(uploadBase, safeName);
          if (fs.existsSync(filePath)) {
            const bytes = fs.readFileSync(filePath);
            await tx.execute(
              `INSERT INTO business_verification_photo_blobs (storage_key, mime_type, size_bytes, data, created_at)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (storage_key) DO NOTHING`,
              [photo.storage_key, photo.mime_type, bytes.length, bytes, photo.created_at],
            );
          }
        }
      }
    });

    // Validate counts & financial sums
    const tableCounts: Record<string, { sqlite: number; postgres: number }> = {};
    for (const mapping of TABLE_MAPPINGS) {
      if (!existingTables.has(mapping.table)) continue;
      const sq = sqlite.prepare(`SELECT COUNT(*) AS count FROM ${mapping.table}`).get() as { count: number };
      const pgRes = await params.pg.queryOne<{ count: string }>(`SELECT COUNT(*)::text AS count FROM ${mapping.table}`);
      tableCounts[mapping.table] = {
        sqlite: Number(sq.count),
        postgres: Number(pgRes?.count ?? 0),
      };
    }

    const sqOrdersSum = existingTables.has('orders')
      ? ((sqlite.prepare('SELECT COALESCE(SUM(total_kobo), 0) AS total FROM orders').get() as { total: number }).total ?? 0)
      : 0;
    const pgOrdersSumRes = await params.pg.queryOne<{ total: string }>('SELECT COALESCE(SUM(total_kobo), 0)::text AS total FROM orders');
    const pgOrdersSum = Number(pgOrdersSumRes?.total ?? 0);

    // Verify zero orphaned orders/order_items
    const orphanCheck = await params.pg.queryOne<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM orders o LEFT JOIN users u ON u.id = o.customer_id LEFT JOIN businesses b ON b.id = o.business_id WHERE u.id IS NULL OR b.id IS NULL',
    );
    if (Number(orphanCheck?.count ?? 0) > 0) {
      throw new Error('Foreign key verification failed: orphaned orders detected in PostgreSQL.');
    }

    return {
      backupPath,
      tableCounts,
      financialTotals: {
        sqliteTotalKobo: Number(sqOrdersSum),
        postgresTotalKobo: pgOrdersSum,
      },
    };
  } finally {
    sqlite.close();
  }
}

export async function migrateSqliteFileToPostgres(params: {
  sqlitePath: string;
  postgresUrl: string;
  backupDir?: string;
  uploadDir?: string;
  dryRun?: boolean;
}): Promise<{
  backupPath: string;
  tableCounts: Record<string, { sqlite: number; postgres: number }>;
  financialTotals: { sqliteTotalKobo: number; postgresTotalKobo: number };
}> {
  const pgUrl = validatePostgresUrl(params.postgresUrl, 'DIRECT_DATABASE_URL / DATABASE_URL');
  const pgConfig = getDatabaseConnectionConfig(pgUrl);
  const pool = new Pool({
    connectionString: pgConfig.connectionString,
    ssl: pgConfig.ssl,
    max: 3,
  });

  try {
    const executor: DbExecutor = {
      async query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, values: unknown[] = []) {
        const res = await pool.query<T>(sql, values);
        return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
      },
      async queryOne<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, values: unknown[] = []) {
        const res = await pool.query<T>(sql, values);
        return res.rows[0];
      },
      async execute(sql: string, values: unknown[] = []) {
        const res = await pool.query(sql, values);
        return { rowCount: res.rowCount ?? 0 };
      },
      async exec(sql: string) {
        await pool.query(sql);
      },
      async withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const txExec: DbExecutor = {
            async query<R extends Record<string, unknown> = Record<string, unknown>>(sql: string, values: unknown[] = []) {
              const r = await client.query<R>(sql, values);
              return { rows: r.rows, rowCount: r.rowCount ?? r.rows.length };
            },
            async queryOne<R extends Record<string, unknown> = Record<string, unknown>>(sql: string, values: unknown[] = []) {
              const r = await client.query<R>(sql, values);
              return r.rows[0];
            },
            async execute(sql: string, values: unknown[] = []) {
              const r = await client.query(sql, values);
              return { rowCount: r.rowCount ?? 0 };
            },
            async exec(sql: string) {
              await client.query(sql);
            },
            async withTransaction<R>(inner: (t: DbExecutor) => Promise<R>): Promise<R> {
              return inner(txExec);
            },
          };
          const result = await fn(txExec);
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      },
    };
    return await migrateSqliteFileToPgExecutor({
      sqlitePath: params.sqlitePath,
      pg: executor,
      backupDir: params.backupDir,
      uploadDir: params.uploadDir,
      dryRun: params.dryRun,
    });
  } finally {
    await pool.end();
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]).endsWith('migrate-sqlite-to-postgres.ts');
if (invokedDirectly) {
  const sqlitePath = process.env.NITOSI_DB_PATH || path.resolve(process.cwd(), '.data', 'nitosi.sqlite');
  const postgresUrl = process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL || '';
  const dryRun = process.argv.includes('--dry-run');

  migrateSqliteFileToPostgres({ sqlitePath, postgresUrl, dryRun })
    .then((report) => {
      console.log('[migrate-sqlite-to-postgres] Backup written to:', report.backupPath);
      console.table(report.tableCounts);
      console.log('[migrate-sqlite-to-postgres] Order total comparison (kobo):', report.financialTotals);
    })
    .catch((err) => {
      console.error('[migrate-sqlite-to-postgres] Failed:', err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
