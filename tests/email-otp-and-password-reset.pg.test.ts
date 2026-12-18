import type http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApiApp } from '../src/server/app';
import { closeDb, setTestDb, type DbExecutor } from '../src/server/db/client';
import { createLocalDevPgExecutor } from '../src/server/db/localDevPg';
import { runMigrations } from '../src/server/db/migrations';
import { seedInitialData } from '../src/server/db/seed';
import { setTestEmailTransport, type OutboundEmailMessage } from '../src/server/services/emailService';
import { OTP_MAX_ATTEMPTS } from '../src/server/services/otpAuthService';

let server: http.Server;
let baseUrl = '';
let db: DbExecutor;
const sentEmails: OutboundEmailMessage[] = [];
let shouldFailEmail = false;

async function api<T = Record<string, unknown>>(
  path: string,
  options: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers,
    body,
  });
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

function getLatestOtpFor(email: string, purpose: 'EMAIL_VERIFY' | 'PASSWORD_RESET'): string | undefined {
  const normalized = email.trim().toLowerCase();
  for (let i = sentEmails.length - 1; i >= 0; i -= 1) {
    const msg = sentEmails[i]!;
    if (msg.to.toLowerCase() === normalized && msg.purpose === purpose && msg.otpCodeForTestOnly) {
      return msg.otpCodeForTestOnly;
    }
  }
  return undefined;
}

describe('Email OTP verification & 3-step forgot password architecture', () => {
  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.ENABLE_DEMO_DATA = 'true';
    process.env.NITOSI_SESSION_SECRET = 'test-session-secret-for-nitosi-otp-suite-2026!';
    db = await createLocalDevPgExecutor();
    setTestDb(db);
    await runMigrations(db);
    await seedInitialData(db);

    const app = createApiApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr !== 'string') baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  beforeEach(() => {
    sentEmails.length = 0;
    shouldFailEmail = false;
    setTestEmailTransport(async (msg) => {
      if (shouldFailEmail) {
        throw new Error('Simulated Resend outage');
      }
      sentEmails.push(msg);
      return { id: `test-email-${sentEmails.length}` };
    });
  });

  afterAll(async () => {
    setTestEmailTransport(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDb();
  });

  it('rolls back rider user and profile atomically when verification email fails to send', async () => {
    const email = `rollback-otp-${Date.now()}@nitosi.ng`;
    shouldFailEmail = true;

    const reg = await api<{ error: { code: string } }>('/api/rider/register', {
      method: 'POST',
      body: {
        fullName: 'Rollback Test Rider',
        email,
        phone: '08031112233',
        password: 'StrongPassword2026!',
        operatingArea: 'Oke-Fia',
      },
    });
    expect(reg.status).toBe(503);
    expect(reg.data.error.code).toBe('EMAIL_DELIVERY_FAILED');

    const userRow = await db.queryOne('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email]);
    const riderRow = await db.queryOne('SELECT id FROM rider_profiles WHERE phone = $1', ['08031112233']);
    expect(userRow).toBeUndefined();
    expect(riderRow).toBeUndefined();
  });

  it('requires email OTP verification before granting rider token and blocks unverified login', async () => {
    const email = `verify-rider-${Date.now()}@nitosi.ng`;
    const password = 'RiderPassword2026!';

    const reg = await api<{
      requiresEmailVerification: boolean;
      email: string;
      role: string;
      token?: string;
    }>('/api/rider/register', {
      method: 'POST',
      body: {
        fullName: 'Verify Flow Rider',
        email,
        phone: '08034445566',
        password,
        operatingArea: 'Olaiya',
      },
    });
    expect(reg.status).toBe(201);
    expect(reg.data.requiresEmailVerification).toBe(true);
    expect(reg.data.email).toBe(email.toLowerCase());
    expect(reg.data.role).toBe('RIDER');
    expect(reg.data.token).toBeUndefined();

    const code = getLatestOtpFor(email, 'EMAIL_VERIFY');
    expect(code).toMatch(/^\d{6}$/);

    // Login before verifying must return 403 EMAIL_NOT_VERIFIED with verification gate metadata
    const blockedLogin = await api<{
      error: { code: string; requiresEmailVerification?: boolean; email?: string };
    }>('/api/auth/login', {
      method: 'POST',
      body: { email, password },
    });
    expect(blockedLogin.status).toBe(403);
    expect(blockedLogin.data.error.code).toBe('EMAIL_NOT_VERIFIED');
    expect(blockedLogin.data.error.requiresEmailVerification).toBe(true);

    // Resend immediately hits 45s cooldown
    const cooldownRes = await api<{ error: { code: string; retryAfterSeconds?: number } }>(
      '/api/auth/resend-verification-otp',
      {
        method: 'POST',
        body: { email },
      },
    );
    expect(cooldownRes.status).toBe(429);
    expect(cooldownRes.data.error.code).toBe('OTP_RESEND_COOLDOWN');
    expect(typeof cooldownRes.data.error.retryAfterSeconds).toBe('number');

    // Wrong OTP decrements remaining attempts persistently
    const wrongOtp = code === '000000' ? '111111' : '000000';
    const badVerify = await api<{ error: { code: string } }>('/api/auth/verify-email-otp', {
      method: 'POST',
      body: { email, code: wrongOtp },
    });
    expect(badVerify.status).toBe(400);
    expect(badVerify.data.error.code).toBe('OTP_INCORRECT');

    // Valid OTP verifies account, returns token, and allows /api/rider/me
    const okVerify = await api<{ token: string; user: { id: string; role: string; emailVerified?: boolean } }>(
      '/api/auth/verify-email-otp',
      {
        method: 'POST',
        body: { email, code },
      },
    );
    expect(okVerify.status).toBe(200);
    expect(okVerify.data.token).toBeTruthy();
    expect(okVerify.data.user.role).toBe('RIDER');
    expect(okVerify.data.user.emailVerified).toBe(true);

    const meRes = await api<{ rider: { fullName: string } }>('/api/rider/me', {
      token: okVerify.data.token,
    });
    expect(meRes.status).toBe(200);
    expect(meRes.data.rider.fullName).toBe('Verify Flow Rider');

    // Reusing the same OTP must fail
    const reuseRes = await api('/api/auth/verify-email-otp', {
      method: 'POST',
      body: { email, code },
    });
    expect(reuseRes.status).toBe(400);
  });

  it('locks out an OTP code after max failed attempts and supports full 3-step password reset with session revocation', async () => {
    const email = `reset-rider-${Date.now()}@nitosi.ng`;
    const oldPassword = 'OldRiderPassword1!';
    const newPassword = 'NewRiderPassword2!';

    await api('/api/rider/register', {
      method: 'POST',
      body: {
        fullName: 'Reset Flow Rider',
        email,
        phone: '08037778899',
        password: oldPassword,
      },
    });
    const verifyCode = getLatestOtpFor(email, 'EMAIL_VERIFY')!;
    const verified = await api<{ token: string }>('/api/auth/verify-email-otp', {
      method: 'POST',
      body: { email, code: verifyCode },
    });
    const sessionToken = verified.data.token;
    expect(sessionToken).toBeTruthy();

    // Anti-enumeration: unknown email returns 200 ok:true with no email sent
    const unknownReset = await api<{ ok: boolean }>('/api/auth/forgot-password/request', {
      method: 'POST',
      body: { email: `missing-${Date.now()}@nitosi.ng` },
    });
    expect(unknownReset.status).toBe(200);
    expect(unknownReset.data.ok).toBe(true);
    expect(sentEmails.filter((e) => e.purpose === 'PASSWORD_RESET')).toHaveLength(0);

    // Step 1: Request reset code for verified rider
    const reqReset = await api<{ ok: boolean }>('/api/auth/forgot-password/request', {
      method: 'POST',
      body: { email },
    });
    expect(reqReset.status).toBe(200);
    const resetCode = getLatestOtpFor(email, 'PASSWORD_RESET')!;
    expect(resetCode).toMatch(/^\d{6}$/);

    // Lock out after OTP_MAX_ATTEMPTS wrong guesses
    const badCode = resetCode === '999999' ? '888888' : '999999';
    for (let i = 0; i < OTP_MAX_ATTEMPTS; i += 1) {
      const attemptRes = await api<{ error: { code: string } }>('/api/auth/forgot-password/verify', {
        method: 'POST',
        body: { email, code: badCode },
      });
      if (i === OTP_MAX_ATTEMPTS - 1) {
        expect(attemptRes.status).toBe(429);
        expect(attemptRes.data.error.code).toBe('OTP_ATTEMPTS_EXCEEDED');
      } else {
        expect(attemptRes.status).toBe(400);
      }
    }

    // Even the right code is now invalid because it was invalidated on lockout
    const lockedVerify = await api('/api/auth/forgot-password/verify', {
      method: 'POST',
      body: { email, code: resetCode },
    });
    expect(lockedVerify.status).toBe(400);

    // Age previous OTP row so a new reset code can be requested cleanly
    await db.execute(
      `UPDATE auth_otp_codes SET created_at = NOW() - INTERVAL '2 minutes' WHERE LOWER(email) = LOWER($1)`,
      [email],
    );

    const reqReset2 = await api('/api/auth/forgot-password/request', {
      method: 'POST',
      body: { email },
    });
    expect(reqReset2.status).toBe(200);
    const freshCode = getLatestOtpFor(email, 'PASSWORD_RESET')!;
    expect(freshCode).toMatch(/^\d{6}$/);

    // Step 2: Verify code without consuming
    const step2 = await api<{ valid: boolean }>('/api/auth/forgot-password/verify', {
      method: 'POST',
      body: { email, code: freshCode },
    });
    expect(step2.status).toBe(200);
    expect(step2.data.valid).toBe(true);

    // Step 3: Reset password consumes OTP and revokes prior session
    const step3 = await api<{ ok: boolean }>('/api/auth/forgot-password/reset', {
      method: 'POST',
      body: { email, code: freshCode, newPassword },
    });
    expect(step3.status).toBe(200);
    expect(step3.data.ok).toBe(true);

    // Previous session token must now be revoked (401)
    const oldSessionRes = await api('/api/rider/me', { token: sessionToken });
    expect(oldSessionRes.status).toBe(401);

    // Old password fails, new password succeeds
    const oldLogin = await api('/api/auth/login', {
      method: 'POST',
      body: { email, password: oldPassword },
    });
    expect(oldLogin.status).toBe(401);

    const newLogin = await api<{ token: string; user: { role: string } }>('/api/auth/login', {
      method: 'POST',
      body: { email, password: newPassword },
    });
    expect(newLogin.status).toBe(200);
    expect(newLogin.data.token).toBeTruthy();
    expect(newLogin.data.user.role).toBe('RIDER');
  });

  it('sends Google OAuth notice email instead of password reset OTP for Google-only accounts', async () => {
    const email = `google-only-${Date.now()}@nitosi.ng`;
    await db.execute(
      `INSERT INTO users (id, email, password_hash, full_name, phone, role, default_area, saved_address, email_verified, email_verified_at, created_at, updated_at)
       VALUES ($1, $2, '!OAUTH_GOOGLE_ONLY!', 'Google Rider', '', 'RIDER', 'Oke-Fia', '', TRUE, NOW(), NOW(), NOW())`,
      [`g-user-${Date.now()}`, email],
    );

    const res = await api<{ ok: boolean }>('/api/auth/forgot-password/request', {
      method: 'POST',
      body: { email },
    });
    expect(res.status).toBe(200);
    expect(res.data.ok).toBe(true);
    expect(sentEmails.some((e) => e.to === email && e.purpose === 'OAUTH_NOTICE')).toBe(true);
    expect(sentEmails.some((e) => e.to === email && e.purpose === 'PASSWORD_RESET')).toBe(false);
  });
});
