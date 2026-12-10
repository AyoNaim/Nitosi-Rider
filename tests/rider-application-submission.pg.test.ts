import crypto from 'node:crypto';
import type http from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { createApiApp } from '../src/server/app';
import { closeDb, getDb, setTestDb, type DbExecutor } from '../src/server/db/client';
import { createLocalDevPgExecutor } from '../src/server/db/localDevPg';
import { runMigrations } from '../src/server/db/migrations';
import { seedInitialData } from '../src/server/db/seed';
import { resetRiderConstraintsCacheForTest } from '../src/server/db/reconcileRiderConstraints';
import { hashPassword } from '../src/server/middleware/auth';
import { errorHandler } from '../src/server/middleware/errorHandler';
import { config as vercelConfig } from '../src/server/vercelHandler';

const VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function makeValidJpegBuffer(targetBytes = 64): Buffer {
  const buf = Buffer.alloc(Math.max(16, targetBytes), 0x11);
  // JPEG SOI + APP0 header + EOI markers
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  buf[buf.length - 2] = 0xff;
  buf[buf.length - 1] = 0xd9;
  return buf;
}

function makeValidWebpBuffer(targetBytes = 64): Buffer {
  const buf = Buffer.alloc(Math.max(16, targetBytes), 0x22);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WEBP', 8, 'ascii');
  return buf;
}

let server: http.Server;
let baseUrl = '';
let baseExecutor: DbExecutor;

async function api<T = unknown>(
  path: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; data: T; headers: Headers }> {
  const headers: Record<string, string> = {
    ...(options.headers || {}),
  };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    if (Buffer.isBuffer(options.body)) {
      body = new Uint8Array(options.body);
    } else if (typeof options.body === 'string') {
      body = options.body;
    } else {
      headers['Content-Type'] = headers['Content-Type'] || 'application/json';
      body = JSON.stringify(options.body);
    }
  }

  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers,
    body,
  });

  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? ((await res.json()) as T) : ((await res.text()) as unknown as T);
  return { status: res.status, data, headers: res.headers };
}

describe('Rider Application Submission, Upload Formats, Atomicity & Error Classification (Tests A–H)', () => {
  let adminToken = '';
  let customerToken = '';

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.ENABLE_DEMO_DATA = 'true';
    process.env.NITOSI_SESSION_SECRET = 'test-session-secret-for-nitosi-rider-suite-2026';

    baseExecutor = await createLocalDevPgExecutor();
    setTestDb(baseExecutor);
    await runMigrations();
    await seedInitialData(baseExecutor);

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

    const adminClaim = await api<{ token: string }>('/api/auth/admin/claim', {
      method: 'POST',
      body: {
        email: 'ops.submit-test@nitosi.ng',
        fullName: 'Ops Verification Lead',
        password: 'OpsSecurePassword2026!',
      },
    });
    expect(adminClaim.status).toBe(200);
    adminToken = adminClaim.data.token;

    const custLogin = await api<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: { email: 'ada.customer@nitosi.ng', password: 'CustomerDemo2026!' },
    });
    expect(custLogin.status).toBe(200);
    customerToken = custLogin.data.token;
  }, 30_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      if (server) server.close(() => resolve());
      else resolve();
    });
    await closeDb();
  });

  it('Test A: completes full registration -> camera JPEG binary upload -> PENDING_REVIEW persistence (never auto-approved)', async () => {
    const email = 'rider.testa.camera@nitosi.ng';
    const reg = await api<{
      token: string;
      user: { id: string; role: string };
      rider: { id: string; verificationStatus: string };
    }>('/api/rider/register', {
      method: 'POST',
      body: {
        fullName: 'Adekunle Camera Rider',
        email,
        phone: '+234 803 777 8899',
        password: 'RiderCameraPass2026!',
        vehicleType: 'MOTORCYCLE',
      },
    });

    expect(reg.status).toBe(201);
    expect(reg.data.user.role).toBe('RIDER');
    expect(reg.data.rider.verificationStatus).toBe('NOT_SUBMITTED');

    // Camera upload with unencoded '%' in filename must not crash decodeURIComponent
    const camUpload = await api<{ document: { id: string; mimeType: string; sizeBytes: number } }>(
      '/api/rider/verification/vehicle-photo',
      {
        method: 'POST',
        token: reg.data.token,
        headers: {
          'Content-Type': 'image/jpeg',
          'X-Filename': 'camera%photo%2.jpg',
        },
        body: makeValidJpegBuffer(2048),
      },
    );
    expect(camUpload.status).toBe(201);
    expect(camUpload.data.document.mimeType).toBe('image/jpeg');
    expect(camUpload.data.document.sizeBytes).toBe(2048);

    const submit = await api<{ rider: { verificationStatus: string } }>('/api/rider/verification/submit', {
      method: 'POST',
      token: reg.data.token,
      body: {},
    });
    expect(submit.status).toBe(200);
    expect(submit.data.rider.verificationStatus).toBe('PENDING_REVIEW');

    const dbRow = await getDb().queryOne<{ verification_status: string }>(
      'SELECT verification_status FROM rider_profiles WHERE id = $1',
      [reg.data.rider.id],
    );
    expect(dbRow?.verification_status).toBe('PENDING_REVIEW');
  });

  it('Test B: supports gallery PNG, WebP, and extensionless application/octet-stream uploads with private blob authorization', async () => {
    const reg = await api<{ token: string; rider: { id: string } }>('/api/rider/register', {
      method: 'POST',
      body: {
        fullName: 'Bisi Gallery Rider',
        email: 'rider.testb.gallery@nitosi.ng',
        phone: '08051234567',
        password: 'RiderGalleryPass2026!',
        vehicleType: 'MOTORCYCLE',
      },
    });
    expect(reg.status).toBe(201);

    // 1. Gallery PNG with application/octet-stream (Android content:// URI without mimeType/extension)
    const pngOctet = await api<{ document: { id: string; mimeType: string } }>(
      '/api/rider/verification/vehicle-photo',
      {
        method: 'POST',
        token: reg.data.token,
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Filename': encodeURIComponent('motorcycle-verification.jpg'),
        },
        body: Buffer.from(VALID_PNG_BASE64, 'base64'),
      },
    );
    expect(pngOctet.status).toBe(201);
    expect(pngOctet.data.document.mimeType).toBe('image/png');

    // 2. Gallery WebP
    const webpUpload = await api<{ document: { id: string; mimeType: string } }>(
      '/api/rider/verification/vehicle-photo',
      {
        method: 'POST',
        token: reg.data.token,
        headers: {
          'Content-Type': 'image/webp',
          'X-Filename': 'gallery-bike.webp',
        },
        body: makeValidWebpBuffer(512),
      },
    );
    expect(webpUpload.status).toBe(201);
    expect(webpUpload.data.document.mimeType).toBe('image/webp');

    // Private authorization intact
    const ownFetch = await api(`/api/rider/verification-photos/${webpUpload.data.document.id}`, {
      token: reg.data.token,
    });
    expect(ownFetch.status).toBe(200);
    expect(ownFetch.headers.get('content-type')).toContain('image/webp');

    const adminFetch = await api(
      `/api/admin/riders/${reg.data.rider.id}/documents/${webpUpload.data.document.id}`,
      { token: adminToken },
    );
    expect(adminFetch.status).toBe(200);

    const custBlocked = await api(`/api/rider/verification-photos/${webpUpload.data.document.id}`, {
      token: customerToken,
    });
    expect(custBlocked.status).toBe(403);
  });

  it('Test C & D: rejects missing photo, empty body, unsupported multipart, fake image bytes, and MIME mismatch with 400 (not 500)', async () => {
    const reg = await api<{ token: string }>('/api/rider/register', {
      method: 'POST',
      body: {
        fullName: 'Chidi Validation Rider',
        email: 'rider.testcd.validation@nitosi.ng',
        phone: '08091234567',
        password: 'RiderValidationPass2026!',
      },
    });
    expect(reg.status).toBe(201);

    // Missing photo submit
    const missingSubmit = await api<{ error: { code: string; requestId: string } }>(
      '/api/rider/verification/submit',
      { method: 'POST', token: reg.data.token, body: {} },
    );
    expect(missingSubmit.status).toBe(400);
    expect(missingSubmit.data.error.code).toBe('VEHICLE_PHOTO_REQUIRED');
    expect(missingSubmit.data.error.requestId).toBeTruthy();

    // Missing body upload
    const missingBody = await api<{ error: { code: string } }>('/api/rider/verification/vehicle-photo', {
      method: 'POST',
      token: reg.data.token,
      body: {},
    });
    expect(missingBody.status).toBe(400);
    expect(missingBody.data.error.code).toBe('MISSING_IMAGE_UPLOAD');

    // Empty binary buffer
    const emptyBin = await api<{ error: { code: string } }>('/api/rider/verification/vehicle-photo', {
      method: 'POST',
      token: reg.data.token,
      headers: { 'Content-Type': 'image/jpeg' },
      body: Buffer.alloc(0),
    });
    expect(emptyBin.status).toBe(400);
    expect(emptyBin.data.error.code).toBe('EMPTY_FILE');

    // Unsupported multipart/form-data
    const multipartAttempt = await api<{ error: { code: string } }>(
      '/api/rider/verification/vehicle-photo',
      {
        method: 'POST',
        token: reg.data.token,
        headers: { 'Content-Type': 'multipart/form-data; boundary=---test' },
        body: '-----test--',
      },
    );
    expect(multipartAttempt.status).toBe(400);
    expect(multipartAttempt.data.error.code).toBe('UNSUPPORTED_UPLOAD_FORMAT');

    // Invalid magic bytes
    const badBytes = await api<{ error: { code: string } }>('/api/rider/verification/vehicle-photo', {
      method: 'POST',
      token: reg.data.token,
      headers: { 'Content-Type': 'image/jpeg' },
      body: Buffer.from('plain text masquerading as photo bytes'),
    });
    expect(badBytes.status).toBe(400);
    expect(badBytes.data.error.code).toBe('UNSUPPORTED_IMAGE_FORMAT');

    // MIME mismatch (PNG bytes declared as image/jpeg)
    const mimeMismatch = await api<{ error: { code: string } }>('/api/rider/verification/vehicle-photo', {
      method: 'POST',
      token: reg.data.token,
      headers: { 'Content-Type': 'image/jpeg' },
      body: Buffer.from(VALID_PNG_BASE64, 'base64'),
    });
    expect(mimeMismatch.status).toBe(400);
    expect(mimeMismatch.data.error.code).toBe('MIME_MISMATCH');
  });

  it('Test E: accepts large 1.6 MB raw & base64 JSON uploads (beyond old 1 MB global JSON cap) and returns 413 FILE_TOO_LARGE when over limit (never 500)', async () => {
    // Verify Vercel handler explicitly disables Vercel auto bodyParser so raw streams arrive intact
    expect(vercelConfig.api.bodyParser).toBe(false);

    const reg = await api<{ token: string }>('/api/rider/register', {
      method: 'POST',
      body: {
        fullName: 'Dapo Large Photo Rider',
        email: 'rider.teste.large@nitosi.ng',
        phone: '08123456789',
        password: 'RiderLargePass2026!',
      },
    });
    expect(reg.status).toBe(201);

    // 1.6 MB JPEG raw binary upload succeeds
    const largeJpeg = makeValidJpegBuffer(1_600_000);
    const largeRawRes = await api<{ document: { sizeBytes: number } }>(
      '/api/rider/verification/vehicle-photo',
      {
        method: 'POST',
        token: reg.data.token,
        headers: { 'Content-Type': 'image/jpeg', 'X-Filename': 'large-bike.jpg' },
        body: largeJpeg,
      },
    );
    expect(largeRawRes.status).toBe(201);
    expect(largeRawRes.data.document.sizeBytes).toBe(1_600_000);

    // 1.6 MB JPEG base64 JSON upload (~2.13 MB JSON > old 1 MB global express.json limit!) succeeds cleanly
    const largeJsonRes = await api<{ document: { sizeBytes: number } }>(
      '/api/rider/verification/vehicle-photo',
      {
        method: 'POST',
        token: reg.data.token,
        body: {
          imageBase64: largeJpeg.toString('base64'),
          mimeType: 'image/jpeg',
          filename: 'large-json-bike.jpg',
        },
      },
    );
    expect(largeJsonRes.status).toBe(201);
    expect(largeJsonRes.data.document.sizeBytes).toBe(1_600_000);

    // Oversized 5.2 MB raw binary upload returns 413 FILE_TOO_LARGE (previously returned HTTP 500!)
    const oversizedBuf = makeValidJpegBuffer(5 * 1024 * 1024 + 200_000);
    const oversizedRawRes = await api<{ error: { code: string; message: string; requestId: string } }>(
      '/api/rider/verification/vehicle-photo',
      {
        method: 'POST',
        token: reg.data.token,
        headers: { 'Content-Type': 'image/jpeg' },
        body: oversizedBuf,
      },
    );
    expect(oversizedRawRes.status).toBe(413);
    expect(oversizedRawRes.data.error.code).toBe('FILE_TOO_LARGE');
    expect(oversizedRawRes.data.error.requestId).toBeTruthy();

    // Oversized >7 MB base64 JSON returns 413 FILE_TOO_LARGE (previously returned HTTP 500!)
    const oversizedJsonRes = await api<{ error: { code: string } }>(
      '/api/rider/verification/vehicle-photo',
      {
        method: 'POST',
        token: reg.data.token,
        body: {
          imageBase64: 'A'.repeat(7_500_000),
          mimeType: 'image/jpeg',
          filename: 'huge.jpg',
        },
      },
    );
    expect(oversizedJsonRes.status).toBe(413);
    expect(oversizedJsonRes.data.error.code).toBe('FILE_TOO_LARGE');
  });

  it('Test F: rejects unauthenticated, invalid-token, and customer-role submission attempts and ignores client-supplied IDs', async () => {
    const unauthUpload = await api('/api/rider/verification/vehicle-photo', {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg' },
      body: makeValidJpegBuffer(64),
    });
    expect(unauthUpload.status).toBe(401);

    const badTokenSubmit = await api('/api/rider/verification/submit', {
      method: 'POST',
      token: 'forged.invalid.token',
    });
    expect(badTokenSubmit.status).toBe(401);

    const custSubmit = await api('/api/rider/verification/submit', {
      method: 'POST',
      token: customerToken,
      body: { userId: 'attacker', riderId: 'attacker' },
    });
    expect(custSubmit.status).toBe(403);
  });

  it('Test G: enforces idempotent photo upload + PENDING_REVIEW double-submit and rolls back user on profile DB failure', async () => {
    const reg = await api<{ token: string; user: { id: string }; rider: { id: string } }>(
      '/api/rider/register',
      {
        method: 'POST',
        body: {
          fullName: 'Efe Idempotent Rider',
          email: 'rider.testg.idem@nitosi.ng',
          phone: '08134567890',
          password: 'RiderIdemPass2026!',
        },
      },
    );
    expect(reg.status).toBe(201);

    const idemKey = `upload-idem-${crypto.randomUUID()}`;
    const up1 = await api<{ document: { id: string } }>('/api/rider/verification/vehicle-photo', {
      method: 'POST',
      token: reg.data.token,
      headers: {
        'Content-Type': 'image/jpeg',
        'X-Upload-Idempotency-Key': idemKey,
      },
      body: makeValidJpegBuffer(128),
    });
    const up2 = await api<{ document: { id: string } }>('/api/rider/verification/vehicle-photo', {
      method: 'POST',
      token: reg.data.token,
      headers: {
        'Content-Type': 'image/jpeg',
        'X-Upload-Idempotency-Key': idemKey,
      },
      body: makeValidJpegBuffer(128),
    });
    expect(up1.status).toBe(201);
    expect(up2.status).toBe(201);
    expect(up2.data.document.id).toBe(up1.data.document.id);

    const docsCount = await getDb().queryOne<{ c: number }>(
      'SELECT COUNT(*)::int AS c FROM rider_verification_documents WHERE rider_id = $1',
      [reg.data.rider.id],
    );
    expect(docsCount?.c).toBe(1);

    // Double submit returns 200 idempotently with only one Verification Submitted notification
    const [sub1, sub2] = await Promise.all([
      api<{ rider: { verificationStatus: string } }>('/api/rider/verification/submit', {
        method: 'POST',
        token: reg.data.token,
      }),
      api<{ rider: { verificationStatus: string } }>('/api/rider/verification/submit', {
        method: 'POST',
        token: reg.data.token,
      }),
    ]);
    expect(sub1.status).toBe(200);
    expect(sub2.status).toBe(200);
    expect(sub1.data.rider.verificationStatus).toBe('PENDING_REVIEW');
    expect(sub2.data.rider.verificationStatus).toBe('PENDING_REVIEW');

    const notifCount = await getDb().queryOne<{ c: number }>(
      "SELECT COUNT(*)::int AS c FROM notifications WHERE user_id = $1 AND title = 'Verification Submitted'",
      [reg.data.user.id],
    );
    expect(notifCount?.c).toBe(1);

    // Duplicate registration returns 409 CONFLICT
    const dupReg = await api<{ error: { code: string } }>('/api/rider/register', {
      method: 'POST',
      body: {
        fullName: 'Efe Duplicate',
        email: 'rider.testg.idem@nitosi.ng',
        phone: '08134567890',
        password: 'DifferentPassword2026!',
      },
    });
    expect(dupReg.status).toBe(409);

    // Atomic transaction rollback test: simulate failure during INSERT INTO rider_profiles
    const orphanTestEmail = 'rider.rollback.atomic@nitosi.ng';
    const wrapTxFail = (exec: DbExecutor): DbExecutor => ({
      ...exec,
      async execute(sql, params) {
        if (sql.includes('INSERT INTO rider_profiles')) {
          const err = Object.assign(new Error('null value in column "phone" violates not-null constraint'), {
            code: '23502',
            table: 'rider_profiles',
            column: 'phone',
          });
          throw err;
        }
        return exec.execute(sql, params);
      },
      async withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
        return exec.withTransaction((innerTx) => fn(wrapTxFail(innerTx)));
      },
    });

    setTestDb(wrapTxFail(baseExecutor));
    try {
      const failedReg = await api<{ error: { code: string } }>('/api/rider/register', {
        method: 'POST',
        body: {
          fullName: 'Atomic Rollback Rider',
          email: orphanTestEmail,
          phone: '08199998888',
          password: 'RollbackPassword2026!',
        },
      });
      // Classified PG 23502 -> 400 DATABASE_CONSTRAINT_ERROR (not generic 500)
      expect(failedReg.status).toBe(400);
      expect(failedReg.data.error.code).toBe('DATABASE_CONSTRAINT_ERROR');
    } finally {
      setTestDb(baseExecutor);
    }

    // Zero orphan users or sessions left in DB!
    const orphanUser = await getDb().queryOne<{ id: string }>(
      'SELECT id FROM users WHERE LOWER(email) = LOWER($1)',
      [orphanTestEmail],
    );
    expect(orphanUser).toBeUndefined();
  });

  it('Test H: classifies Express body-parser & PG errors cleanly and never leaks sensitive values in error logs', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const makeMockRes = () => {
        const res = {
          statusCode: 200,
          locals: { failureStage: 'vehicle_photo_upload' } as Record<string, unknown>,
          statusBody: null as unknown,
          status(code: number) {
            this.statusCode = code;
            return this;
          },
          json(body: unknown) {
            this.statusBody = body;
            return this;
          },
        };
        return res;
      };

      const baseReq = {
        method: 'POST',
        baseUrl: '/api/rider',
        path: '/verification/vehicle-photo',
        originalUrl: '/api/rider/verification/vehicle-photo',
        requestId: 'req-classify-test-001',
        headers: { authorization: 'Bearer super-secret-jwt-token', cookie: 'nitosi_session=secret' },
        authUser: { id: 'user-123' },
      } as unknown as Request;

      // 1. Malformed JSON -> 400 INVALID_JSON
      const resJson = makeMockRes();
      const syntaxErr = Object.assign(new SyntaxError('Unexpected token'), {
        type: 'entity.parse.failed',
        status: 400,
        body: '{}',
      });
      errorHandler(syntaxErr, baseReq, resJson as unknown as Response, () => {});
      expect(resJson.statusCode).toBe(400);
      expect((resJson.statusBody as { error: { code: string } }).error.code).toBe('INVALID_JSON');

      // 2. Request aborted -> 400 REQUEST_ABORTED
      const resAbort = makeMockRes();
      errorHandler(
        Object.assign(new Error('request aborted'), { type: 'request.aborted', status: 400 }),
        baseReq,
        resAbort as unknown as Response,
        () => {},
      );
      expect(resAbort.statusCode).toBe(400);
      expect((resAbort.statusBody as { error: { code: string } }).error.code).toBe('REQUEST_ABORTED');

      // 3. PG undefined column 42703 -> 503 SCHEMA_NOT_READY
      const resSchema = makeMockRes();
      errorHandler(
        Object.assign(new Error('column "storage_path" does not exist'), {
          code: '42703',
          table: 'rider_verification_documents',
          column: 'storage_path',
        }),
        baseReq,
        resSchema as unknown as Response,
        () => {},
      );
      expect(resSchema.statusCode).toBe(503);
      expect((resSchema.statusBody as { error: { code: string } }).error.code).toBe('SCHEMA_NOT_READY');

      const combinedLogs = errSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(combinedLogs).toContain('req-classify-test-001');
      expect(combinedLogs).toContain('vehicle_photo_upload');
      expect(combinedLogs).toContain('42703');
      expect(combinedLogs).not.toContain('super-secret-jwt-token');
      expect(combinedLogs).not.toContain('nitosi_session=secret');
    } finally {
      errSpy.mockRestore();
    }
  });

  it('Test I: recovers orphaned RIDER accounts without a rider_profiles row cleanly via login or password-verified signup retry', async () => {
    const db = getDb();
    const nowIso = new Date().toISOString();

    // Case 1: Orphaned RIDER user signs in -> GET /api/rider/me auto-recovers NOT_SUBMITTED rider profile
    const loginRecoverUserId = crypto.randomUUID();
    const loginRecoverEmail = `orphan-login-${Date.now()}@nitosi.ng`;
    const loginRecoverPassword = 'RecoverLogin2026!';
    await db.execute(
      `INSERT INTO users (id, email, password_hash, full_name, phone, role, default_area, saved_address, created_at, updated_at)
       VALUES ($1, $2, $3, 'Orphan Login Rider', '08051112233', 'RIDER', 'Oke-Fia', '', $4, $5)`,
      [loginRecoverUserId, loginRecoverEmail, hashPassword(loginRecoverPassword), nowIso, nowIso],
    );

    const loginRes = await api<{ token: string; user: { id: string; role: string } }>('/api/auth/login', {
      method: 'POST',
      body: { email: loginRecoverEmail, password: loginRecoverPassword },
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.data.token).toBeTruthy();

    const meRes = await api<{ rider: { id: string; verificationStatus: string } }>('/api/rider/me', {
      token: loginRes.data.token,
    });
    expect(meRes.status).toBe(200);
    expect(meRes.data.rider.verificationStatus).toBe('NOT_SUBMITTED');

    const uploadAfterLogin = await api<{ document: { id: string } }>('/api/rider/verification/vehicle-photo', {
      method: 'POST',
      token: loginRes.data.token,
      headers: { 'Content-Type': 'image/jpeg' },
      body: makeValidJpegBuffer(2048),
    });
    expect(uploadAfterLogin.status).toBe(201);

    const submitAfterLogin = await api<{ rider: { verificationStatus: string } }>('/api/rider/verification/submit', {
      method: 'POST',
      token: loginRes.data.token,
    });
    expect(submitAfterLogin.status).toBe(200);
    expect(submitAfterLogin.data.rider.verificationStatus).toBe('PENDING_REVIEW');

    // Case 2: Orphaned RIDER user retries /api/rider/register
    const regRecoverUserId = crypto.randomUUID();
    const regRecoverEmail = `orphan-reg-${Date.now()}@nitosi.ng`;
    const regRecoverPassword = 'RecoverReg2026!';
    await db.execute(
      `INSERT INTO users (id, email, password_hash, full_name, phone, role, default_area, saved_address, created_at, updated_at)
       VALUES ($1, $2, $3, 'Initial Name', '08052223344', 'RIDER', 'Oke-Fia', '', $4, $5)`,
      [regRecoverUserId, regRecoverEmail, hashPassword(regRecoverPassword), nowIso, nowIso],
    );

    // Wrong password MUST still be rejected with 409 CONFLICT
    const wrongPassAttempt = await api<{ error: { code: string } }>('/api/rider/register', {
      method: 'POST',
      body: {
        fullName: 'Hijack Attempt',
        email: regRecoverEmail,
        phone: '08052223344',
        password: 'WrongPassword999!',
      },
    });
    expect(wrongPassAttempt.status).toBe(409);

    // Matching password completes the missing rider_profiles row atomically
    const matchingPassAttempt = await api<{
      token: string;
      user: { id: string };
      rider: { verificationStatus: string; fullName: string };
    }>('/api/rider/register', {
      method: 'POST',
      body: {
        fullName: 'Recovered Signup Rider',
        email: regRecoverEmail,
        phone: '08052223344',
        password: regRecoverPassword,
      },
    });
    expect(matchingPassAttempt.status).toBe(201);
    expect(matchingPassAttempt.data.user.id).toBe(regRecoverUserId);
    expect(matchingPassAttempt.data.rider.verificationStatus).toBe('NOT_SUBMITTED');
    expect(matchingPassAttempt.data.rider.fullName).toBe('Recovered Signup Rider');
  });

  it('Test J: auto-reconciles stale PostgreSQL CHECK constraints (23514) on brand-new rider registration and surfaces field diagnostics', async () => {
    const db = getDb();
    resetRiderConstraintsCacheForTest();

    // Simulate a legacy production CHECK constraint rejecting NOT_SUBMITTED
    await db.exec('ALTER TABLE rider_profiles DROP CONSTRAINT IF EXISTS rider_profiles_verification_status_check');
    await db.exec(
      "ALTER TABLE rider_profiles ADD CONSTRAINT legacy_rider_verif_check CHECK (verification_status IN ('PENDING', 'APPROVED', 'REJECTED')) NOT VALID",
    );

    const freshEmail = `brand-new-rider-${Date.now()}@nitosi.ng`;
    const reg = await api<{
      token: string;
      rider: { id: string; verificationStatus: string };
    }>('/api/rider/register', {
      method: 'POST',
      body: {
        fullName: 'Brand New Rider',
        email: freshEmail,
        phone: '+234   803   111   2222',
        password: 'BrandNewPassword2026!',
      },
    });
    expect(reg.status).toBe(201);
    expect(reg.data.rider.verificationStatus).toBe('NOT_SUBMITTED');

    const upload = await api<{ document: { id: string } }>('/api/rider/verification/vehicle-photo', {
      method: 'POST',
      token: reg.data.token,
      headers: { 'Content-Type': 'image/jpeg' },
      body: makeValidJpegBuffer(2048),
    });
    expect(upload.status).toBe(201);

    const submit = await api<{ rider: { verificationStatus: string } }>('/api/rider/verification/submit', {
      method: 'POST',
      token: reg.data.token,
      body: {},
    });
    expect(submit.status).toBe(200);
    expect(submit.data.rider.verificationStatus).toBe('PENDING_REVIEW');

    // Verify errorHandler includes diagnostic table/column/constraint details for non-recoverable 22001/23514
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const mockRes = {
        statusCode: 200,
        locals: { failureStage: 'rider_registration' } as Record<string, unknown>,
        statusBody: null as unknown,
        status(code: number) {
          this.statusCode = code;
          return this;
        },
        json(body: unknown) {
          this.statusBody = body;
          return this;
        },
      };
      errorHandler(
        Object.assign(new Error('value too long for type character varying(20)'), {
          code: '22001',
          table: 'users',
          column: 'phone',
        }),
        {
          method: 'POST',
          baseUrl: '/api/rider',
          path: '/register',
          originalUrl: '/api/rider/register',
          requestId: 'req-diag-22001',
          headers: {},
        } as unknown as Request,
        mockRes as unknown as Response,
        () => {},
      );
      expect(mockRes.statusCode).toBe(400);
      const body = mockRes.statusBody as {
        error: { code: string; message: string; details?: { stage?: string; dbCode?: string; table?: string; column?: string } };
      };
      expect(body.error.code).toBe('DATABASE_CONSTRAINT_ERROR');
      expect(body.error.message).toContain('PG_22001');
      expect(body.error.message).toContain('users.phone');
      expect(body.error.details?.stage).toBe('rider_registration');
      expect(body.error.details?.dbCode).toBe('22001');
    } finally {
      errSpy.mockRestore();
    }
  });

  it('Test K: handles legacy uploaded_by and unexpected NOT NULL columns (PG 23502) on rider_verification_documents seamlessly', async () => {
    const db = getDb();
    resetRiderConstraintsCacheForTest();

    // Add legacy NOT NULL columns similar to pre-existing live Supabase tables
    await db.exec(
      `ALTER TABLE rider_verification_documents
       ADD COLUMN IF NOT EXISTS uploaded_by TEXT NOT NULL DEFAULT 'legacy-user-seed'`,
    );
    await db.exec('ALTER TABLE rider_verification_documents ALTER COLUMN uploaded_by DROP DEFAULT');

    await db.exec(
      `ALTER TABLE rider_verification_documents
       ADD COLUMN IF NOT EXISTS legacy_source TEXT NOT NULL DEFAULT 'legacy-seed'`,
    );
    await db.exec('ALTER TABLE rider_verification_documents ALTER COLUMN legacy_source DROP DEFAULT');

    const reg = await api<{
      token: string;
      user: { id: string };
      rider: { id: string };
    }>('/api/rider/register', {
      method: 'POST',
      body: {
        fullName: 'Legacy NotNull Column Rider',
        email: `legacy-notnull-${Date.now()}@nitosi.ng`,
        phone: '08065554433',
        password: 'LegacyNotNullPass2026!',
      },
    });
    expect(reg.status).toBe(201);

    // Upload hits legacy_source NOT NULL (23502) -> reconciles & relaxes legacy_source NOT NULL,
    // populates uploaded_by with the authenticated user ID, and succeeds on retry with 201!
    const uploadRes = await api<{ document: { id: string } }>('/api/rider/verification/vehicle-photo', {
      method: 'POST',
      token: reg.data.token,
      headers: { 'Content-Type': 'image/jpeg', 'X-Filename': 'test-bike.jpg' },
      body: makeValidJpegBuffer(2048),
    });
    expect(uploadRes.status).toBe(201);

    const savedDoc = await db.queryOne<{ uploaded_by: string | null }>(
      'SELECT uploaded_by FROM rider_verification_documents WHERE id = $1',
      [uploadRes.data.document.id],
    );
    expect(savedDoc?.uploaded_by).toBe(reg.data.user.id);

    const submitRes = await api<{ rider: { verificationStatus: string } }>('/api/rider/verification/submit', {
      method: 'POST',
      token: reg.data.token,
      body: {},
    });
    expect(submitRes.status).toBe(200);
    expect(submitRes.data.rider.verificationStatus).toBe('PENDING_REVIEW');
  });
});
