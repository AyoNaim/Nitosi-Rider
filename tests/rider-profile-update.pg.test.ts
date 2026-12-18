import path from 'node:path';
import type http from 'node:http';
import { buildSync } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiApp } from '../src/server/app';
import { closeDb, setTestDb, type DbExecutor } from '../src/server/db/client';
import { createLocalDevPgExecutor } from '../src/server/db/localDevPg';
import { runMigrations } from '../src/server/db/migrations';
import { seedInitialData } from '../src/server/db/seed';
import type { RiderProfile } from '../rider-mobile/src/types';
import { fetchRiderMeForTest, installTestOtpCapture, verifyTestEmailOtp } from './helpers/otpTestHelper';

type ProfileValidationModule = typeof import('../rider-mobile/src/lib/profileValidation');

const VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let server: http.Server;
let baseUrl = '';
let baseExecutor: DbExecutor;
let mobileValidationMod: ProfileValidationModule;

async function api<T = unknown>(
  routePath: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
  } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {};
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const res = await fetch(`${baseUrl}${routePath}`, {
    method: options.method || 'GET',
    headers,
    body,
  });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? ((await res.json()) as T) : ((await res.text()) as unknown as T);
  return { status: res.status, data };
}

describe('Rider Profile Save Validation & Persistence Regression Suite', () => {
  let adminToken = '';
  let riderToken = '';
  let riderId = '';

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.ENABLE_DEMO_DATA = 'true';
    process.env.NITOSI_SESSION_SECRET = 'test-session-secret-for-nitosi-profile-suite-2026';

    const built = buildSync({
      entryPoints: [path.resolve(process.cwd(), 'rider-mobile/src/lib/profileValidation.ts')],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'neutral',
      tsconfigRaw: JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
    });
    const code = built.outputFiles[0].text;
    mobileValidationMod = (await import(
      `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
    )) as ProfileValidationModule;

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
        email: 'ops.profile-test@nitosi.ng',
        fullName: 'Ops Profile Reviewer',
        password: 'OpsSecurePassword2026!',
      },
    });
    expect(adminClaim.status).toBe(200);
    adminToken = adminClaim.data.token;

    const restoreOtp = installTestOtpCapture();
    try {
      // Register rider with simplified registration (omitting optional plateNumber / address / emergency contact)
      const reg = await api<{ requiresEmailVerification: boolean }>('/api/rider/register', {
        method: 'POST',
        body: {
          fullName: 'Ayo Mide',
          email: 'ayo.profile-regression@nitosi.ng',
          phone: '09032139771',
          password: 'RiderPassword2026!',
          operatingArea: 'Oke-Fia',
          vehicleModel: 'Motorcycle',
        },
      });
      expect(reg.status).toBe(201);
      riderToken = (await verifyTestEmailOtp(baseUrl, 'ayo.profile-regression@nitosi.ng')).token;
      const me = await fetchRiderMeForTest(baseUrl, riderToken);
      riderId = me.rider.id;
      expect(me.rider.plateNumber).toBe('');
    } finally {
      restoreOtp();
    }

    const photoUpload = await api('/api/rider/verification/vehicle-photo', {
      method: 'POST',
      token: riderToken,
      body: {
        imageBase64: VALID_PNG_BASE64,
        mimeType: 'image/png',
        filename: 'bike.png',
      },
    });
    expect(photoUpload.status).toBe(201);

    const submit = await api('/api/rider/verification/submit', {
      method: 'POST',
      token: riderToken,
      body: {},
    });
    expect(submit.status).toBe(200);

    const approve = await api(`/api/admin/riders/${riderId}/review`, {
      method: 'POST',
      token: adminToken,
      body: { decision: 'APPROVED', reason: 'Verified bike ownership photo' },
    });
    expect(approve.status).toBe(200);
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      if (server) server.close(() => resolve());
      else resolve();
    });
    await closeDb();
  });

  it('saves profile cleanly when optional plateNumber, residentialAddress, and emergency contacts are empty strings', async () => {
    const res = await api<{ rider: RiderProfile }>('/api/rider/profile', {
      method: 'PATCH',
      token: riderToken,
      body: {
        phone: '09032139771',
        operatingArea: 'Oke-Fia',
        plateNumber: '',
        vehicleModel: 'Motorcycle',
        residentialAddress: '',
        emergencyContactName: '',
        emergencyContactPhone: '',
      },
    });

    expect(res.status).toBe(200);
    expect(res.data.rider.phone).toBe('09032139771');
    expect(res.data.rider.plateNumber).toBe('');
    expect(res.data.rider.vehicleModel).toBe('Motorcycle');
    expect(res.data.rider.verificationStatus).toBe('APPROVED');
  });

  it('updates operating area and preserves existing saved optional fields when omitted or empty', async () => {
    // First populate residential address and emergency contact
    const populate = await api<{ rider: RiderProfile }>('/api/rider/profile', {
      method: 'PATCH',
      token: riderToken,
      body: {
        residentialAddress: '14 Station Road, Oke-Fia, Osogbo',
        emergencyContactName: 'Tunde Mide',
        emergencyContactPhone: '+234 803 555 0199',
      },
    });
    expect(populate.status).toBe(200);
    expect(populate.data.rider.residentialAddress).toBe('14 Station Road, Oke-Fia, Osogbo');
    expect(populate.data.rider.emergencyContactName).toBe('Tunde Mide');

    // Now update only operatingArea while sending empty plateNumber (as legacy/partial clients might)
    const partialUpdate = await api<{ rider: RiderProfile }>('/api/rider/profile', {
      method: 'PATCH',
      token: riderToken,
      body: {
        operatingArea: 'Olaiya',
        plateNumber: '',
      },
    });
    expect(partialUpdate.status).toBe(200);
    expect(partialUpdate.data.rider.operatingArea).toBe('Olaiya');
    expect(partialUpdate.data.rider.residentialAddress).toBe('14 Station Road, Oke-Fia, Osogbo');
    expect(partialUpdate.data.rider.emergencyContactName).toBe('Tunde Mide');
    expect(partialUpdate.data.rider.emergencyContactPhone).toBe('+234 803 555 0199');
    expect(partialUpdate.data.rider.verificationStatus).toBe('APPROVED');

    // Reload via /api/rider/me and confirm persistence
    const me = await api<{ rider: RiderProfile }>('/api/rider/me', {
      token: riderToken,
    });
    expect(me.status).toBe(200);
    expect(me.data.rider.operatingArea).toBe('Olaiya');
    expect(me.data.rider.fullName).toBe('Ayo Mide');
    expect(me.data.rider.residentialAddress).toBe('14 Station Road, Oke-Fia, Osogbo');
  });

  it('returns field-level human-readable validation errors (never raw Zod "too small") on invalid inputs', async () => {
    const res = await api<{
      error: { code: string; message: string; issues?: { path: string; message: string }[] };
    }>('/api/rider/profile', {
      method: 'PATCH',
      token: riderToken,
      body: {
        phone: '1234',
        vehicleModel: '',
        plateNumber: 'AB',
        operatingArea: 'Unknown Zone',
        emergencyContactPhone: '99',
      },
    });

    expect(res.status).toBe(400);
    expect(res.data.error.code).toBe('VALIDATION_ERROR');
    expect(res.data.error.message).not.toMatch(/Too small/i);
    const paths = new Set((res.data.error.issues || []).map((i) => i.path));
    expect(paths.has('phone')).toBe(true);
    expect(paths.has('vehicleModel')).toBe(true);
    expect(paths.has('plateNumber')).toBe(true);
    expect(paths.has('operatingArea')).toBe(true);
    expect(paths.has('emergencyContactPhone')).toBe(true);
  });

  it('allows updating plateNumber to a valid value, normalizes uppercase, and supports repeated saves', async () => {
    const first = await api<{ rider: RiderProfile }>('/api/rider/profile', {
      method: 'PATCH',
      token: riderToken,
      body: {
        plateNumber: 'osg-441-qa',
        vehicleModel: 'Bajaj Boxer BM150',
      },
    });
    expect(first.status).toBe(200);
    expect(first.data.rider.plateNumber).toBe('OSG-441-QA');
    expect(first.data.rider.vehicleModel).toBe('Bajaj Boxer BM150');
    expect(first.data.rider.verificationStatus).toBe('PENDING_REVIEW');

    // Second save with same normalized casing and updated phone works cleanly
    const second = await api<{ rider: RiderProfile }>('/api/rider/profile', {
      method: 'PATCH',
      token: riderToken,
      body: {
        phone: '+234 903 213 9771',
        operatingArea: 'Ring Road / Lameco',
        plateNumber: 'OSG-441-QA',
        vehicleModel: 'Bajaj Boxer BM150',
      },
    });
    expect(second.status).toBe(200);
    expect(second.data.rider.phone).toBe('+234 903 213 9771');
    expect(second.data.rider.operatingArea).toBe('Ring Road / Lameco');
    expect(second.data.rider.plateNumber).toBe('OSG-441-QA');
  });

  it('frontend validateRiderProfileForm permits blank optional fields, catches invalid fields, and preserves untouched fields', () => {
    const current: RiderProfile = {
      id: 'r-1',
      userId: 'u-1',
      fullName: 'Ayo Mide',
      email: 'ayo@nitosi.ng',
      phone: '09032139771',
      residentialAddress: '',
      operatingArea: 'Oke-Fia',
      vehicleType: 'MOTORCYCLE',
      plateNumber: '',
      vehicleModel: 'Motorcycle',
      emergencyContactName: '',
      emergencyContactPhone: '',
      verificationStatus: 'APPROVED',
      availabilityStatus: 'ONLINE',
      operationalState: 'ONLINE_AVAILABLE',
      locationPermissionGranted: true,
      rejectionReason: null,
      suspensionReason: null,
      completedDeliveriesCount: 3,
    };

    const form = mobileValidationMod.riderToProfileFormValues(current);
    const validBlank = mobileValidationMod.validateRiderProfileForm(
      { ...form, operatingArea: 'Dada Estate' },
      current,
    );
    expect(validBlank.valid).toBe(true);
    expect(validBlank.fieldErrors).toEqual({});
    expect(validBlank.patch).toEqual({ operatingArea: 'Dada Estate' });

    const invalidShortPlate = mobileValidationMod.validateRiderProfileForm(
      { ...form, phone: '080', plateNumber: 'A1', vehicleModel: '' },
      current,
    );
    expect(invalidShortPlate.valid).toBe(false);
    expect(invalidShortPlate.fieldErrors.phone).toMatch(/10–15 digits/);
    expect(invalidShortPlate.fieldErrors.plateNumber).toMatch(/at least 4 characters/);
    expect(invalidShortPlate.fieldErrors.vehicleModel).toMatch(/motorcycle model/i);
  });
});
