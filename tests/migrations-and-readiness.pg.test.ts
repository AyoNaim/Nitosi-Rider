import crypto from 'node:crypto';
import http from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDb, setTestDb, type DbExecutor } from '../src/server/db/client';
import {
  ensureOptionalPostGisSpatialIndex,
  getMigrationStatus,
  isPostGisEnabled,
  MIGRATIONS,
  MigrationExecutionError,
  runMigrations,
  runMigrationsWithList,
  splitPostgresStatements,
  verifyDatabaseSchemaReady,
  type PostgresMigration,
} from '../src/server/db/migrations';
import {
  inspectSupabaseRealtimeRls,
  REALTIME_RLS_REMEDIATION_SQL,
} from '../src/server/services/realtimeService';
import vercelHandler, { resetVercelAppCacheForTest } from '../src/server/vercelHandler';

function wrapPGliteExecutor(pglite: PGlite, options?: { onSql?: (sql: string) => void }): DbExecutor {
  let txQueue: Promise<void> = Promise.resolve();

  const normalizeValue = (val: unknown): unknown => {
    if (val instanceof Date) return val.toISOString();
    if (typeof val === 'bigint') return Number.isSafeInteger(Number(val)) ? Number(val) : val.toString();
    return val;
  };
  const normalizeRow = <T extends Record<string, unknown>>(row: Record<string, unknown>): T => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      out[k] = normalizeValue(v);
    }
    return out as T;
  };

  const createTxExecutor = (): DbExecutor => ({
    async query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      options?.onSql?.(sql);
      const res = await pglite.query<Record<string, unknown>>(sql, params);
      return {
        rows: res.rows.map((r) => normalizeRow<T>(r)),
        rowCount: res.affectedRows ?? res.rows.length,
      };
    },
    async queryOne<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      options?.onSql?.(sql);
      const res = await pglite.query<Record<string, unknown>>(sql, params);
      return res.rows[0] ? normalizeRow<T>(res.rows[0]) : undefined;
    },
    async execute(sql: string, params: unknown[] = []) {
      options?.onSql?.(sql);
      const res = await pglite.query(sql, params);
      return { rowCount: res.affectedRows ?? res.rows.length ?? 0 };
    },
    async exec(sql: string) {
      options?.onSql?.(sql);
      await pglite.exec(sql);
    },
    async withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
      const sp = `sp_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
      await pglite.exec(`SAVEPOINT ${sp}`);
      try {
        const result = await fn(createTxExecutor());
        await pglite.exec(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (err) {
        await pglite.exec(`ROLLBACK TO SAVEPOINT ${sp}`).catch(() => {});
        throw err;
      }
    },
  });

  const executor: DbExecutor = {
    async query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      options?.onSql?.(sql);
      const res = await pglite.query<Record<string, unknown>>(sql, params);
      return {
        rows: res.rows.map((r) => normalizeRow<T>(r)),
        rowCount: res.affectedRows ?? res.rows.length,
      };
    },
    async queryOne<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      options?.onSql?.(sql);
      const res = await pglite.query<Record<string, unknown>>(sql, params);
      return res.rows[0] ? normalizeRow<T>(res.rows[0]) : undefined;
    },
    async execute(sql: string, params: unknown[] = []) {
      options?.onSql?.(sql);
      const res = await pglite.query(sql, params);
      return { rowCount: res.affectedRows ?? res.rows.length ?? 0 };
    },
    async exec(sql: string) {
      options?.onSql?.(sql);
      await pglite.exec(sql);
    },
    async withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
      const prevQueue = txQueue;
      let releaseLock!: () => void;
      txQueue = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      await prevQueue;

      try {
        await pglite.exec('BEGIN');
        try {
          const result = await fn(createTxExecutor());
          await pglite.exec('COMMIT');
          return result;
        } catch (err) {
          await pglite.exec('ROLLBACK').catch(() => {});
          throw err;
        }
      } finally {
        releaseLock();
      }
    },
    async close() {
      await pglite.close();
    },
  };

  return executor;
}

async function createFreshPg(): Promise<{ pglite: PGlite; executor: DbExecutor }> {
  const pglite = await PGlite.create({ extensions: { pg_trgm } });
  const executor = wrapPGliteExecutor(pglite);
  return { pglite, executor };
}

async function startVercelHttpServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    vercelHandler(req as never, res as never).catch((err) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(String(err));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const url = typeof addr === 'object' && addr ? `http://127.0.0.1:${addr.port}` : '';

  return {
    url,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

describe('PostgreSQL Migrations, Failure Recovery, Concurrency & Serverless Readiness (Tests A–F)', () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevAutoMigrate = process.env.NITOSI_AUTO_MIGRATE_ON_BOOT;

  afterEach(async () => {
    resetVercelAppCacheForTest();
    process.env.NODE_ENV = prevNodeEnv;
    if (prevAutoMigrate !== undefined) {
      process.env.NITOSI_AUTO_MIGRATE_ON_BOOT = prevAutoMigrate;
    } else {
      delete process.env.NITOSI_AUTO_MIGRATE_ON_BOOT;
    }
    await closeDb();
  });

  it('Test A — Fresh database: applies 001–007 cleanly, verifies tables/columns/indexes, and checks optional PostGIS safely', async () => {
    const { pglite, executor } = await createFreshPg();
    try {
      const result = await runMigrations(executor);
      expect(result.applied).toEqual(MIGRATIONS.map((m) => m.id));
      expect(result.skipped).toEqual([]);

      const readiness = await verifyDatabaseSchemaReady(executor);
      expect(readiness.ready).toBe(true);
      expect(readiness.pendingMigrations).toEqual([]);
      expect(readiness.failedMigrations).toEqual([]);
      expect(readiness.missingSchemaObjects).toEqual([]);

      const status = await getMigrationStatus(executor);
      expect(status).toHaveLength(MIGRATIONS.length);
      expect(status.every((s) => s.status === 'APPLIED')).toBe(true);

      const indexesRes = await executor.query<{ indexname: string }>(
        `SELECT indexname
         FROM pg_indexes
         WHERE schemaname = current_schema()
           AND indexname IN (
             'idx_rider_verif_docs_rider',
             'idx_rider_latest_location_coords',
             'idx_rider_location_history_rider_time',
             'idx_delivery_offers_rider_status',
             'idx_dispatch_audit_order',
             'idx_emergency_incidents_status'
           )`,
      );
      expect(indexesRes.rows.map((r) => r.indexname).sort()).toEqual([
        'idx_delivery_offers_rider_status',
        'idx_dispatch_audit_order',
        'idx_emergency_incidents_status',
        'idx_rider_latest_location_coords',
        'idx_rider_location_history_rider_time',
        'idx_rider_verif_docs_rider',
      ]);

      // PostGIS optional check degrades safely without crashing when extension isn't bundled in PGlite
      const postgisEnabledBefore = await isPostGisEnabled(executor);
      expect(typeof postgisEnabledBefore).toBe('boolean');
      const postgisSetupResult = await ensureOptionalPostGisSpatialIndex(executor);
      expect(typeof postgisSetupResult).toBe('boolean');
    } finally {
      await pglite.close();
    }
  }, 30_000);

  it('Test B1 — Existing production failure reproduction: repairs legacy rider tables missing created_at/received_at in 003 without 42703 and preserves all existing rows', async () => {
    const { pglite, executor } = await createFreshPg();
    try {
      // Simulate a legacy production DB where 001 & 002 already ran and rider tables existed from an earlier schema WITHOUT created_at/received_at
      await pglite.exec(`
        CREATE TABLE schema_migrations (
          id TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        INSERT INTO schema_migrations (id) VALUES
          ('001_initial_nitosi_postgres'),
          ('002_payment_integrity_and_reconciliation');

        CREATE TABLE users (
          id TEXT PRIMARY KEY,
          email TEXT,
          password_hash TEXT,
          full_name TEXT NOT NULL,
          phone TEXT NOT NULL,
          role TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE user_sessions (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          role TEXT NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE organisations (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          slug TEXT NOT NULL UNIQUE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE businesses (
          id TEXT PRIMARY KEY,
          organisation_id TEXT NOT NULL,
          slug TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          type TEXT NOT NULL,
          category_label TEXT NOT NULL,
          tagline TEXT NOT NULL,
          description TEXT NOT NULL,
          verification_status TEXT NOT NULL DEFAULT 'VERIFIED',
          area TEXT NOT NULL,
          address TEXT NOT NULL,
          latitude DOUBLE PRECISION NOT NULL,
          longitude DOUBLE PRECISION NOT NULL,
          phone TEXT NOT NULL,
          email TEXT NOT NULL,
          hero_image_url TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE orders (
          id TEXT PRIMARY KEY,
          order_number TEXT NOT NULL UNIQUE,
          customer_id TEXT NOT NULL,
          business_id TEXT NOT NULL,
          fulfilment_method TEXT NOT NULL,
          delivery_area TEXT NOT NULL,
          delivery_address TEXT NOT NULL,
          subtotal_kobo INTEGER NOT NULL,
          delivery_fee_kobo INTEGER NOT NULL,
          service_fee_kobo INTEGER NOT NULL,
          total_kobo INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING',
          payment_status TEXT NOT NULL DEFAULT 'PAID',
          payment_provider TEXT NOT NULL,
          payment_reference TEXT NOT NULL UNIQUE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE order_status_history (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          status TEXT NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          actor_name TEXT NOT NULL
        );
        CREATE TABLE business_verification_photos (
          id TEXT PRIMARY KEY,
          business_id TEXT NOT NULL,
          verification_id TEXT
        );
        CREATE TABLE payments (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL UNIQUE,
          provider TEXT NOT NULL,
          reference TEXT NOT NULL UNIQUE,
          amount_kobo INTEGER NOT NULL,
          status TEXT NOT NULL
        );
        CREATE TABLE delivery_partners (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          phone TEXT NOT NULL,
          zone TEXT NOT NULL,
          is_active BOOLEAN NOT NULL DEFAULT TRUE
        );
        CREATE TABLE delivery_requests (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL UNIQUE,
          partner_id TEXT NOT NULL,
          status TEXT NOT NULL
        );
        CREATE TABLE audit_logs (
          id TEXT PRIMARY KEY,
          event_id TEXT NOT NULL UNIQUE,
          actor_id TEXT NOT NULL,
          actor_email TEXT NOT NULL,
          actor_role TEXT NOT NULL,
          action TEXT NOT NULL,
          entity_type TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          details TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        -- Legacy rider tables missing created_at / received_at (exact root cause of 42703 in 003!)
        CREATE TABLE rider_profiles (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL UNIQUE,
          full_name TEXT NOT NULL,
          phone TEXT NOT NULL,
          verification_status TEXT NOT NULL DEFAULT 'APPROVED',
          availability_status TEXT NOT NULL DEFAULT 'ONLINE'
        );
        CREATE TABLE rider_verification_documents (
          id TEXT PRIMARY KEY,
          rider_id TEXT NOT NULL,
          document_type TEXT NOT NULL,
          original_filename TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          storage_path TEXT NOT NULL UNIQUE,
          verification_status TEXT NOT NULL DEFAULT 'APPROVED'
        );
        CREATE TABLE rider_verification_photo_blobs (
          storage_path TEXT PRIMARY KEY,
          data BYTEA NOT NULL
        );
        CREATE TABLE rider_latest_location (
          rider_id TEXT PRIMARY KEY,
          latitude DOUBLE PRECISION NOT NULL,
          longitude DOUBLE PRECISION NOT NULL
        );
        CREATE TABLE rider_location_history (
          id TEXT PRIMARY KEY,
          rider_id TEXT NOT NULL,
          latitude DOUBLE PRECISION NOT NULL,
          longitude DOUBLE PRECISION NOT NULL
        );
        CREATE TABLE dispatch_cycles (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL DEFAULT 'ASSIGNED'
        );
        CREATE TABLE delivery_offers (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          rider_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'ACCEPTED'
        );
        CREATE TABLE dispatch_audit_events (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL
        );
        CREATE TABLE emergency_incidents (
          id TEXT PRIMARY KEY,
          rider_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'OPEN'
        );

        -- Real production records that MUST be preserved intact
        INSERT INTO users (id, email, full_name, phone, role) VALUES
          ('usr-cust-1', 'buyer@osogbo.ng', 'Real Buyer', '+2348011112222', 'CUSTOMER'),
          ('usr-rider-1', 'rider@osogbo.ng', 'Real Rider', '+2348033334444', 'RIDER');
        INSERT INTO organisations (id, name, slug) VALUES ('org-1', 'Osogbo Meds', 'osogbo-meds');
        INSERT INTO businesses (
          id, organisation_id, slug, name, type, category_label, tagline, description,
          area, address, latitude, longitude, phone, email, hero_image_url
        ) VALUES (
          'biz-1', 'org-1', 'osogbo-pharmacy', 'Osogbo Pharmacy', 'PHARMACY', 'Pharmacy', 'Tag', 'Desc',
          'Oke-Fia', '12 Station Rd', 7.771, 4.556, '+2348055556666', 'biz@osogbo.ng', '/hero.jpg'
        );
        INSERT INTO orders (
          id, order_number, customer_id, business_id, fulfilment_method,
          delivery_area, delivery_address, subtotal_kobo, delivery_fee_kobo, service_fee_kobo,
          total_kobo, payment_provider, payment_reference
        ) VALUES (
          'ord-1', 'ORD-REAL-1001', 'usr-cust-1', 'biz-1', 'DELIVERY',
          'Oke-Fia', '15 Ring Rd', 250000, 50000, 10000, 310000, 'PAYSTACK', 'PSK-REAL-1'
        );
        INSERT INTO rider_profiles (id, user_id, full_name, phone) VALUES
          ('rider-1', 'usr-rider-1', 'Real Rider', '+2348033334444');
        INSERT INTO rider_verification_documents (
          id, rider_id, document_type, original_filename, mime_type, size_bytes, storage_path
        ) VALUES (
          'rdoc-1', 'rider-1', 'MOTORCYCLE_OWNERSHIP', 'papers.jpg', 'image/jpeg', 12040, 'riders/rider-1/papers.jpg'
        );
        INSERT INTO delivery_requests (id, order_id, partner_id, status) VALUES
          ('deliv-1', 'ord-1', 'partner-legacy', 'ASSIGNED');
      `);

      const result = await runMigrations(executor);
      expect(result.skipped).toEqual([
        '001_initial_nitosi_postgres',
        '002_payment_integrity_and_reconciliation',
      ]);
      expect(result.applied).toEqual([
        '003_rider_dispatch_postgis',
        '004_demo_record_isolation',
        '005_schema_column_reconciliation',
        '006_rider_schema_and_realtime_reconciliation',
        '007_realtime_rls_and_diagnostics',
        '008_dispatch_source_and_audit',
        '009_reconcile_delivery_offers_legacy_columns',
        '010_auth_otp_and_email_verification',
      ]);

      // Confirm pre-existing rows survived intact with backfilled created_at / received_at defaults
      const docRow = await executor.queryOne<{
        id: string;
        storage_path: string;
        created_at: string;
      }>("SELECT id, storage_path, created_at FROM rider_verification_documents WHERE id = 'rdoc-1'");
      expect(docRow?.id).toBe('rdoc-1');
      expect(docRow?.storage_path).toBe('riders/rider-1/papers.jpg');
      expect(docRow?.created_at).toBeTruthy();

      const orderRow = await executor.queryOne<{ order_number: string; total_kobo: number; is_demo: boolean }>(
        "SELECT order_number, total_kobo, is_demo FROM orders WHERE id = 'ord-1'",
      );
      expect(orderRow).toEqual({
        order_number: 'ORD-REAL-1001',
        total_kobo: 310000,
        is_demo: false,
      });

      // Confirm new constraints allow RIDER role
      await expect(
        executor.execute(
          "INSERT INTO users (id, email, full_name, phone, role) VALUES ('usr-rider-2', 'r2@osogbo.ng', 'Rider Two', '+2348099990000', 'RIDER')",
        ),
      ).resolves.toMatchObject({ rowCount: 1 });

      const readiness = await verifyDatabaseSchemaReady(executor);
      expect(readiness.ready).toBe(true);
      expect(readiness.missingSchemaObjects).toEqual([]);
    } finally {
      await pglite.close();
    }
  });

  it('Test B1b — Exact live production snapshot: repairs partial legacy rider tables (missing storage_path unique, created_at, received_at, status) + creates missing dispatch tables, then auth succeeds', async () => {
    const { pglite, executor } = await createFreshPg();
    setTestDb(executor);
    try {
      await pglite.exec(`
        CREATE TABLE schema_migrations (
          id TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        INSERT INTO schema_migrations (id) VALUES
          ('001_initial_nitosi_postgres'),
          ('002_payment_integrity_and_reconciliation');

        CREATE TABLE users (
          id TEXT PRIMARY KEY,
          email TEXT,
          password_hash TEXT,
          full_name TEXT NOT NULL DEFAULT '',
          phone TEXT NOT NULL DEFAULT '',
          phone_normalized TEXT,
          is_ussd_guest BOOLEAN NOT NULL DEFAULT FALSE,
          role TEXT NOT NULL DEFAULT 'CUSTOMER',
          is_suspended BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE user_sessions (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          role TEXT NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL,
          revoked_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE businesses (
          id TEXT PRIMARY KEY,
          verification_status TEXT NOT NULL DEFAULT 'VERIFIED',
          is_demo BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE orders (
          id TEXT PRIMARY KEY,
          order_number TEXT NOT NULL UNIQUE,
          payment_reference TEXT NOT NULL UNIQUE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE order_status_history (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          status TEXT NOT NULL
        );
        CREATE TABLE business_verification_photos (
          id TEXT PRIMARY KEY,
          business_id TEXT NOT NULL
        );
        CREATE TABLE payments (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL UNIQUE,
          provider TEXT NOT NULL,
          reference TEXT NOT NULL UNIQUE,
          amount_kobo INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING'
        );
        CREATE TABLE delivery_requests (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL UNIQUE,
          partner_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'REQUESTED',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE audit_logs (
          id TEXT PRIMARY KEY,
          event_id TEXT NOT NULL UNIQUE,
          request_id TEXT,
          outcome TEXT NOT NULL DEFAULT 'SUCCESS',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        -- Existing partial tables in production:
        CREATE TABLE rider_profiles (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL UNIQUE,
          verification_status TEXT NOT NULL DEFAULT 'APPROVED',
          availability_status TEXT NOT NULL DEFAULT 'ONLINE',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        -- No UNIQUE constraint on storage_path and no created_at column
        CREATE TABLE rider_verification_documents (
          id TEXT PRIMARY KEY,
          rider_id TEXT NOT NULL,
          storage_path TEXT NOT NULL
        );
        CREATE TABLE rider_location_history (
          id TEXT PRIMARY KEY,
          rider_id TEXT NOT NULL
        );
        CREATE TABLE delivery_offers (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          rider_id TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);

      const readinessBefore = await verifyDatabaseSchemaReady(executor);
      expect(readinessBefore.ready).toBe(false);
      expect(readinessBefore.pendingMigrations).toEqual([
        '003_rider_dispatch_postgis',
        '004_demo_record_isolation',
        '005_schema_column_reconciliation',
        '006_rider_schema_and_realtime_reconciliation',
        '007_realtime_rls_and_diagnostics',
        '008_dispatch_source_and_audit',
        '009_reconcile_delivery_offers_legacy_columns',
        '010_auth_otp_and_email_verification',
      ]);
      expect(readinessBefore.missingSchemaObjects).toEqual([
        'users.is_demo',
        'orders.is_demo',
        'rider_profiles.operational_state',
        'rider_profiles.is_demo',
        'rider_verification_documents.created_at',
        'rider_latest_location',
        'rider_location_history.received_at',
        'delivery_requests.rider_id',
        'dispatch_cycles',
        'delivery_offers.status',
        'delivery_offers.dispatch_source',
        'delivery_offers.dispatched_by_admin_id',
        'dispatch_audit_events',
        'emergency_incidents',
      ]);

      const migrationResult = await runMigrations(executor);
      expect(migrationResult.applied).toEqual([
        '003_rider_dispatch_postgis',
        '004_demo_record_isolation',
        '005_schema_column_reconciliation',
        '006_rider_schema_and_realtime_reconciliation',
        '007_realtime_rls_and_diagnostics',
        '008_dispatch_source_and_audit',
        '009_reconcile_delivery_offers_legacy_columns',
        '010_auth_otp_and_email_verification',
      ]);

      const readinessAfter = await verifyDatabaseSchemaReady(executor);
      expect(readinessAfter.ready).toBe(true);
      expect(readinessAfter.missingSchemaObjects).toEqual([]);

      resetVercelAppCacheForTest();
      const srv = await startVercelHttpServer();
      try {
        const sRes = await fetch(`${srv.url}/api/auth/session`);
        const aRes = await fetch(`${srv.url}/api/auth/admin/status`);
        expect(sRes.status).toBe(200);
        expect(aRes.status).toBe(200);
      } finally {
        await srv.close();
      }
    } finally {
      await pglite.close();
    }
  });

  it('Test B2 — Corrective migration 006 repairs databases where 001–005 were already marked applied while missing rider columns/indexes', async () => {
    const { pglite, executor } = await createFreshPg();
    try {
      // Seed full tables from 001–005, EXCEPT drop/omit the exact rider columns fixed by 006 and mark 001–005 applied
      await pglite.exec(`
        CREATE TABLE schema_migrations (
          id TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        INSERT INTO schema_migrations (id) VALUES
          ('001_initial_nitosi_postgres'),
          ('002_payment_integrity_and_reconciliation'),
          ('003_rider_dispatch_postgis'),
          ('004_demo_record_isolation'),
          ('005_schema_column_reconciliation');

        CREATE TABLE users (
          id TEXT PRIMARY KEY,
          email TEXT,
          password_hash TEXT,
          full_name TEXT NOT NULL DEFAULT '',
          phone TEXT NOT NULL DEFAULT '',
          phone_normalized TEXT,
          is_ussd_guest BOOLEAN NOT NULL DEFAULT FALSE,
          role TEXT NOT NULL DEFAULT 'CUSTOMER',
          is_suspended BOOLEAN NOT NULL DEFAULT FALSE,
          is_demo BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE user_sessions (
          id TEXT PRIMARY KEY,
          user_id TEXT,
          role TEXT NOT NULL DEFAULT 'CUSTOMER',
          expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          revoked_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE businesses (
          id TEXT PRIMARY KEY,
          verification_status TEXT NOT NULL DEFAULT 'VERIFIED',
          is_demo BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE orders (
          id TEXT PRIMARY KEY,
          order_number TEXT,
          payment_reference TEXT,
          is_demo BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE order_status_history (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          status TEXT NOT NULL
        );
        CREATE TABLE business_verification_photos (
          id TEXT PRIMARY KEY,
          business_id TEXT NOT NULL
        );
        CREATE TABLE payments (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL UNIQUE,
          provider TEXT NOT NULL,
          reference TEXT NOT NULL UNIQUE,
          amount_kobo INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING'
        );
        CREATE TABLE audit_logs (
          id TEXT PRIMARY KEY,
          event_id TEXT NOT NULL UNIQUE,
          request_id TEXT,
          outcome TEXT NOT NULL DEFAULT 'SUCCESS',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE rider_profiles (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          verification_status TEXT NOT NULL DEFAULT 'APPROVED',
          availability_status TEXT NOT NULL DEFAULT 'ONLINE',
          operational_state TEXT NOT NULL DEFAULT 'ONLINE_AVAILABLE',
          is_demo BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE rider_verification_documents (
          id TEXT PRIMARY KEY,
          rider_id TEXT NOT NULL,
          storage_path TEXT NOT NULL UNIQUE
        );
        CREATE TABLE rider_verification_photo_blobs (
          storage_path TEXT PRIMARY KEY,
          data BYTEA NOT NULL
        );
        CREATE TABLE rider_latest_location (
          rider_id TEXT PRIMARY KEY,
          latitude DOUBLE PRECISION NOT NULL,
          longitude DOUBLE PRECISION NOT NULL
        );
        CREATE TABLE rider_location_history (
          id TEXT PRIMARY KEY,
          rider_id TEXT NOT NULL
        );
        CREATE TABLE delivery_requests (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL UNIQUE,
          rider_id TEXT,
          status TEXT NOT NULL DEFAULT 'REQUESTED'
        );
        CREATE TABLE dispatch_cycles (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL DEFAULT 'SEARCHING',
          is_demo BOOLEAN NOT NULL DEFAULT FALSE
        );
        CREATE TABLE delivery_offers (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          rider_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING',
          expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE dispatch_audit_events (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL
        );
        CREATE TABLE emergency_incidents (
          id TEXT PRIMARY KEY,
          rider_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'OPEN',
          is_demo BOOLEAN NOT NULL DEFAULT FALSE
        );

        INSERT INTO rider_verification_documents (id, rider_id, storage_path)
        VALUES ('rdoc-legacy-2', 'rider-legacy', 'riders/rider-legacy/id.png');
      `);

      const readinessBefore = await verifyDatabaseSchemaReady(executor);
      expect(readinessBefore.ready).toBe(false);
      expect(readinessBefore.pendingMigrations).toEqual([
        '006_rider_schema_and_realtime_reconciliation',
        '007_realtime_rls_and_diagnostics',
        '008_dispatch_source_and_audit',
        '009_reconcile_delivery_offers_legacy_columns',
        '010_auth_otp_and_email_verification',
      ]);
      expect(readinessBefore.missingSchemaObjects).toContain('rider_verification_documents.created_at');

      const result = await runMigrations(executor);
      expect(result.applied).toEqual([
        '006_rider_schema_and_realtime_reconciliation',
        '007_realtime_rls_and_diagnostics',
        '008_dispatch_source_and_audit',
        '009_reconcile_delivery_offers_legacy_columns',
        '010_auth_otp_and_email_verification',
      ]);

      const doc = await executor.queryOne<{ id: string; created_at: string }>(
        "SELECT id, created_at FROM rider_verification_documents WHERE id = 'rdoc-legacy-2'",
      );
      expect(doc?.id).toBe('rdoc-legacy-2');
      expect(doc?.created_at).toBeTruthy();

      const readinessAfter = await verifyDatabaseSchemaReady(executor);
      expect(readinessAfter.ready).toBe(true);
      expect(readinessAfter.missingSchemaObjects).toEqual([]);
    } finally {
      await pglite.close();
    }
  });

  it('Test B4 — Migration 009 relaxes legacy delivery_offers.assignment_id NOT NULL without losing existing rows/FKs and recovers stranded dispatch_cycles', async () => {
    const { pglite, executor } = await createFreshPg();
    try {
      await runMigrations(executor);

      // Simulate drifted production DB where 001..008 applied, but pre-003 delivery_offers retained assignment_id NOT NULL + FK
      await pglite.exec(`
        DELETE FROM schema_migrations WHERE id = '009_reconcile_delivery_offers_legacy_columns';
        CREATE TABLE IF NOT EXISTS legacy_assignments (
          id TEXT PRIMARY KEY
        );
        INSERT INTO legacy_assignments (id) VALUES ('asgn-legacy-1');
        ALTER TABLE delivery_offers ADD COLUMN assignment_id TEXT REFERENCES legacy_assignments(id);
        INSERT INTO users (id, email, full_name, phone, role) VALUES
          ('usr-b4-cust', 'b4cust@nitosi.ng', 'B4 Cust', '+2348010001111', 'CUSTOMER'),
          ('usr-b4-rid', 'b4rid@nitosi.ng', 'B4 Rider', '+2348010002222', 'RIDER');
        INSERT INTO organisations (id, name, slug) VALUES ('org-b4', 'B4 Org', 'b4-org');
        INSERT INTO businesses (
          id, organisation_id, slug, name, type, category_label, tagline, description,
          area, address, latitude, longitude, phone, email, hero_image_url
        ) VALUES (
          'biz-b4', 'org-b4', 'b4-biz', 'B4 Biz', 'RESTAURANT', 'Food', 'Tag', 'Desc',
          'Oke-Fia', '1 Main St', 7.7725, 4.552, '+2348010003333', 'b4@nitosi.ng', '/hero.jpg'
        );
        INSERT INTO orders (
          id, order_number, customer_id, business_id, fulfilment_method,
          delivery_area, delivery_address, subtotal_kobo, delivery_fee_kobo, service_fee_kobo,
          total_kobo, status, payment_status, payment_provider, payment_reference
        ) VALUES
          ('ord-b4-1', 'ORD-B4-1', 'usr-b4-cust', 'biz-b4', 'DELIVERY', 'Oke-Fia', '2 Main St', 100000, 70000, 2500, 172500, 'READY', 'PAID', 'PAYSTACK', 'PSK-B4-1'),
          ('ord-b4-2', 'ORD-B4-2', 'usr-b4-cust', 'biz-b4', 'DELIVERY', 'Oke-Fia', '3 Main St', 100000, 70000, 2500, 172500, 'READY', 'PAID', 'PAYSTACK', 'PSK-B4-2');
        INSERT INTO rider_profiles (id, user_id, full_name, phone, verification_status, availability_status)
          VALUES ('rider-b4-1', 'usr-b4-rid', 'B4 Rider', '+2348010002222', 'APPROVED', 'ONLINE');
        INSERT INTO dispatch_cycles (id, order_id, status, next_wave_at) VALUES
          ('cyc-b4-1', 'ord-b4-1', 'ASSIGNED', NULL),
          ('cyc-b4-stranded', 'ord-b4-2', 'SEARCHING', NULL);
        INSERT INTO delivery_offers (
          id, dispatch_cycle_id, order_id, rider_id, dispatch_wave, status,
          estimated_pickup_seconds, estimated_pickup_distance_meters, assignment_id, expires_at
        ) VALUES (
          'off-b4-legacy', 'cyc-b4-1', 'ord-b4-1', 'rider-b4-1', 1, 'ACCEPTED',
          120, 500, 'asgn-legacy-1', NOW() + INTERVAL '5 minutes'
        );
        ALTER TABLE delivery_offers ALTER COLUMN assignment_id SET NOT NULL;
      `);

      const res = await runMigrations(executor);
      expect(res.applied).toEqual(['009_reconcile_delivery_offers_legacy_columns']);

      // Existing legacy row & assignment_id value must survive intact
      const legacyOffer = await executor.queryOne<{ id: string; assignment_id: string | null }>(
        "SELECT id, assignment_id FROM delivery_offers WHERE id = 'off-b4-legacy'",
      );
      expect(legacyOffer).toEqual({ id: 'off-b4-legacy', assignment_id: 'asgn-legacy-1' });

      // Canonical insert omitting assignment_id now succeeds cleanly
      const canonicalInsert = await executor.execute(
        `INSERT INTO delivery_offers (
           id, dispatch_cycle_id, order_id, rider_id, dispatch_wave, dispatch_source, status,
           estimated_pickup_seconds, estimated_pickup_distance_meters, estimated_earnings_kobo,
           is_emergency_rescue, ranking_summary, idempotency_key, expires_at
         ) VALUES (
           'off-b4-new', 'cyc-b4-stranded', 'ord-b4-2', 'rider-b4-1', 1, 'AUTO_WAVE', 'PENDING',
           180, 750, 60000, FALSE, 'Wave 1', 'idem-b4-new', NOW() + INTERVAL '5 minutes'
         )`,
      );
      expect(canonicalInsert.rowCount).toBe(1);

      // Stranded SEARCHING cycle with next_wave_at IS NULL and 0 pending offers was recovered to ESCALATED_TO_OPS
      const recoveredCycle = await executor.queryOne<{ status: string; next_wave_at: string | null }>(
        "SELECT status, next_wave_at FROM dispatch_cycles WHERE id = 'cyc-b4-stranded'",
      );
      expect(recoveredCycle?.status).toBe('ESCALATED_TO_OPS');
      expect(recoveredCycle?.next_wave_at).toBeTruthy();
    } finally {
      await pglite.close();
    }
  });

  it('Test B3 — Realtime RLS diagnostics detect NOT_APPLICABLE, POLICY_MISSING (with SQL remediation), and READY after applying Supabase policy', async () => {
    const { pglite, executor } = await createFreshPg();
    try {
      // 1. Plain Postgres / PGlite without realtime.messages returns NOT_APPLICABLE
      const plainDiag = await inspectSupabaseRealtimeRls(executor);
      expect(plainDiag).toEqual({
        realtimeMessagesTableExists: false,
        realtimeMessagesRlsEnabled: null,
        realtimeSelectPolicyPresent: false,
        realtimePolicyNames: [],
        rlsStatus: 'NOT_APPLICABLE',
        remediationSql: null,
      });

      // 2. Simulate Supabase realtime.messages with RLS enabled and NO SELECT policy -> POLICY_MISSING
      await pglite.exec(`
        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
            CREATE ROLE authenticated NOLOGIN;
          END IF;
        END $$;
        CREATE SCHEMA IF NOT EXISTS realtime;
        CREATE SCHEMA IF NOT EXISTS auth;
        CREATE OR REPLACE FUNCTION realtime.topic() RETURNS TEXT LANGUAGE SQL STABLE AS $$ SELECT ''::text $$;
        CREATE OR REPLACE FUNCTION auth.jwt() RETURNS JSONB LANGUAGE SQL STABLE AS $$ SELECT '{}'::jsonb $$;
        CREATE TABLE realtime.messages (
          id TEXT PRIMARY KEY,
          topic TEXT NOT NULL
        );
        ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
      `);

      const missingPolicyDiag = await inspectSupabaseRealtimeRls(executor);
      expect(missingPolicyDiag.realtimeMessagesTableExists).toBe(true);
      expect(missingPolicyDiag.realtimeMessagesRlsEnabled).toBe(true);
      expect(missingPolicyDiag.realtimeSelectPolicyPresent).toBe(false);
      expect(missingPolicyDiag.rlsStatus).toBe('POLICY_MISSING');
      expect(missingPolicyDiag.remediationSql).toContain('nitosi_rider_private_realtime_read');
      expect(missingPolicyDiag.remediationSql).toBe(REALTIME_RLS_REMEDIATION_SQL);

      // 3. Running migrations applies 007 which creates nitosi_rider_private_realtime_read -> READY
      await runMigrations(executor);
      const readyDiag = await inspectSupabaseRealtimeRls(executor);
      expect(readyDiag.realtimeMessagesTableExists).toBe(true);
      expect(readyDiag.realtimeMessagesRlsEnabled).toBe(true);
      expect(readyDiag.realtimeSelectPolicyPresent).toBe(true);
      expect(readyDiag.realtimePolicyNames).toContain('nitosi_rider_private_realtime_read');
      expect(readyDiag.rlsStatus).toBe('READY');
      expect(readyDiag.remediationSql).toBeNull();
    } finally {
      await pglite.close();
    }
  });

  it('Test C — Migration retry: rolls back partial DDL, records FAILED state (never APPLIED), exposes failing statement diagnostics, and succeeds cleanly on retry', async () => {
    const { pglite, executor } = await createFreshPg();
    try {
      const m1: PostgresMigration = {
        id: '001_test_base',
        sql: 'CREATE TABLE IF NOT EXISTS retry_base (id TEXT PRIMARY KEY);',
      };
      const brokenM2: PostgresMigration = {
        id: '002_test_broken_index',
        sql: `
          CREATE TABLE IF NOT EXISTS retry_partial_table (id TEXT PRIMARY KEY, rider_id TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS idx_retry_partial_created ON retry_partial_table (rider_id, created_at DESC);
        `,
      };
      const m3: PostgresMigration = {
        id: '003_test_followup',
        sql: 'ALTER TABLE retry_partial_table ADD COLUMN IF NOT EXISTS note TEXT;',
      };

      let capturedError: unknown;
      try {
        await runMigrationsWithList(executor, [m1, brokenM2, m3]);
      } catch (err) {
        capturedError = err;
      }

      expect(capturedError).toBeInstanceOf(MigrationExecutionError);
      const migErr = capturedError as MigrationExecutionError;
      expect(migErr.migrationId).toBe('002_test_broken_index');
      expect(migErr.code).toBe('42703');
      expect(migErr.schemaHint).toContain('created_at');
      expect(migErr.statementIndex).toBe(2);
      expect(migErr.failingStatement).toContain('CREATE INDEX IF NOT EXISTS idx_retry_partial_created');

      // Savepoint rollback must ensure retry_partial_table was NOT left partially created
      const partialTableCheck = await executor.queryOne<{ tbl: string | null }>(
        "SELECT to_regclass('retry_partial_table')::text AS tbl",
      );
      expect(partialTableCheck?.tbl).toBeNull();

      // History must show m1=APPLIED, m2=FAILED, m3=PENDING
      const statusesAfterFail = await getMigrationStatus(executor, [m1, brokenM2, m3]);
      expect(statusesAfterFail[0]).toMatchObject({ id: '001_test_base', status: 'APPLIED' });
      expect(statusesAfterFail[1]).toMatchObject({
        id: '002_test_broken_index',
        status: 'FAILED',
        lastErrorCode: '42703',
      });
      expect(statusesAfterFail[1]?.failingStatement).toContain('idx_retry_partial_created');
      expect(statusesAfterFail[2]).toMatchObject({ id: '003_test_followup', status: 'PENDING' });

      const readinessOnFail = await verifyDatabaseSchemaReady(executor, [m1, brokenM2, m3]);
      expect(readinessOnFail.ready).toBe(false);
      expect(readinessOnFail.failedMigrations.map((f) => f.id)).toEqual(['002_test_broken_index']);

      // Fix m2 and retry
      const fixedM2: PostgresMigration = {
        id: '002_test_broken_index',
        sql: `
          CREATE TABLE IF NOT EXISTS retry_partial_table (id TEXT PRIMARY KEY, rider_id TEXT NOT NULL);
          ALTER TABLE retry_partial_table ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
          CREATE INDEX IF NOT EXISTS idx_retry_partial_created ON retry_partial_table (rider_id, created_at DESC);
        `,
      };

      const retryResult = await runMigrationsWithList(executor, [m1, fixedM2, m3]);
      expect(retryResult.skipped).toEqual(['001_test_base']);
      expect(retryResult.applied).toEqual(['002_test_broken_index', '003_test_followup']);

      const statusesAfterRetry = await getMigrationStatus(executor, [m1, fixedM2, m3]);
      expect(statusesAfterRetry.every((s) => s.status === 'APPLIED')).toBe(true);
      expect(statusesAfterRetry[1]?.lastErrorCode).toBeNull();
      expect(statusesAfterRetry[1]?.failingStatement).toBeNull();
    } finally {
      await pglite.close();
    }
  }, 30_000);

  it('Test D — Duplicate concurrent execution: coordinates safely via pg_advisory_xact_lock without conflicts or duplicate execution', async () => {
    const pglite = await PGlite.create({ extensions: { pg_trgm } });
    const executedSql: string[] = [];
    const executor = wrapPGliteExecutor(pglite, {
      onSql: (sql) => executedSql.push(sql),
    });

    try {
      const results = await Promise.all([
        runMigrations(executor),
        runMigrations(executor),
        runMigrations(executor),
      ]);

      const totalAppliedCounts = results.map((r) => r.applied.length);
      expect(totalAppliedCounts.filter((count) => count === MIGRATIONS.length)).toHaveLength(1);
      expect(totalAppliedCounts.filter((count) => count === 0)).toHaveLength(2);
      expect(executedSql.some((s) => s.includes('pg_advisory_xact_lock'))).toBe(true);

      const readiness = await verifyDatabaseSchemaReady(executor);
      expect(readiness.ready).toBe(true);

      // Also verify explicit non-transactional migration mode works cleanly
      const nonTxMigration: PostgresMigration = {
        id: '999_non_tx_test',
        sql: 'CREATE TABLE IF NOT EXISTS non_tx_check (id TEXT PRIMARY KEY);',
        transactional: false,
      };
      const nonTxRes = await runMigrationsWithList(executor, [...MIGRATIONS, nonTxMigration]);
      expect(nonTxRes.applied).toEqual(['999_non_tx_test']);
      expect(nonTxRes.skipped).toEqual(MIGRATIONS.map((m) => m.id));
    } finally {
      await pglite.close();
    }
  }, 30_000);

  it('Test E — Authentication endpoints: /api/auth/session and /api/auth/admin/status succeed normally on a migrated DB', async () => {
    const { pglite, executor } = await createFreshPg();
    setTestDb(executor);
    await runMigrations(executor);
    resetVercelAppCacheForTest();

    const srv = await startVercelHttpServer();
    try {
      const sessionRes = await fetch(`${srv.url}/api/auth/session`);
      expect(sessionRes.status).toBe(200);
      const sessionJson = (await sessionRes.json()) as { authenticated: boolean; user: unknown };
      expect(sessionJson).toEqual({ authenticated: false, user: null });

      const statusRes = await fetch(`${srv.url}/api/auth/admin/status`);
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as {
        hasClaimedAdmin: boolean;
        passcodeConfigured: boolean;
        demoDataEnabled: boolean;
      };
      expect(statusJson.hasClaimedAdmin).toBe(false);
      expect(statusJson.demoDataEnabled).toBe(false);
    } finally {
      await srv.close();
      await pglite.close();
    }
  }, 30_000);

  it('Test F — Production readiness: HTTP auth requests execute zero DDL, reject unready schemas with 503 SCHEMA_MIGRATION_REQUIRED, and split DO $$ blocks accurately', async () => {
    const statements = splitPostgresStatements(`
      -- leading comment
      ALTER TABLE foo ADD COLUMN IF NOT EXISTS bar TEXT DEFAULT 'a;b';
      DO $$
      BEGIN
        IF EXISTS (SELECT 1) THEN
          /* inner ; comment */
          EXECUTE 'SELECT 1';
        END IF;
      END $$;
      CREATE INDEX IF NOT EXISTS idx_foo ON foo (bar);
    `);
    expect(statements).toHaveLength(3);
    expect(statements[0]).toContain("DEFAULT 'a;b'");
    expect(statements[1]).toContain('DO $$');
    expect(statements[2]).toContain('CREATE INDEX IF NOT EXISTS idx_foo');

    const pglite = await PGlite.create({ extensions: { pg_trgm } });
    const runtimeSqlLog: string[] = [];
    let recordingRuntimeSql = false;
    const executor = wrapPGliteExecutor(pglite, {
      onSql: (sql) => {
        if (recordingRuntimeSql) {
          runtimeSqlLog.push(sql);
        }
      },
    });
    setTestDb(executor);
    resetVercelAppCacheForTest();

    const srv = await startVercelHttpServer();
    try {
      // 1. Before running db:migrate, Vercel handler must refuse incompatible/empty DB with 503 SCHEMA_MIGRATION_REQUIRED without running DDL
      recordingRuntimeSql = true;
      const unreadySessionRes = await fetch(`${srv.url}/api/auth/session`);
      expect(unreadySessionRes.status).toBe(503);
      const unreadyJson = (await unreadySessionRes.json()) as {
        error: {
          code: string;
          stage: string;
          pendingMigrations: string[];
          missingSchemaObjects: string[];
        };
      };
      expect(unreadyJson.error.code).toBe('SCHEMA_MIGRATION_REQUIRED');
      expect(unreadyJson.error.stage).toBe('schema_readiness');
      expect(unreadyJson.error.pendingMigrations).toEqual(MIGRATIONS.map((m) => m.id));
      expect(unreadyJson.error.missingSchemaObjects.length).toBeGreaterThan(0);

      // Prove no DDL ran during the rejected auth request
      const ddlDuringUnready = runtimeSqlLog.filter((s) =>
        /^\s*(?:CREATE|ALTER|DROP|INSERT\s+INTO\s+schema_migrations|UPDATE\s+schema_migrations)/i.test(s),
      );
      expect(ddlDuringUnready).toEqual([]);

      // 2. Run controlled out-of-band migration (equivalent to npm run db:migrate)
      recordingRuntimeSql = false;
      await runMigrations(executor);
      resetVercelAppCacheForTest();

      // 3. Repeated cold + warm requests must return 200 and execute ZERO DDL statements
      recordingRuntimeSql = true;
      runtimeSqlLog.length = 0;

      const s1 = await fetch(`${srv.url}/api/auth/session`);
      const a1 = await fetch(`${srv.url}/api/auth/admin/status`);
      expect(s1.status).toBe(200);
      expect(a1.status).toBe(200);

      // Force another cold-start simulation to confirm readiness check also executes zero DDL
      resetVercelAppCacheForTest();
      const s2 = await fetch(`${srv.url}/api/auth/session`);
      const a2 = await fetch(`${srv.url}/api/auth/admin/status`);
      expect(s2.status).toBe(200);
      expect(a2.status).toBe(200);

      const ddlDuringRequests = runtimeSqlLog.filter((s) =>
        /\b(?:CREATE\s+TABLE|CREATE\s+INDEX|ALTER\s+TABLE|DROP\s+|INSERT\s+INTO\s+schema_migrations|UPDATE\s+schema_migrations|pg_advisory_xact_lock)\b/i.test(
          s,
        ),
      );
      expect(ddlDuringRequests).toEqual([]);
      expect(crypto.createHash('sha256').update('ok').digest('hex')).toBeTruthy();
    } finally {
      await srv.close();
      await pglite.close();
    }
  }, 30_000);
});
