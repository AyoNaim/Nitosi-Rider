import crypto from 'node:crypto';
import type { UserRole } from '../../shared/types';
import { getOtpPepper } from '../config/env';
import { getDb, toInt, withTransaction, type DbExecutor } from '../db/client';
import { AppError, ConflictError, UnauthorizedError } from '../middleware/errorHandler';
import { emitStructuredLog } from '../middleware/requestLogger';

export type OtpPurpose = 'EMAIL_VERIFY' | 'PASSWORD_RESET';

export const OTP_TTL_SECONDS = 600; // 10 minutes
export const OTP_TTL_MINUTES = 10;
export const OTP_RESEND_COOLDOWN_SECONDS = 45;
export const OTP_MAX_ATTEMPTS = 5;

const IP_WINDOW_MINUTES = 15;
const IP_MAX_REQUESTS = 30;

export function formatRoleAccountLabel(role: UserRole | string): string {
  switch (role) {
    case 'RIDER':
      return 'Nítòsí Rider account';
    case 'MERCHANT_OWNER':
    case 'MERCHANT_STAFF':
      return 'Nítòsí Business account';
    case 'ADMIN':
      return 'Nítòsí Operations Admin account';
    default:
      return 'Nítòsí Customer account';
  }
}

export function generateSixDigitOtp(): string {
  return crypto.randomInt(100_000, 1_000_000).toString();
}

export function computeOtpHmac(params: {
  purpose: OtpPurpose;
  email: string;
  userId: string;
  otpId: string;
  code: string;
}): string {
  return crypto
    .createHmac('sha256', getOtpPepper())
    .update(`${params.purpose}:${params.email.trim().toLowerCase()}:${params.userId}:${params.otpId}:${params.code.trim()}`)
    .digest('hex');
}

function timingSafeHexMatch(hexA: string, hexB: string): boolean {
  try {
    const bufA = Buffer.from(hexA, 'hex');
    const bufB = Buffer.from(hexB, 'hex');
    if (bufA.length === 0 || bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

export async function assertOtpRequestAllowed(
  db: DbExecutor,
  params: { userId?: string; email: string; purpose: OtpPurpose; ip?: string | null; skipCooldown?: boolean },
): Promise<void> {
  if (params.ip) {
    const windowStartIso = new Date(Date.now() - IP_WINDOW_MINUTES * 60 * 1000).toISOString();
    const ipRow = await db.queryOne<{ c: number | string }>(
      `SELECT COUNT(*)::int AS c FROM auth_otp_codes WHERE requested_ip = $1 AND created_at > $2`,
      [params.ip, windowStartIso],
    );
    if (toInt(ipRow?.c ?? 0) >= IP_MAX_REQUESTS) {
      throw new AppError(
        429,
        'OTP_RATE_LIMITED',
        'Too many verification code requests from this connection. Please wait a few minutes.',
      );
    }
  }

  if (!params.skipCooldown && params.userId) {
    const latest = await db.queryOne<{ created_at: string }>(
      `SELECT created_at FROM auth_otp_codes
       WHERE user_id = $1 AND purpose = $2
       ORDER BY created_at DESC LIMIT 1`,
      [params.userId, params.purpose],
    );
    if (latest) {
      const elapsedSec = Math.floor((Date.now() - new Date(latest.created_at).getTime()) / 1000);
      if (elapsedSec < OTP_RESEND_COOLDOWN_SECONDS) {
        const retryAfterSeconds = Math.max(1, OTP_RESEND_COOLDOWN_SECONDS - elapsedSec);
        throw new AppError(
          429,
          'OTP_RESEND_COOLDOWN',
          `Please wait ${retryAfterSeconds}s before requesting another code.`,
          { retryAfterSeconds },
        );
      }
    }
  }
}

export async function issueOtpCodeRecord(
  tx: DbExecutor,
  params: {
    userId: string;
    email: string;
    purpose: OtpPurpose;
    ip?: string | null;
    requestId?: string;
    skipCooldown?: boolean;
  },
): Promise<{ otpId: string; code: string; expiresAt: string }> {
  const normalizedEmail = params.email.trim().toLowerCase();
  await assertOtpRequestAllowed(tx, {
    userId: params.userId,
    email: normalizedEmail,
    purpose: params.purpose,
    ip: params.ip,
    skipCooldown: params.skipCooldown,
  });

  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + OTP_TTL_SECONDS * 1000).toISOString();

  // Invalidate any prior unconsumed OTPs for this user & purpose before creating a new one
  await tx.execute(
    `UPDATE auth_otp_codes
     SET consumed_at = COALESCE(consumed_at, $1)
     WHERE user_id = $2 AND purpose = $3 AND consumed_at IS NULL`,
    [nowIso, params.userId, params.purpose],
  );

  const otpId = crypto.randomUUID();
  const code = generateSixDigitOtp();
  const codeHash = computeOtpHmac({
    purpose: params.purpose,
    email: normalizedEmail,
    userId: params.userId,
    otpId,
    code,
  });

  await tx.execute(
    `INSERT INTO auth_otp_codes (
      id, user_id, email, purpose, code_hash, expires_at, consumed_at,
      attempts, max_attempts, requested_ip, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, NULL, 0, $7, $8, $9)`,
    [otpId, params.userId, normalizedEmail, params.purpose, codeHash, expiresAt, OTP_MAX_ATTEMPTS, params.ip || null, nowIso],
  );

  emitStructuredLog('info', 'otp_code_issued', {
    requestId: params.requestId,
    userId: params.userId,
    purpose: params.purpose,
    otpId,
  });

  return { otpId, code, expiresAt };
}

type OtpVerifyOutcome =
  | { ok: true; userId: string; otpId: string }
  | { ok: false; statusCode: number; code: string; message: string };

export async function verifyOtpCode(params: {
  email: string;
  code: string;
  purpose: OtpPurpose;
  consumeOnSuccess: boolean;
  requestId?: string;
}): Promise<{ userId: string; otpId: string }> {
  const normalizedEmail = params.email.trim().toLowerCase();
  const trimmedCode = params.code.trim();

  // Persist attempt increments inside the transaction result BEFORE throwing so DB rollbacks never erase failed attempts
  const outcome = await withTransaction(async (tx): Promise<OtpVerifyOutcome> => {
    const record = await tx.queryOne<{
      id: string;
      user_id: string;
      email: string;
      purpose: OtpPurpose;
      code_hash: string;
      expires_at: string;
      consumed_at: string | null;
      attempts: number;
      max_attempts: number;
    }>(
      `SELECT id, user_id, email, purpose, code_hash, expires_at, consumed_at, attempts, max_attempts
       FROM auth_otp_codes
       WHERE LOWER(email) = LOWER($1) AND purpose = $2 AND consumed_at IS NULL
       ORDER BY created_at DESC
       LIMIT 1
       FOR UPDATE`,
      [normalizedEmail, params.purpose],
    );

    if (!record) {
      return {
        ok: false,
        statusCode: 400,
        code: 'OTP_INVALID_OR_EXPIRED',
        message: 'This verification code is invalid, already used, or has expired. Request a new code.',
      };
    }

    const expiresMs = new Date(record.expires_at).getTime();
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      await tx.execute('UPDATE auth_otp_codes SET consumed_at = COALESCE(consumed_at, NOW()) WHERE id = $1', [
        record.id,
      ]);
      return {
        ok: false,
        statusCode: 400,
        code: 'OTP_EXPIRED',
        message: 'This verification code has expired. Please request a fresh 6-digit code.',
      };
    }

    const attempts = toInt(record.attempts);
    const maxAttempts = toInt(record.max_attempts, OTP_MAX_ATTEMPTS);
    if (attempts >= maxAttempts) {
      return {
        ok: false,
        statusCode: 429,
        code: 'OTP_ATTEMPTS_EXCEEDED',
        message: 'Too many incorrect attempts for this code. Please request a new verification code.',
      };
    }

    const expectedHex = computeOtpHmac({
      purpose: params.purpose,
      email: normalizedEmail,
      userId: record.user_id,
      otpId: record.id,
      code: trimmedCode,
    });

    const matches = timingSafeHexMatch(expectedHex, record.code_hash);
    if (!matches) {
      const nextAttempts = attempts + 1;
      await tx.execute('UPDATE auth_otp_codes SET attempts = $1 WHERE id = $2', [nextAttempts, record.id]);
      if (nextAttempts >= maxAttempts) {
        await tx.execute('UPDATE auth_otp_codes SET consumed_at = COALESCE(consumed_at, NOW()) WHERE id = $1', [
          record.id,
        ]);
        return {
          ok: false,
          statusCode: 429,
          code: 'OTP_ATTEMPTS_EXCEEDED',
          message: 'Too many incorrect attempts. Please request a fresh verification code.',
        };
      }
      const remaining = maxAttempts - nextAttempts;
      return {
        ok: false,
        statusCode: 400,
        code: 'OTP_INCORRECT',
        message: `Incorrect 6-digit code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`,
      };
    }

    if (params.consumeOnSuccess) {
      const consumed = await tx.execute(
        'UPDATE auth_otp_codes SET consumed_at = NOW() WHERE id = $1 AND consumed_at IS NULL',
        [record.id],
      );
      if (consumed.rowCount === 0) {
        return {
          ok: false,
          statusCode: 409,
          code: 'OTP_ALREADY_USED',
          message: 'This verification code has already been used. Please request a new code.',
        };
      }
    }

    return { ok: true, userId: record.user_id, otpId: record.id };
  });

  if (!outcome.ok) {
    emitStructuredLog('warn', 'otp_verification_failed', {
      requestId: params.requestId,
      purpose: params.purpose,
      errorCategory: outcome.code,
    });
    if (outcome.statusCode === 409) {
      throw new ConflictError(outcome.message);
    }
    if (outcome.statusCode === 401) {
      throw new UnauthorizedError(outcome.message);
    }
    throw new AppError(outcome.statusCode, outcome.code, outcome.message);
  }

  return { userId: outcome.userId, otpId: outcome.otpId };
}

export async function clearExpiredOtpRecords(): Promise<void> {
  try {
    const db = getDb();
    await db.execute("DELETE FROM auth_otp_codes WHERE expires_at < NOW() - INTERVAL '24 hours'");
  } catch {
    // Ignore cleanup errors
  }
}
