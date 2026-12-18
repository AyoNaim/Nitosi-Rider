import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { assertSeedAllowed, getDemoDataConfig, isDemoDataEnabled } from '../src/server/config/demoConfig';
import { createApiApp } from '../src/server/app';
import { closeDb, setTestDb, type DbExecutor } from '../src/server/db/client';
import { runMigrations } from '../src/server/db/migrations';
import { createLocalDevPgExecutor } from '../src/server/db/localDevPg';
import { seedInitialData } from '../src/server/db/seed';
import { getAnalyticsSummary } from '../src/server/services/analyticsService';
import { resetVercelAppCacheForTest } from '../src/server/vercelHandler';
import vercelHandler from '../src/server/vercelHandler';
import { installTestOtpCapture, verifyTestEmailOtp } from './helpers/otpTestHelper';

let server: http.Server;
let baseUrl = '';

async function api<T = Record<string, unknown>>(
  reqPath: string,
  options: {
    method?: string;
    token?: string;
    cookie?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; data: T; headers: Headers }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (options.cookie) {
    headers.Cookie = options.cookie;
  }

  const res = await fetch(`${baseUrl}${reqPath}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data, headers: res.headers };
}

describe('Centralized ENABLE_DEMO_DATA Isolation, Claim Console & Serverless Stability', () => {
  const prevDemoEnv = process.env.ENABLE_DEMO_DATA;
  const prevAllowProd = process.env.ALLOW_PRODUCTION_SEED;
  const prevVercelEnv = process.env.VERCEL_ENV;

  let executor: Awaited<ReturnType<typeof createLocalDevPgExecutor>>;
  let adminCookie = '';
  let realRiderToken = '';
  let realCustomerToken = '';
  let realBusinessId = '';

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    delete process.env.VERCEL_ENV;
    delete process.env.ENABLE_DEMO_DATA;

    executor = await createLocalDevPgExecutor();
    setTestDb(executor);
    await runMigrations();

    const app = createApiApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr !== 'string') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  }, 30_000);

  beforeEach(() => {
    delete process.env.VERCEL_ENV;
    delete process.env.ALLOW_PRODUCTION_SEED;
    delete process.env.ENABLE_DEMO_DATA;
  });

  afterAll(async () => {
    resetVercelAppCacheForTest();
    if (prevDemoEnv !== undefined) process.env.ENABLE_DEMO_DATA = prevDemoEnv;
    else delete process.env.ENABLE_DEMO_DATA;
    if (prevAllowProd !== undefined) process.env.ALLOW_PRODUCTION_SEED = prevAllowProd;
    else delete process.env.ALLOW_PRODUCTION_SEED;
    if (prevVercelEnv !== undefined) process.env.VERCEL_ENV = prevVercelEnv;
    else delete process.env.VERCEL_ENV;

    await new Promise<void>((resolve) => {
      if (server) server.close(() => resolve());
      else resolve();
    });
    await closeDb();
  });

  it('1. Fails closed on ENABLE_DEMO_DATA when unset, invalid, or false', () => {
    delete process.env.ENABLE_DEMO_DATA;
    expect(isDemoDataEnabled()).toBe(false);
    expect(getDemoDataConfig().source).toBe('default_disabled');

    process.env.ENABLE_DEMO_DATA = '';
    expect(isDemoDataEnabled()).toBe(false);

    process.env.ENABLE_DEMO_DATA = 'yes';
    expect(isDemoDataEnabled()).toBe(false);
    expect(getDemoDataConfig().source).toBe('invalid_fail_closed');
    expect(getDemoDataConfig().isValid).toBe(false);

    process.env.ENABLE_DEMO_DATA = '1';
    expect(isDemoDataEnabled()).toBe(false);

    process.env.ENABLE_DEMO_DATA = 'false';
    expect(isDemoDataEnabled()).toBe(false);
    expect(getDemoDataConfig().isValid).toBe(true);

    process.env.ENABLE_DEMO_DATA = 'TRUE';
    expect(isDemoDataEnabled()).toBe(true);
    expect(getDemoDataConfig().source).toBe('env');
  });

  it('2. Prevents seeding when ENABLE_DEMO_DATA=false or targeting production without explicit safeguard', async () => {
    delete process.env.ENABLE_DEMO_DATA;
    expect(() => assertSeedAllowed()).toThrow(/ENABLE_DEMO_DATA=true/i);
    await expect(seedInitialData(executor)).rejects.toThrow(/ENABLE_DEMO_DATA=true/i);

    const prevVitest = process.env.VITEST;
    const prevNodeEnv = process.env.NODE_ENV;
    delete process.env.VITEST;
    process.env.NODE_ENV = 'production';
    try {
      process.env.ENABLE_DEMO_DATA = 'true';
      process.env.VERCEL_ENV = 'production';
      expect(() => assertSeedAllowed()).toThrow(/Refusing to seed demo data against a production runtime/i);

      process.env.ALLOW_PRODUCTION_SEED = 'true';
      expect(() => assertSeedAllowed()).toThrow(/--force-production/i);
      expect(() => assertSeedAllowed({ forceProduction: true })).not.toThrow();
    } finally {
      if (prevVitest !== undefined) process.env.VITEST = prevVitest;
      if (prevNodeEnv !== undefined) process.env.NODE_ENV = prevNodeEnv;
    }
  });

  it('3. Boots clean database without demo records, supports Operations Console claim + cookie refresh persistence, and enforces role guards', async () => {
    // Variable absent -> defaults to disabled
    const statusBefore = await api<{
      hasClaimedAdmin: boolean;
      passcodeConfigured: boolean;
      demoDataEnabled: boolean;
    }>('/api/auth/admin/status');
    expect(statusBefore.status).toBe(200);
    expect(statusBefore.data.hasClaimedAdmin).toBe(false);
    expect(statusBefore.data.demoDataEnabled).toBe(false);

    const emptyCatalog = await api<{ businesses: unknown[] }>('/api/businesses');
    expect(emptyCatalog.status).toBe(200);
    expect(emptyCatalog.data.businesses).toHaveLength(0);

    // Claim operations console cleanly (verifying cookie + structured request id)
    const claimRes = await api<{ token: string; user: { id: string; role: string; email: string } }>(
      '/api/auth/admin/claim',
      {
        method: 'POST',
        headers: { Origin: baseUrl, 'X-Requested-With': 'fetch' },
        body: {
          email: 'lead.ops@nitosi.ng',
          fullName: 'Osogbo Ops Lead',
          password: 'ProdOpsPassword2026!',
        },
      },
    );
    expect(claimRes.status).toBe(200);
    expect(claimRes.data.user.role).toBe('ADMIN');
    expect(claimRes.headers.get('x-request-id')).toBeTruthy();

    const setCookieHeader = claimRes.headers.get('set-cookie') || '';
    expect(setCookieHeader).toContain('nitosi_session=');
    expect(setCookieHeader).toContain('HttpOnly');
    adminCookie = setCookieHeader.split(';')[0];

    // Duplicate/unauthorized claim with different credentials must fail cleanly (401 + structured error object)
    const unauthorizedClaim = await api<{
      error: { code: string; message: string; requestId: string };
    }>('/api/auth/admin/claim', {
      method: 'POST',
      body: {
        email: 'intruder@nitosi.ng',
        fullName: 'Intruder',
        password: 'IntruderPassword123!',
      },
    });
    expect(unauthorizedClaim.status).toBe(401);
    expect(typeof unauthorizedClaim.data.error).toBe('object');
    expect(unauthorizedClaim.data.error.code).toBe('UNAUTHORIZED');
    expect(unauthorizedClaim.data.error.requestId).toBeTruthy();

    // Refresh / session persistence check using cookie only
    const sessionCheck = await api<{ authenticated: boolean; user: { email: string; role: string } }>(
      '/api/auth/session',
      { cookie: adminCookie },
    );
    expect(sessionCheck.status).toBe(200);
    expect(sessionCheck.data.authenticated).toBe(true);
    expect(sessionCheck.data.user.role).toBe('ADMIN');

    // Dispatch overview on fresh empty DB shows zero riders/orders and demoDataEnabled: false
    const emptyOverview = await api<{
      demoDataEnabled: boolean;
      riders: unknown[];
      orders: unknown[];
      cycles: unknown[];
      emergencies: unknown[];
    }>('/api/admin/dispatch/overview', { cookie: adminCookie });
    expect(emptyOverview.status).toBe(200);
    expect(emptyOverview.data.demoDataEnabled).toBe(false);
    expect(emptyOverview.data.riders).toHaveLength(0);
    expect(emptyOverview.data.orders).toHaveLength(0);

    // Simulation endpoints must be strictly blocked when ENABLE_DEMO_DATA=false
    const blockedSimOrder = await api<{ error: { code: string } }>('/api/admin/dispatch/orders/simulate', {
      method: 'POST',
      cookie: adminCookie,
      headers: { Origin: baseUrl, 'X-Requested-With': 'fetch' },
      body: { category: 'RESTAURANT', deliveryArea: 'Oke-Fia' },
    });
    expect(blockedSimOrder.status).toBe(403);
    expect(blockedSimOrder.data.error.code).toBe('FORBIDDEN');

    const blockedSosDrill = await api<{ error: { code: string } }>('/api/admin/emergencies/simulate-sos', {
      method: 'POST',
      cookie: adminCookie,
      headers: { Origin: baseUrl, 'X-Requested-With': 'fetch' },
      body: { incidentType: 'VEHICLE_BREAKDOWN' },
    });
    expect(blockedSosDrill.status).toBe(403);
  });

  it('4. Strictly isolates real production records from demo records across ENABLE_DEMO_DATA=false and ENABLE_DEMO_DATA=true', async () => {
    // Explicitly seed demo fixtures inside dev/test DB
    process.env.ENABLE_DEMO_DATA = 'true';
    await seedInitialData(executor);

    const restoreOtp = installTestOtpCapture();
    try {
      // Create a genuine live customer, merchant business, and approved rider (is_demo = FALSE)
      const custReg = await api<{ requiresEmailVerification: boolean }>('/api/auth/register', {
        method: 'POST',
        body: {
          email: 'live.customer@osogbo.ng',
          fullName: 'Live Customer',
          phone: '+234 803 777 1111',
          password: 'LiveCustomer2026!',
          defaultArea: 'Oke-Fia',
          savedAddress: '12 Gbongan Road, Oke-Fia',
        },
      });
      expect(custReg.status).toBe(201);
      realCustomerToken = (await verifyTestEmailOtp(baseUrl, 'live.customer@osogbo.ng')).token;

      const riderReg = await api<{ requiresEmailVerification: boolean }>('/api/rider/register', {
        method: 'POST',
        body: {
          fullName: 'Live Courier',
          email: 'live.courier@osogbo.ng',
          phone: '+234 803 777 2222',
          password: 'LiveCourier2026!',
          residentialAddress: '45 Ring Road, Osogbo',
          operatingArea: 'Ring Road / Lameco',
          vehicleType: 'MOTORCYCLE',
          plateNumber: 'OSG-901-LIVE',
          vehicleModel: 'Bajaj Boxer 100',
          emergencyContactName: 'Tunde Live',
          emergencyContactPhone: '+234 803 777 3333',
        },
      });
      expect(riderReg.status).toBe(201);
      realRiderToken = (await verifyTestEmailOtp(baseUrl, 'live.courier@osogbo.ng')).token;
    } finally {
      restoreOtp();
    }

    // Customer cannot claim admin or call admin overview even in demo mode
    const custAdminOverview = await api('/api/admin/dispatch/overview', { token: realCustomerToken });
    expect(custAdminOverview.status).toBe(403);

    // Insert a verified non-demo business and live order
    const orgId = crypto.randomUUID();
    realBusinessId = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    await executor.execute('INSERT INTO organisations (id, name, slug, created_at) VALUES ($1, $2, $3, $4)', [
      orgId,
      'Live Osogbo Kitchen Org',
      'live-osogbo-kitchen-org',
      nowIso,
    ]);
    await executor.execute(
      `INSERT INTO businesses (
        id, organisation_id, slug, name, type, category_label, tagline, description,
        verification_status, area, address, landmark, latitude, longitude, phone, email, hero_image_url,
        is_demo, created_at, updated_at
      ) VALUES ($1, $2, 'live-kitchen', 'Live Kitchen Osogbo', 'RESTAURANT', 'Live Kitchen', 'Real', 'Real',
        'VERIFIED', 'Oke-Fia', '10 Station Road', 'Oke-Fia', 7.772, 4.552, '+234 803 777 4444', 'live@kitchen.ng',
        '/images/rest_oriolokun_dining.jpg', FALSE, $3, $4)`,
      [realBusinessId, orgId, nowIso, nowIso],
    );

    const demoOrderId = crypto.randomUUID();
    const demoBizRow = await executor.queryOne<{ id: string }>(
      'SELECT id FROM businesses WHERE is_demo = TRUE LIMIT 1',
    );
    const liveCustRow = await executor.queryOne<{ id: string }>(
      "SELECT id FROM users WHERE email = 'live.customer@osogbo.ng' LIMIT 1",
    );
    await executor.execute(
      `INSERT INTO orders (
        id, order_number, order_category, customer_id, business_id, fulfilment_method,
        delivery_area, delivery_address, subtotal_kobo, delivery_fee_kobo, service_fee_kobo,
        total_kobo, status, payment_status, payment_provider, payment_reference, is_demo, created_at, updated_at
      ) VALUES ($1, 'ORD-DEMO-ANALYTICS', 'RESTAURANT', $2, $3, 'DELIVERY', 'Oke-Fia', 'Demo', 800000, 30000, 20000, 850000, 'DELIVERED', 'PAID', 'PAYSTACK', 'PAY-REF-DEMO-1', TRUE, $4, $5)`,
      [demoOrderId, liveCustRow!.id, demoBizRow!.id, nowIso, nowIso],
    );

    // Scenario A: ENABLE_DEMO_DATA=false -> Only genuine non-demo records are visible
    process.env.ENABLE_DEMO_DATA = 'false';

    const liveCatalog = await api<{
      businesses: Array<{ name: string }>;
    }>('/api/businesses');
    expect(liveCatalog.status).toBe(200);
    expect(liveCatalog.data.businesses.map((b) => b.name)).toEqual(['Live Kitchen Osogbo']);

    const liveOverview = await api<{
      demoDataEnabled: boolean;
      riders: Array<{ email: string; isDemo?: boolean }>;
      businesses: Array<{ name: string; isDemo?: boolean }>;
      orders: Array<{ orderNumber: string }>;
    }>('/api/admin/dispatch/overview', { cookie: adminCookie });
    expect(liveOverview.status).toBe(200);
    expect(liveOverview.data.demoDataEnabled).toBe(false);
    expect(liveOverview.data.riders.map((r) => r.email)).toEqual(['live.courier@osogbo.ng']);
    expect(liveOverview.data.businesses.map((b) => b.name)).toEqual(['Live Kitchen Osogbo']);
    expect(liveOverview.data.orders.some((o) => o.orderNumber === 'ORD-DEMO-ANALYTICS')).toBe(false);

    // Scenario B: ENABLE_DEMO_DATA=true -> Both real and demo visible, tagged clearly, simulation works, analytics excludes demo
    process.env.ENABLE_DEMO_DATA = 'true';

    const demoOverview = await api<{
      demoDataEnabled: boolean;
      riders: Array<{ email: string; isDemo?: boolean }>;
    }>('/api/admin/dispatch/overview', { cookie: adminCookie });
    expect(demoOverview.status).toBe(200);
    expect(demoOverview.data.demoDataEnabled).toBe(true);
    expect(demoOverview.data.riders.some((r) => r.email === 'live.courier@osogbo.ng' && !r.isDemo)).toBe(true);
    expect(demoOverview.data.riders.some((r) => r.isDemo === true)).toBe(true);

    const simOrder = await api<{ orderId: string; orderNumber: string; isDemo?: boolean }>(
      '/api/admin/dispatch/orders/simulate',
      {
        method: 'POST',
        cookie: adminCookie,
        headers: { Origin: baseUrl, 'X-Requested-With': 'fetch' },
        body: { category: 'RESTAURANT', deliveryArea: 'Oke-Fia' },
      },
    );
    expect(simOrder.status).toBe(201);
    expect(simOrder.data.orderNumber).toMatch(/^ORD-OPS-/);
    expect(simOrder.data.isDemo).toBe(true);
    const simOrderRow = await executor.queryOne<{ is_demo: boolean }>(
      'SELECT is_demo FROM orders WHERE id = $1',
      [simOrder.data.orderId],
    );
    expect(Boolean(simOrderRow?.is_demo)).toBe(true);

    const analytics = await getAnalyticsSummary();
    expect(analytics.ordersPlaced).toBe(0);
    expect(analytics.ordersPaid).toBe(0);

    // Rider auth stays intact
    const riderMe = await api<{ rider: { email: string } }>('/api/rider/me', { token: realRiderToken });
    expect(riderMe.status).toBe(200);
    expect(riderMe.data.rider.email).toBe('live.courier@osogbo.ng');
  });

  it('5. Confirms Vercel serverless bundle & vercel.json configuration exclude PGlite and extensionless api/index.ts', () => {
    const vercelConfig = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'vercel.json'), 'utf8'),
    ) as {
      functions: Record<string, unknown>;
      rewrites: Array<{ source: string; destination: string }>;
    };
    expect(vercelConfig.functions['api/index.mjs']).toBeDefined();
    expect(vercelConfig.rewrites.some((r) => r.destination === '/api/index.mjs')).toBe(true);
    expect(fs.existsSync(path.join(process.cwd(), 'api', 'index.ts'))).toBe(false);
  });

  it('6. Invokes Vercel serverless handler end-to-end and awaits full HTTP response completion', async () => {
    const httpMod = await import('node:http');
    const { setTestDb: resetTestDb } = await import('../src/server/db/client');
    resetTestDb(executor);
    resetVercelAppCacheForTest();

    const lambdaServer = httpMod.createServer((req, res) => {
      vercelHandler(req as never, res as never).catch((err) => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end(String(err));
        }
      });
    });

    await new Promise<void>((resolve) => lambdaServer.listen(0, '127.0.0.1', resolve));
    const addr = lambdaServer.address();
    const lambdaUrl = typeof addr === 'object' && addr ? `http://127.0.0.1:${addr.port}` : '';

    try {
      const statusRes = await fetch(`${lambdaUrl}/api/auth/admin/status`);
      expect(statusRes.status).toBe(200);
      expect(statusRes.headers.get('x-request-id')).toBeTruthy();
      const statusJson = (await statusRes.json()) as {
        hasClaimedAdmin: boolean;
        demoDataEnabled: boolean;
      };
      expect(statusJson.hasClaimedAdmin).toBe(true);
      expect(statusJson.demoDataEnabled).toBe(false);

      const sessionRes = await fetch(`${lambdaUrl}/api/auth/session`);
      expect(sessionRes.status).toBe(200);
      const sessionJson = (await sessionRes.json()) as { authenticated: boolean; user: unknown };
      expect(sessionJson.authenticated).toBe(false);
      expect(sessionJson.user).toBeNull();

      const badClaimRes = await fetch(`${lambdaUrl}/api/auth/admin/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: lambdaUrl, 'X-Requested-With': 'fetch' },
        body: JSON.stringify({
          email: 'wrong@nitosi.ng',
          password: 'WrongPassword123!',
        }),
      });
      expect(badClaimRes.status).toBe(401);
      const errJson = (await badClaimRes.json()) as {
        error: { code: string; message: string; requestId: string };
      };
      expect(errJson.error.code).toBe('UNAUTHORIZED');
      expect(typeof errJson.error.message).toBe('string');
      expect(errJson.error.requestId).toBeTruthy();
    } finally {
      await new Promise<void>((resolve) => lambdaServer.close(() => resolve()));
    }
  });

  it('7. Classifies AggregateError/ENETUNREACH and Supavisor pool errors cleanly without masking connectivity failures', async () => {
    const { extractSafeErrorCode, isDatabaseConnectivityError } = await import('../src/server/middleware/errorHandler');

    const innerIpv6 = Object.assign(new Error('connect ENETUNREACH 2a05:d014::1:5432'), { code: 'ENETUNREACH' });
    const aggErr = new AggregateError([innerIpv6], '');
    expect(isDatabaseConnectivityError(aggErr)).toBe(true);
    expect(extractSafeErrorCode(aggErr)).toBe('ENETUNREACH');

    const supavisorErr = Object.assign(new Error('MaxClientsInSessionMode: max clients reached'), { code: 'XX000' });
    expect(isDatabaseConnectivityError(supavisorErr)).toBe(true);
    expect(extractSafeErrorCode(supavisorErr)).toBe('XX000');
  });

  it('8. Upgrades legacy pre-existing tables missing newer columns without 42703 undefined_column errors and reports safe migration diagnostics', async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const { pg_trgm } = await import('@electric-sql/pglite/contrib/pg_trgm');
    const { MigrationExecutionError } = await import('../src/server/db/migrations');
    const { extractSafeErrorCode, extractSafeSchemaErrorHint } = await import('../src/server/middleware/errorHandler');

    const legacyPg = await PGlite.create({
      extensions: { pg_trgm },
    });

    try {
      // Simulate an older Supabase database missing newer columns (phone_normalized, is_demo, idempotency_key, request_id, etc.)
      await legacyPg.exec(`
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
        CREATE TABLE organisation_memberships (
          id TEXT PRIMARY KEY,
          organisation_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          role TEXT NOT NULL,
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
          verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED',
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
          payment_status TEXT NOT NULL DEFAULT 'PENDING',
          payment_provider TEXT NOT NULL,
          payment_reference TEXT NOT NULL UNIQUE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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
        CREATE TABLE payments (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL UNIQUE,
          provider TEXT NOT NULL,
          reference TEXT NOT NULL UNIQUE,
          amount_kobo INTEGER NOT NULL,
          status TEXT NOT NULL
        );
        CREATE TABLE payment_webhook_events (
          id TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          event_id TEXT NOT NULL UNIQUE,
          payload_json JSONB NOT NULL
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
      `);

      const legacyExecutor: DbExecutor = {
        async query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) {
          const res = await legacyPg.query<T>(sql, params);
          return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
        },
        async queryOne<T extends Record<string, unknown> = Record<string, unknown>>(
          sql: string,
          params: unknown[] = [],
        ) {
          const res = await legacyPg.query<T>(sql, params);
          return res.rows[0];
        },
        async execute(sql: string, params: unknown[] = []) {
          const res = await legacyPg.query(sql, params);
          return { rowCount: res.affectedRows ?? 0 };
        },
        async exec(sql: string) {
          await legacyPg.exec(sql);
        },
        async withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
          return fn(legacyExecutor);
        },
      };

      const result = await runMigrations(legacyExecutor);
      expect(result.applied).toContain('001_initial_nitosi_postgres');
      expect(result.applied).toContain('005_schema_column_reconciliation');

      // Re-checking when 001-003 were pre-marked should also reconcile cleanly via 004 + 005
      const userCols = await legacyExecutor.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'users'",
      );
      const colNames = new Set(userCols.rows.map((r) => r.column_name));
      expect(colNames.has('phone_normalized')).toBe(true);
      expect(colNames.has('is_ussd_guest')).toBe(true);
      expect(colNames.has('is_suspended')).toBe(true);
      expect(colNames.has('is_demo')).toBe(true);

      const bizCols = await legacyExecutor.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'businesses'",
      );
      expect(bizCols.rows.some((r) => r.column_name === 'is_demo')).toBe(true);

      const migErr = new MigrationExecutionError(
        '004_demo_record_isolation',
        Object.assign(new Error('column "is_demo" of relation "businesses" does not exist'), { code: '42703' }),
      );
      expect(migErr.migrationId).toBe('004_demo_record_isolation');
      expect(extractSafeErrorCode(migErr)).toBe('42703');
      expect(extractSafeSchemaErrorHint(migErr)).toBe('column "is_demo" of relation "businesses" does not exist');
    } finally {
      await legacyPg.close();
    }
  });

  it('9. Clears stale session cookies on /api/auth/admin/status and /api/auth/session cleanly with HTTP 200 and no errorCategory', async () => {
    const staleCookie = 'nitosi_session=stale.invalid.cookie.value';
    const loggedLines: string[] = [];
    const origLog = console.log;
    const prevLogInTest = process.env.NITOSI_LOG_IN_TEST;
    process.env.NITOSI_LOG_IN_TEST = 'true';
    console.log = (...args: unknown[]) => {
      loggedLines.push(args.map((a) => String(a)).join(' '));
    };

    try {
      const statusRes = await api<{ hasClaimedAdmin: boolean }>('/api/auth/admin/status', {
        cookie: staleCookie,
      });
      expect(statusRes.status).toBe(200);
      expect(statusRes.headers.get('set-cookie')).toContain('nitosi_session=;');
      expect(statusRes.headers.get('set-cookie')).toContain('Max-Age=0');

      const sessionRes = await api<{ authenticated: boolean; user: unknown }>('/api/auth/session', {
        cookie: staleCookie,
      });
      expect(sessionRes.status).toBe(200);
      expect(sessionRes.data).toEqual({ authenticated: false, user: null });
      expect(sessionRes.headers.get('set-cookie')).toContain('Max-Age=0');

      const clearedLogs = loggedLines.filter((line) => line.includes('stale_session_cookie_cleared'));
      expect(clearedLogs.length).toBeGreaterThanOrEqual(2);
      for (const entry of clearedLogs) {
        expect(entry).not.toContain('errorCategory');
      }
    } finally {
      console.log = origLog;
      if (prevLogInTest !== undefined) process.env.NITOSI_LOG_IN_TEST = prevLogInTest;
      else delete process.env.NITOSI_LOG_IN_TEST;
    }
  });

  it('10. Redirects mobile Google OAuth callbacks to allowlisted nitosi-rider://auth deep links instead of the web console and blocks open redirects', async () => {
    const {
      normalizeSafeMobileAppRedirect,
      createGoogleAuthUrl,
      handleGoogleCallback,
    } = await import('../src/server/services/googleAuthService');

    // Allowlisted mobile deep links
    expect(normalizeSafeMobileAppRedirect('nitosi-rider://auth')).toBe('nitosi-rider://auth');
    expect(normalizeSafeMobileAppRedirect('exp://127.0.0.1:8081/--/auth')).toBe('exp://127.0.0.1:8081/--/auth');
    // Untrusted web/script origins rejected
    expect(normalizeSafeMobileAppRedirect('https://evil.example/steal')).toBeNull();
    expect(normalizeSafeMobileAppRedirect('http://localhost:3000/admin')).toBeNull();
    expect(normalizeSafeMobileAppRedirect('javascript:alert(1)')).toBeNull();

    const prevClientId = process.env.GOOGLE_CLIENT_ID;
    const prevClientSecret = process.env.GOOGLE_CLIENT_SECRET;
    process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
    process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret-value';

    try {
      // 1. Live HTTP route: GET /api/auth/google/url with mobile deep-link -> GET /api/auth/google/callback redirects to nitosi-rider://auth (not /?...)
      const urlRes = await api<{ url: string; state: string }>(
        `/api/auth/google/url?flowMode=redirect&returnRoute=${encodeURIComponent('nitosi-rider://auth')}`,
      );
      expect(urlRes.status).toBe(200);
      expect(urlRes.data.state).toBeTruthy();

      const cbCancelledRes = await fetch(
        `${baseUrl}/api/auth/google/callback?state=${encodeURIComponent(urlRes.data.state)}&error=access_denied`,
        { redirect: 'manual' },
      );
      expect(cbCancelledRes.status).toBe(302);
      expect(cbCancelledRes.headers.get('location')).toBe('nitosi-rider://auth?google_auth_cancelled=1');

      // 2. Successful mobile Google callback preserves nitosi-rider://auth handoff target while keeping oauth_handoffs.return_route = 'home'
      const authStart = await createGoogleAuthUrl({
        redirectUri: `${baseUrl}/api/auth/google/callback`,
        appRedirect: 'nitosi-rider://auth',
        returnRoute: 'nitosi-rider://auth',
        flowMode: 'redirect',
      });
      const successOutcome = await handleGoogleCallback(
        { code: 'fake-google-code', state: authStart.state },
        {
          fetchFn: (async () =>
            new Response(
              JSON.stringify({
                id_token: 'fake.id.token',
                access_token: 'fake-access-token',
                token_type: 'Bearer',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            )) as typeof fetch,
          verifyIdTokenFn: async () => ({
            sub: 'google-rider-sub-101',
            email: 'rider.google@osogbo.ng',
            emailVerified: true,
            name: 'Google Rider',
          }),
        },
      );
      expect(successOutcome.status).toBe('SUCCESS');
      expect(successOutcome.appRedirectUrl).toBe('nitosi-rider://auth');
      expect(successOutcome.returnRoute).toBe('home');

      // 3. Untrusted external returnRoute in redirect mode is stripped and stays on web HTML flow
      const maliciousRes = await api<{ url: string; state: string }>(
        `/api/auth/google/url?flowMode=redirect&returnRoute=${encodeURIComponent('https://evil.example/phish')}`,
      );
      expect(maliciousRes.status).toBe(200);
      const maliciousCb = await fetch(
        `${baseUrl}/api/auth/google/callback?state=${encodeURIComponent(maliciousRes.data.state)}&error=access_denied`,
        { redirect: 'manual' },
      );
      expect(maliciousCb.status).toBe(200);
      const html = await maliciousCb.text();
      expect(html).not.toContain('evil.example');
      expect(html).toContain('google_auth_cancelled=1');
    } finally {
      if (prevClientId !== undefined) process.env.GOOGLE_CLIENT_ID = prevClientId;
      else delete process.env.GOOGLE_CLIENT_ID;
      if (prevClientSecret !== undefined) process.env.GOOGLE_CLIENT_SECRET = prevClientSecret;
      else delete process.env.GOOGLE_CLIENT_SECRET;
    }
  });
});
