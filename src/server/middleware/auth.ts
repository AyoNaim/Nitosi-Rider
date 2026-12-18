import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { getRequiredSessionSecret } from '../config/env';
import { getDb, toBool, type DbExecutor } from '../db/client';
import { reconcileRiderTableConstraints } from '../db/reconcileRiderConstraints';
import type { AuthUser, UserRole } from '../../shared/types';
import { ConflictError, extractPgErrorDetails, ForbiddenError, UnauthorizedError } from './errorHandler';
import { emitStructuredLog } from './requestLogger';

export const SESSION_COOKIE_NAME = 'nitosi_session';
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days
const CLOCK_SKEW_TOLERANCE_MS = 30_000; // 30 seconds for distributed instance clock skew
const ALLOWED_ROLES = new Set<UserRole>(['CUSTOMER', 'MERCHANT_OWNER', 'MERCHANT_STAFF', 'ADMIN', 'RIDER']);

export function getSessionSecret(): string {
  return getRequiredSessionSecret();
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  try {
    const keyBuf = Buffer.from(keyHex, 'hex');
    const derivedBuf = crypto.scryptSync(password, salt, 64);
    if (keyBuf.length !== derivedBuf.length) return false;
    return crypto.timingSafeEqual(keyBuf, derivedBuf);
  } catch {
    return false;
  }
}

export interface TokenPayload {
  sub: string;
  role: UserRole;
  sid: string;
  iat: number;
  exp: number;
}

export async function signAuthToken(
  userId: string,
  role: UserRole,
  executor?: DbExecutor,
): Promise<string> {
  const secret = getRequiredSessionSecret();
  const sid = crypto.randomUUID();
  const nowMs = Date.now();
  const expMs = nowMs + SESSION_TTL_MS;
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(expMs).toISOString();

  const db = executor ?? getDb();
  await db.execute(
    `INSERT INTO user_sessions (id, user_id, role, expires_at, revoked_at, created_at)
     VALUES ($1, $2, $3, $4, NULL, $5)`,
    [sid, userId, role, expiresAt, createdAt],
  );

  const payload: TokenPayload = {
    sub: userId,
    role,
    sid,
    iat: nowMs,
    exp: expMs,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

export function verifyAuthTokenSignature(token: string): TokenPayload | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  if (!payloadB64 || !sig || !/^[A-Za-z0-9_-]+$/.test(payloadB64) || !/^[A-Za-z0-9_-]+$/.test(sig)) {
    return null;
  }

  const secret = getRequiredSessionSecret();
  const expectedSig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');

  try {
    const sigBuf = Buffer.from(sig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return null;
    }

    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Partial<TokenPayload>;
    const nowMs = Date.now();

    if (
      typeof decoded.sub !== 'string' ||
      !decoded.sub ||
      typeof decoded.sid !== 'string' ||
      !decoded.sid ||
      typeof decoded.role !== 'string' ||
      !ALLOWED_ROLES.has(decoded.role as UserRole) ||
      typeof decoded.exp !== 'number' ||
      !Number.isFinite(decoded.exp) ||
      decoded.exp <= nowMs
    ) {
      return null;
    }

    if (typeof decoded.iat === 'number') {
      if (!Number.isFinite(decoded.iat) || decoded.iat > nowMs + CLOCK_SKEW_TOLERANCE_MS) {
        return null;
      }
    }

    return {
      sub: decoded.sub,
      role: decoded.role as UserRole,
      sid: decoded.sid,
      iat: typeof decoded.iat === 'number' ? decoded.iat : nowMs,
      exp: decoded.exp,
    };
  } catch {
    return null;
  }
}

export async function verifyAuthToken(token: string, requestId?: string): Promise<TokenPayload | null> {
  const decoded = verifyAuthTokenSignature(token);
  if (!decoded) return null;

  const db = getDb();
  const sessionRow = await db.queryOne<{
    id: string;
    user_id: string;
    revoked_at: string | null;
    expires_at: string;
  }>(
    `SELECT id, user_id, revoked_at, expires_at
     FROM user_sessions
     WHERE id = $1 AND user_id = $2
     LIMIT 1`,
    [decoded.sid, decoded.sub],
  );

  if (!sessionRow) {
    return null;
  }
  if (sessionRow.revoked_at !== null) {
    return null;
  }
  if (new Date(sessionRow.expires_at).getTime() <= Date.now()) {
    // Record SESSION_EXPIRED audit event deterministically once per session expiry
    await db
      .execute(
        `INSERT INTO audit_logs (id, event_id, actor_id, actor_email, actor_role, action, entity_type, entity_id, outcome, request_id, details, metadata_json, created_at)
         VALUES ($1, $2, $3, '', $4, 'SESSION_EXPIRED', 'SESSION', $5, 'FAILURE', $6, 'Session expired before request', '{}'::jsonb, NOW())
         ON CONFLICT (event_id) DO NOTHING`,
        [crypto.randomUUID(), `session-expired-${decoded.sid}`, decoded.sub, decoded.role, decoded.sid, requestId || null],
      )
      .catch(() => {});
    return null;
  }

  return decoded;
}

export async function revokeAuthSession(sessionId: string | null | undefined): Promise<void> {
  if (!sessionId) return;
  const db = getDb();
  await db.execute('UPDATE user_sessions SET revoked_at = COALESCE(revoked_at, NOW()) WHERE id = $1', [sessionId]);
}

export async function revokeAllUserSessions(userId: string): Promise<void> {
  const db = getDb();
  await db.execute('UPDATE user_sessions SET revoked_at = COALESCE(revoked_at, NOW()) WHERE user_id = $1', [userId]);
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

function isHttpsRequest(req: Request): boolean {
  const proto =
    typeof req.headers['x-forwarded-proto'] === 'string'
      ? req.headers['x-forwarded-proto'].split(',')[0]?.trim().toLowerCase()
      : '';
  return req.secure || proto === 'https';
}

function shouldUseCrossSiteCookie(req: Request): boolean {
  if (!isHttpsRequest(req)) return false;
  const fetchDest = String(req.headers['sec-fetch-dest'] || '').toLowerCase();
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  const host = (
    (typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0]?.trim()
      : null) ||
    req.get('host') ||
    ''
  ).toLowerCase();
  return fetchDest === 'iframe' || fetchSite === 'cross-site' || host.endsWith('.run.app');
}

export function setSessionCookie(req: Request, res: Response, token: string): void {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${maxAgeSec}`,
  ];
  if (shouldUseCrossSiteCookie(req)) {
    parts.push('SameSite=None', 'Secure', 'Partitioned');
  } else if (isHttpsRequest(req)) {
    parts.push('SameSite=Lax', 'Secure');
  } else {
    parts.push('SameSite=Lax');
  }
  res.append('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(req: Request, res: Response): void {
  if (shouldUseCrossSiteCookie(req)) {
    res.append('Set-Cookie', `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Max-Age=0; SameSite=None; Secure; Partitioned`);
    res.append('Set-Cookie', `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Max-Age=0; SameSite=None; Secure`);
    return;
  }
  const parts = [`${SESSION_COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'Max-Age=0'];
  if (isHttpsRequest(req)) {
    parts.push('SameSite=Lax', 'Secure');
  } else {
    parts.push('SameSite=Lax');
  }
  res.append('Set-Cookie', parts.join('; '));
}

function isSafeCookieMutationRequest(req: Request): boolean {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }
  const xRequestedWith = req.headers['x-requested-with'];
  const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : null;
  const hostHeader =
    (typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0]?.trim()
      : null) ||
    req.get('host') ||
    '';

  if (originHeader) {
    try {
      const originHost = new URL(originHeader).host;
      if (hostHeader && originHost.toLowerCase() !== hostHeader.toLowerCase()) {
        return false;
      }
    } catch {
      return false;
    }
  }

  if (xRequestedWith === 'fetch' || xRequestedWith === 'XMLHttpRequest') {
    return true;
  }

  return Boolean(originHeader && hostHeader);
}

export async function loadAuthUserById(
  userId: string,
  executor?: DbExecutor,
  options?: { allowUnverified?: boolean },
): Promise<AuthUser | null> {
  const db = executor ?? getDb();
  const row = await db.queryOne<{
    id: string;
    email: string | null;
    full_name: string;
    phone: string;
    role: UserRole;
    default_area: string;
    saved_address: string;
    notify_sms: boolean | number;
    notify_email: boolean | number;
    email_verified: boolean | number;
    is_suspended: boolean | number;
    is_ussd_guest: boolean | number;
    organisation_id: string | null;
    organisation_name: string | null;
  }>(
    `SELECT u.id, u.email, u.full_name, u.phone, u.role, u.default_area, u.saved_address,
            u.notify_sms, u.notify_email, u.email_verified, u.is_suspended, u.is_ussd_guest,
            m.organisation_id, o.name AS organisation_name
     FROM users u
     LEFT JOIN organisation_memberships m ON m.user_id = u.id
     LEFT JOIN organisations o ON o.id = m.organisation_id
     WHERE u.id = $1
     LIMIT 1`,
    [userId],
  );

  if (!row || toBool(row.is_suspended) || toBool(row.is_ussd_guest)) {
    return null;
  }

  const emailVerified = toBool(row.email_verified);
  if (!options?.allowUnverified && !emailVerified) {
    return null;
  }

  return {
    id: row.id,
    email: row.email || '',
    fullName: row.full_name,
    phone: row.phone,
    role: row.role,
    organisationId: row.organisation_id,
    organisationName: row.organisation_name,
    defaultArea: row.default_area,
    savedAddress: row.saved_address,
    notifySms: toBool(row.notify_sms),
    notifyEmail: toBool(row.notify_email),
    emailVerified,
  };
}

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthUser | null;
      authSessionId?: string | null;
    }
  }
}

export async function attachOptionalAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const header = req.headers.authorization;
    let token: string | null = null;
    let viaCookie = false;

    if (header && header.startsWith('Bearer ')) {
      token = header.slice('Bearer '.length).trim();
    } else {
      const cookies = parseCookies(req.headers.cookie);
      if (cookies[SESSION_COOKIE_NAME]) {
        token = cookies[SESSION_COOKIE_NAME];
        viaCookie = true;
      }
    }

    if (!token) {
      req.authUser = null;
      req.authSessionId = null;
      next();
      return;
    }

    if (viaCookie && !isSafeCookieMutationRequest(req)) {
      req.authUser = null;
      req.authSessionId = null;
      next();
      return;
    }

    const payload = await verifyAuthToken(token, req.requestId);
    if (!payload) {
      const cronSecret = process.env.CRON_SECRET?.trim() || '';
      const isCronRoute = `${req.baseUrl || ''}${req.path}` === '/api/cron/dispatch-tick';
      let isCronBearer = false;
      if (isCronRoute && !viaCookie && cronSecret && token) {
        const expected = Buffer.from(cronSecret, 'utf8');
        const provided = Buffer.from(token, 'utf8');
        isCronBearer = expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
      }

      if (viaCookie) {
        clearSessionCookie(req, res);
        emitStructuredLog('info', 'stale_session_cookie_cleared', {
          requestId: req.requestId,
          route: `${req.baseUrl || ''}${req.path}`,
          reason: 'stale_or_expired_cookie',
        });
      } else if (!isCronBearer) {
        emitStructuredLog('warn', 'auth_token_rejected', {
          requestId: req.requestId,
          route: `${req.baseUrl || ''}${req.path}`,
          errorCategory: 'INVALID_OR_EXPIRED_SESSION',
          viaCookie: false,
        });
      }
      req.authUser = null;
      req.authSessionId = null;
      next();
      return;
    }

    const user = await loadAuthUserById(payload.sub);
    if (!user) {
      if (viaCookie) {
        clearSessionCookie(req, res);
      }
      req.authUser = null;
      req.authSessionId = null;
      next();
      return;
    }

    req.authUser = user;
    req.authSessionId = payload.sid;
    next();
  } catch (err) {
    // Propagate configuration or database errors so /api/auth/session & protected routes
    // surface 5xx instead of falsely claiming the user is unauthenticated.
    next(err);
  }
}

export function rejectIfAuthenticated(req: Request, actionLabel = 'switch accounts'): void {
  if (!req.authUser) return;
  const roleLabel =
    req.authUser.role === 'ADMIN'
      ? 'an administrator'
      : req.authUser.role === 'RIDER'
        ? 'a delivery rider'
        : req.authUser.role === 'MERCHANT_OWNER' || req.authUser.role === 'MERCHANT_STAFF'
          ? 'a business account'
          : 'an individual customer';
  throw new ConflictError(
    `You are currently signed in as ${roleLabel} (${req.authUser.email || req.authUser.fullName}). Log out before trying to ${actionLabel}.`,
  );
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  if (!req.authUser) {
    next(new UnauthorizedError('Please sign in to access this workspace.'));
    return;
  }
  next();
}

export function requireRole(...roles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.authUser) {
      next(new UnauthorizedError('Authentication required.'));
      return;
    }
    if (!roles.includes(req.authUser.role)) {
      next(new ForbiddenError('You do not have permission for this action.'));
      return;
    }
    next();
  };
}

export function requireMerchantTenant(req: Request): { user: AuthUser; organisationId: string } {
  if (!req.authUser) {
    throw new UnauthorizedError('Merchant authentication required.');
  }
  if (req.authUser.role !== 'MERCHANT_OWNER' && req.authUser.role !== 'MERCHANT_STAFF') {
    throw new ForbiddenError('Merchant workspace access only.');
  }
  if (!req.authUser.organisationId) {
    throw new ForbiddenError('No organisation membership linked to this account.');
  }
  return { user: req.authUser, organisationId: req.authUser.organisationId };
}

export interface RiderIdentityContext {
  user: AuthUser;
  riderId: string;
  verificationStatus: string;
  availabilityStatus: string;
  operationalState: string;
  locationPermissionGranted: boolean;
}

/**
 * Derives the rider identity exclusively from the authenticated server-side session.
 * Rejects customers, business owners, and users without a valid rider profile.
 */
export async function requireRiderIdentity(req: Request): Promise<RiderIdentityContext> {
  if (!req.authUser) {
    throw new UnauthorizedError('Rider authentication required.');
  }
  if (req.authUser.role !== 'RIDER') {
    throw new ForbiddenError('This endpoint is restricted to registered Nítòsí delivery riders.');
  }
  const db = getDb();
  let rider = await db.queryOne<{
    id: string;
    verification_status: string;
    availability_status: string;
    operational_state: string;
    location_permission_granted: boolean | number;
  }>(
    `SELECT id, verification_status, availability_status, operational_state, location_permission_granted
     FROM rider_profiles
     WHERE user_id = $1
     LIMIT 1`,
    [req.authUser.id],
  );
  if (!rider) {
    const insertRecoveredProfile = async () => {
      const nowIso = new Date().toISOString();
      await db.execute(
        `INSERT INTO rider_profiles (
           id, user_id, full_name, phone, residential_address, operating_area,
           vehicle_type, plate_number, vehicle_model, emergency_contact_name, emergency_contact_phone,
           verification_status, availability_status, operational_state, location_permission_granted,
           created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 'MOTORCYCLE', '', 'Motorcycle', '', '', 'NOT_SUBMITTED', 'OFFLINE', 'OFFLINE', FALSE, $7, $8)
         ON CONFLICT (user_id) DO NOTHING`,
        [
          crypto.randomUUID(),
          req.authUser!.id,
          req.authUser!.fullName || 'Nítòsí Rider',
          req.authUser!.phone || '',
          req.authUser!.savedAddress || '',
          req.authUser!.defaultArea || 'Oke-Fia',
          nowIso,
          nowIso,
        ],
      );
    };

    try {
      await insertRecoveredProfile();
    } catch (recoverErr) {
      const pgCode = extractPgErrorDetails(recoverErr).code;
      if (pgCode === '23514' || pgCode === '22001' || pgCode === '23502') {
        await reconcileRiderTableConstraints();
        await insertRecoveredProfile();
      } else {
        throw recoverErr;
      }
    }
    rider = await db.queryOne<{
      id: string;
      verification_status: string;
      availability_status: string;
      operational_state: string;
      location_permission_granted: boolean | number;
    }>(
      `SELECT id, verification_status, availability_status, operational_state, location_permission_granted
       FROM rider_profiles
       WHERE user_id = $1
       LIMIT 1`,
      [req.authUser.id],
    );
    if (!rider) {
      throw new ForbiddenError('Rider registration profile not found for this account.');
    }
    emitStructuredLog('warn', 'rider_profile_recovered', {
      requestId: req.requestId,
      userId: req.authUser.id,
      riderId: rider.id,
    });
  }
  return {
    user: req.authUser,
    riderId: rider.id,
    verificationStatus: rider.verification_status,
    availabilityStatus: rider.availability_status,
    operationalState: rider.operational_state,
    locationPermissionGranted: toBool(rider.location_permission_granted),
  };
}

/**
 * Enforces that only administratively APPROVED riders may access operational dispatch,
 * location streaming, offer acceptance, or delivery execution endpoints.
 */
export async function requireApprovedRider(req: Request): Promise<RiderIdentityContext> {
  const ctx = await requireRiderIdentity(req);
  if (ctx.verificationStatus === 'SUSPENDED') {
    throw new ForbiddenError('Your rider account is suspended. Contact Nítòsí operations.');
  }
  if (ctx.verificationStatus !== 'APPROVED') {
    throw new ForbiddenError(
      `Rider account verification is ${ctx.verificationStatus}. Only approved riders can access operational features.`,
    );
  }
  return ctx;
}
