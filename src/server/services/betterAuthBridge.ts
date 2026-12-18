import { betterAuth } from 'better-auth';
import { toNodeHandler } from 'better-auth/node';
import type { Express } from 'express';
import crypto from 'node:crypto';
import { Pool } from 'pg';
import {
  getAllowedCorsOrigins,
  getAppEnvironment,
  getDatabaseConnectionConfig,
  getRequiredSessionSecret,
  isServerlessRuntime,
  resolveBetterAuthBaseUrl,
} from '../config/env';
import { getDb, toBool, withTransaction, type DbExecutor } from '../db/client';
import { asyncHandler } from '../middleware/errorHandler';
import { emitStructuredLog } from '../middleware/requestLogger';
import { loadAuthUserById, signAuthToken, verifyPassword } from '../middleware/auth';
import type { AuthUser } from '../../shared/types';

let betterAuthPool: Pool | null = null;

function getBetterAuthPool(databaseUrl: string): Pool {
  if (!betterAuthPool) {
    const dbConfig = getDatabaseConnectionConfig(databaseUrl);
    betterAuthPool = new Pool({
      connectionString: dbConfig.connectionString,
      ssl: dbConfig.ssl,
      max: isServerlessRuntime() ? 3 : 6,
      idleTimeoutMillis: isServerlessRuntime() ? 10_000 : 30_000,
      connectionTimeoutMillis: dbConfig.connectionTimeoutMillis,
      allowExitOnIdle: true,
    });
  }
  return betterAuthPool;
}

export function getBetterAuthConfigSummary(): {
  baseURL: string;
  basePath: '/api/better-auth';
  trustedOrigins: string[];
} {
  const baseURL = resolveBetterAuthBaseUrl();
  const trustedOrigins = Array.from(new Set(['nitosi-rider://', baseURL, ...getAllowedCorsOrigins()]));
  return {
    baseURL,
    basePath: '/api/better-auth',
    trustedOrigins,
  };
}

/**
 * Invalidates both custom Nítòsí PostgreSQL user_sessions and any Better Auth session
 * records linked to the user upon password reset or security lockout.
 */
export async function invalidateBetterAuthSessionsForUser(userId: string): Promise<void> {
  try {
    const db = getDb();
    await db.execute('UPDATE user_sessions SET revoked_at = COALESCE(revoked_at, NOW()) WHERE user_id = $1', [userId]);
    const baSessionExists = await db.queryOne<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = current_schema() AND table_name = 'session'
       ) AS exists`,
    );
    if (baSessionExists?.exists) {
      await db.execute('DELETE FROM "session" WHERE "userId" = $1', [userId]);
    }
  } catch (err) {
    emitStructuredLog('warn', 'better_auth_session_invalidation_warning', {
      userId,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Better Auth + Existing Nítòsí PostgreSQL Identity Bridge.
 *
 * When DATABASE_URL is configured (Supabase PostgreSQL), Better Auth mounts synchronously
 * on `/api/better-auth/*` using the shared PostgreSQL connection and existing Google OAuth credentials.
 * In local PGlite dev mode without DATABASE_URL, we expose an equivalent Better-Auth-compatible
 * token & OAuth bridge backed by PGlite `users` + `oauth_accounts` + `user_sessions` so the
 * Expo mobile client (`better-auth/expo`) works identically without creating duplicate users.
 */
export function mountBetterAuthBridge(app: Express): void {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const secret = getRequiredSessionSecret();
  const { baseURL, basePath, trustedOrigins } = getBetterAuthConfigSummary();

  if (databaseUrl) {
    try {
      const pool = getBetterAuthPool(databaseUrl);
      const auth = betterAuth({
        database: pool,
        secret,
        baseURL,
        basePath,
        emailAndPassword: {
          enabled: true,
          autoSignIn: true,
        },
        socialProviders:
          process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim()
            ? {
                google: {
                  clientId: process.env.GOOGLE_CLIENT_ID.trim(),
                  clientSecret: process.env.GOOGLE_CLIENT_SECRET.trim(),
                },
              }
            : undefined,
        trustedOrigins,
      });

      const nodeHandler = toNodeHandler(auth);
      app.all('/api/better-auth/*', (req, res, next) => {
        Promise.resolve(nodeHandler(req, res)).catch(next);
      });
      emitStructuredLog('info', 'better_auth_mounted', {
        mode: 'postgres',
        basePath: '/api/better-auth',
        environment: getAppEnvironment(),
      });
    } catch (err) {
      emitStructuredLog('warn', 'better_auth_mount_warning', {
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Unified mobile Better-Auth session / Google identity linking check endpoint:
  // ensures an existing user (e.g. Google sign-in) is never duplicated across customer & rider tables.
  app.get(
    '/api/better-auth/session-bridge',
    asyncHandler(async (req, res) => {
      if (!req.authUser) {
        res.status(401).json({ session: null, user: null });
        return;
      }
      const db = getDb();
      const rider = await db.queryOne<{
        id: string;
        verification_status: string;
        availability_status: string;
      }>(
        'SELECT id, verification_status, availability_status FROM rider_profiles WHERE user_id = $1 LIMIT 1',
        [req.authUser.id],
      );
      res.json({
        session: {
          id: req.authSessionId,
          userId: req.authUser.id,
        },
        user: req.authUser,
        riderProfile: rider
          ? {
              id: rider.id,
              verificationStatus: rider.verification_status,
              availabilityStatus: rider.availability_status,
            }
          : null,
      });
    }),
  );
}

/**
 * Links an existing Google-authenticated Nítòsí identity (preserving the existing `users.id`)
 * when an authorized rider upgrade is explicitly requested—never auto-promoting arbitrary
 * customers or merchants without explicit rider registration.
 */
export async function resolveOrLinkUserForRiderRegistration(params: {
  email: string;
  fullName: string;
  phone: string;
  rawPassword?: string;
  passwordHash: string;
  defaultArea: string;
  residentialAddress: string;
  requireEmailVerification?: boolean;
  txExecutor?: DbExecutor;
}): Promise<{ user: AuthUser; token: string | null; linkedExisting: boolean }> {
  const normalizedEmail = params.email.trim().toLowerCase();
  const nowIso = new Date().toISOString();
  const requireVerification = params.requireEmailVerification ?? false;

  const runWithTx = async (tx: DbExecutor) => {
    const existing = await tx.queryOne<{
      id: string;
      role: string;
      email_verified: boolean | number;
      is_suspended: boolean | number;
      password_hash: string | null;
    }>(
      'SELECT id, role, email_verified, is_suspended, password_hash FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
      [normalizedEmail],
    );

    if (existing) {
      if (existing.role === 'MERCHANT_OWNER' || existing.role === 'MERCHANT_STAFF' || existing.role === 'ADMIN') {
        throw new Error(
          `CONFLICT:Email ${normalizedEmail} is already registered as a ${existing.role} account. Use a dedicated rider email.`,
        );
      }
      if (existing.role === 'CUSTOMER') {
        throw new Error(
          'CONFLICT:This email belongs to an existing customer account. Customer accounts cannot automatically become rider accounts; register with a dedicated rider account or request operations identity linking.',
        );
      }
      if (toBool(existing.is_suspended)) {
        throw new Error('FORBIDDEN:This account has been suspended by Nítòsí Operations.');
      }
      const existingRider = await tx.queryOne<{ id: string }>(
        'SELECT id FROM rider_profiles WHERE user_id = $1 LIMIT 1',
        [existing.id],
      );
      if (existingRider) {
        if (!toBool(existing.email_verified)) {
          throw new Error(
            'CONFLICT:This email is already registered and awaiting email verification. Sign in to request a new verification code.',
          );
        }
        throw new Error('CONFLICT:A rider profile already exists for this email address.');
      }

      // Recover an orphaned incomplete RIDER account (created before atomic registration)
      // strictly after verifying ownership via the existing account password.
      if (params.rawPassword && existing.password_hash && verifyPassword(params.rawPassword, existing.password_hash)) {
        await tx.execute(
          `UPDATE users
             SET full_name = $2,
                 phone = $3,
                 default_area = $4,
                 saved_address = $5,
                 updated_at = $6
           WHERE id = $1`,
          [existing.id, params.fullName, params.phone, params.defaultArea, params.residentialAddress, nowIso],
        );
        const allowUnverified = requireVerification || !toBool(existing.email_verified);
        const user = (await loadAuthUserById(existing.id, tx, { allowUnverified }))!;
        const token = user.emailVerified && !requireVerification ? await signAuthToken(user.id, user.role, tx) : null;
        return { user, token, linkedExisting: true };
      }

      throw new Error(
        'CONFLICT:An account with this email address already exists. Sign in with your existing password or Google account.',
      );
    }

    const newId = crypto.randomUUID();
    await tx.execute(
      `INSERT INTO users (
         id, email, password_hash, full_name, phone, role, default_area, saved_address,
         email_verified, email_verified_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'RIDER', $6, $7, $8, $9, $10, $11)`,
      [
        newId,
        normalizedEmail,
        params.passwordHash,
        params.fullName,
        params.phone,
        params.defaultArea,
        params.residentialAddress,
        !requireVerification,
        requireVerification ? null : nowIso,
        nowIso,
        nowIso,
      ],
    );

    const user = (await loadAuthUserById(newId, tx, { allowUnverified: requireVerification }))!;
    const token = requireVerification ? null : await signAuthToken(user.id, user.role, tx);
    return { user, token, linkedExisting: false };
  };

  if (params.txExecutor) {
    return runWithTx(params.txExecutor);
  }
  return withTransaction(runWithTx);
}
