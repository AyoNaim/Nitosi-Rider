import crypto from 'node:crypto';
import type { Request } from 'express';
import { getAppBaseUrl, isStrictProductionRuntime, isTrustedOriginHost } from '../config/env';
import { getDb, toBool, withTransaction } from '../db/client';
import { loadAuthUserById, signAuthToken } from '../middleware/auth';
import { AppError, ConflictError, ForbiddenError, UnauthorizedError } from '../middleware/errorHandler';
import type { AuthUser, SafeReturnRoute } from '../../shared/types';
import { createNotificationSafe } from './jobScheduler';
import { trackAnalyticsEvent } from './analyticsService';
import { recordAuditLogSafe } from './adminService';

const ALLOWED_RETURN_ROUTES = new Set<SafeReturnRoute>([
  'home',
  'search',
  'pharmacies',
  'restaurants',
  'business-detail',
  'account',
]);

const ALLOWED_MOBILE_REDIRECT_SCHEMES = new Set(['nitosi-rider:', 'exp:', 'exps:']);

export function normalizeSafeReturnRoute(raw?: string | null): SafeReturnRoute {
  if (raw && ALLOWED_RETURN_ROUTES.has(raw as SafeReturnRoute)) {
    return raw as SafeReturnRoute;
  }
  return 'home';
}

export function normalizeSafeMobileAppRedirect(raw?: string | null): string | null {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || trimmed.length > 512) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_MOBILE_REDIRECT_SCHEMES.has(parsed.protocol.toLowerCase())) {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function hashOAuthCode(code: string): string {
  return crypto.createHash('sha256').update(code).digest('hex');
}

export function getGoogleOAuthDiagnostics(): {
  configured: boolean;
  missing: string[];
  warnings: string[];
} {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim() || '';
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || '';
  const missing: string[] = [];
  const warnings: string[] = [];

  if (!clientId || clientId === 'MY_GOOGLE_CLIENT_ID') {
    missing.push('GOOGLE_CLIENT_ID');
  } else if (!clientId.endsWith('.apps.googleusercontent.com')) {
    warnings.push('GOOGLE_CLIENT_ID does not end with .apps.googleusercontent.com — verify Web application client ID.');
  }

  if (!clientSecret || clientSecret === 'MY_GOOGLE_CLIENT_SECRET') {
    missing.push('GOOGLE_CLIENT_SECRET');
  }

  if (process.env.VITE_GOOGLE_CLIENT_SECRET) {
    warnings.push('Remove VITE_GOOGLE_CLIENT_SECRET immediately — OAuth secrets must remain strictly server-side.');
  }

  return {
    configured: missing.length === 0,
    missing,
    warnings,
  };
}

export function getGoogleOAuthCredentials(): { clientId: string; clientSecret: string } | null {
  const diag = getGoogleOAuthDiagnostics();
  if (!diag.configured) return null;
  return {
    clientId: process.env.GOOGLE_CLIENT_ID!.trim(),
    clientSecret: process.env.GOOGLE_CLIENT_SECRET!.trim(),
  };
}

export function isGoogleOAuthConfigured(): boolean {
  return getGoogleOAuthDiagnostics().configured;
}

export function logGoogleOAuthStartupDiagnostics(): void {
  const diag = getGoogleOAuthDiagnostics();
  const isProd = process.env.NODE_ENV === 'production';
  const resolvedBaseUrl = getAppBaseUrl();
  if (!diag.configured) {
    const level = isProd ? console.warn : console.info;
    level(
      `[Nitosi Auth] Google Sign-In disabled cleanly: missing ${diag.missing.join(', ')}. ` +
        'Configure both Web OAuth 2.0 credentials on the server and add /api/auth/google/callback to Google Cloud Console Authorized Redirect URIs.',
    );
  } else {
    console.info(
      `[Nitosi Auth] Google Sign-In configured (callback path: /api/auth/google/callback${
        resolvedBaseUrl ? `, baseUrl: ${resolvedBaseUrl}` : ''
      }).`,
    );
  }
  for (const w of diag.warnings) {
    console.warn(`[Nitosi Auth] Warning: ${w}`);
  }
}

export function getGoogleRedirectUri(req: Request): string {
  const strictProd = isStrictProductionRuntime();
  const explicitRedirect = process.env.GOOGLE_REDIRECT_URI?.trim();
  if (explicitRedirect) {
    try {
      const parsed = new URL(explicitRedirect);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        const isLegacyVercelRedirect = strictProd && parsed.hostname.toLowerCase().endsWith('.vercel.app');
        if (!isLegacyVercelRedirect) {
          if (!parsed.pathname || parsed.pathname === '/') {
            return `${parsed.origin}/api/auth/google/callback`;
          }
          return parsed.toString();
        }
      }
    } catch {
      // Ignore invalid override and fall back
    }
  }

  const forwardedProto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim();
  const forwardedHost = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim();
  const host = forwardedHost || req.get('host') || '';

  if (strictProd) {
    // In strict production, always anchor Google OAuth to the canonical production origin
    // (or a non-vercel trusted custom host if explicitly configured), never an alias .vercel.app host.
    if (host && isTrustedOriginHost(host)) {
      const hostname = host.split(':')[0]?.toLowerCase() || '';
      if (!hostname.endsWith('.vercel.app')) {
        const canonicalBase = getAppBaseUrl();
        if (canonicalBase) {
          return `${canonicalBase}/api/auth/google/callback`;
        }
        return `https://${host}/api/auth/google/callback`;
      }
    }
    const canonicalBase = getAppBaseUrl();
    if (canonicalBase) {
      return `${canonicalBase}/api/auth/google/callback`;
    }
  }

  if (host && isTrustedOriginHost(host)) {
    const isLocal = host.startsWith('127.0.0.1') || host.startsWith('localhost') || host.startsWith('10.0.2.2');
    const proto = forwardedProto || (isLocal ? req.protocol || 'http' : 'https');
    return `${proto}://${host}/api/auth/google/callback`;
  }

  const resolvedBaseUrl = getAppBaseUrl();
  if (resolvedBaseUrl) {
    return `${resolvedBaseUrl}/api/auth/google/callback`;
  }

  return 'http://127.0.0.1:3000/api/auth/google/callback';
}

export interface VerifiedGoogleIdentity {
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string;
  picture?: string;
}

export interface GoogleOAuthDeps {
  fetchFn?: typeof fetch;
  verifyIdTokenFn?: (idToken: string, expectedNonce: string, expectedClientId: string) => Promise<VerifiedGoogleIdentity>;
  requestId?: string;
}

interface GoogleJwk extends crypto.JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
let cachedGoogleJwks: { keys: GoogleJwk[]; expiresAt: number } | null = null;

async function fetchGoogleJwks(fetchFn: typeof fetch, forceRefresh = false): Promise<GoogleJwk[]> {
  if (!forceRefresh && cachedGoogleJwks && Date.now() < cachedGoogleJwks.expiresAt) {
    return cachedGoogleJwks.keys;
  }

  const res = await fetchFn(GOOGLE_JWKS_URL, { method: 'GET' });
  if (!res.ok) {
    throw new UnauthorizedError('Unable to retrieve Google public signing keys for token verification.');
  }
  const body = (await res.json()) as { keys?: GoogleJwk[] };
  if (!Array.isArray(body.keys) || body.keys.length === 0) {
    throw new UnauthorizedError('Google returned an empty JWKS keyset.');
  }

  let ttlMs = 60 * 60 * 1000;
  const cc = res.headers.get('cache-control') || '';
  const maxAgeMatch = cc.match(/max-age=(\d+)/i);
  if (maxAgeMatch) {
    const secs = Number(maxAgeMatch[1]);
    if (Number.isFinite(secs) && secs > 0) {
      ttlMs = Math.min(secs * 1000, 6 * 60 * 60 * 1000);
    }
  }

  cachedGoogleJwks = { keys: body.keys, expiresAt: Date.now() + ttlMs };
  return body.keys;
}

export function clearGoogleJwksCache(): void {
  cachedGoogleJwks = null;
}

function decodeJwtSegment(segment: string, label: string): Record<string, unknown> {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new UnauthorizedError(`Unable to parse Google identity token ${label}.`);
  }
}

export async function verifyGoogleIdTokenWithJwks(
  idToken: string,
  expectedNonce: string,
  expectedClientId: string,
  fetchFn: typeof fetch = fetch,
): Promise<VerifiedGoogleIdentity> {
  const parts = idToken.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new UnauthorizedError('Invalid Google identity token format received.');
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  const header = decodeJwtSegment(headerB64, 'header');
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    throw new UnauthorizedError('Unsupported Google identity token signing algorithm or missing key ID.');
  }

  let keys = await fetchGoogleJwks(fetchFn, false);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    keys = await fetchGoogleJwks(fetchFn, true);
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) {
    throw new UnauthorizedError('Google signing key for identity token could not be found.');
  }

  let signatureValid = false;
  try {
    const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
    const signature = Buffer.from(signatureB64, 'base64url');
    signatureValid = crypto.verify('RSA-SHA256', signingInput, publicKey, signature);
  } catch {
    signatureValid = false;
  }

  if (!signatureValid) {
    throw new UnauthorizedError('Google identity token signature verification failed.');
  }

  const claims = decodeJwtSegment(payloadB64, 'claims');
  const iss = String(claims.iss || '');
  if (iss !== 'https://accounts.google.com' && iss !== 'accounts.google.com') {
    throw new UnauthorizedError('Untrusted Google token issuer.');
  }

  const aud = String(claims.aud || '');
  if (aud !== expectedClientId) {
    throw new UnauthorizedError('Google token audience mismatch.');
  }

  const exp = Number(claims.exp || 0);
  if (!Number.isFinite(exp) || exp * 1000 <= Date.now()) {
    throw new UnauthorizedError('Google identity token has expired.');
  }

  const nonce = String(claims.nonce || '');
  if (!nonce || nonce !== expectedNonce) {
    throw new UnauthorizedError('Google authentication nonce check failed.');
  }

  const sub = String(claims.sub || '').trim();
  const email = String(claims.email || '').trim().toLowerCase();
  const emailVerified = claims.email_verified === true || claims.email_verified === 'true';
  if (!sub || !email) {
    throw new UnauthorizedError('Google account did not return a valid email identity.');
  }

  return {
    sub,
    email,
    emailVerified,
    name: String(claims.name || email.split('@')[0] || 'Nítòsí Customer').trim(),
    picture: claims.picture ? String(claims.picture) : undefined,
  };
}

export async function createGoogleAuthUrl(params: {
  redirectUri: string;
  returnRoute?: string | null;
  appRedirect?: string | null;
  intentId?: string | null;
  flowMode?: 'popup' | 'redirect';
}): Promise<{ url: string; state: string }> {
  const diag = getGoogleOAuthDiagnostics();
  const creds = getGoogleOAuthCredentials();
  if (!creds) {
    throw new AppError(
      503,
      'GOOGLE_AUTH_UNCONFIGURED',
      `Google Sign-In is not configured (${diag.missing.join(', ')} missing on the server). Use email sign-in or configure server OAuth credentials.`,
    );
  }

  const db = getDb();
  const state = crypto.randomBytes(24).toString('base64url');
  const nonce = crypto.randomBytes(24).toString('base64url');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAtIso = new Date(nowMs + 10 * 60 * 1000).toISOString();

  const flowMode = params.flowMode === 'redirect' ? 'redirect' : 'popup';
  const safeAppRedirect =
    flowMode === 'redirect'
      ? normalizeSafeMobileAppRedirect(params.appRedirect ?? params.returnRoute)
      : null;
  const safeRoute = normalizeSafeReturnRoute(params.returnRoute);
  const persistedReturnTarget = safeAppRedirect ?? safeRoute;
  let validIntentId: string | null = null;
  if (params.intentId) {
    const intentRow = await db.queryOne<{ id: string }>('SELECT id FROM purchase_intents WHERE id = $1 LIMIT 1', [
      params.intentId,
    ]);
    if (intentRow) validIntentId = intentRow.id;
  }

  await db.execute(
    `INSERT INTO oauth_states (
      state, nonce, code_verifier, redirect_uri, return_route, intent_id, flow_mode, expires_at, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [state, nonce, codeVerifier, params.redirectUri, persistedReturnTarget, validIntentId, flowMode, expiresAtIso, nowIso],
  );

  const authParams = new URLSearchParams({
    client_id: creds.clientId,
    redirect_uri: params.redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  });

  return {
    url: `https://accounts.google.com/o/oauth2/v2/auth?${authParams.toString()}`,
    state,
  };
}

export type GoogleCallbackOutcome =
  | {
      status: 'SUCCESS';
      handoffCode: string;
      intentId: string | null;
      returnRoute: SafeReturnRoute;
      appRedirectUrl?: string | null;
      flowMode: 'popup' | 'redirect';
    }
  | {
      status: 'CANCELLED';
      intentId: string | null;
      returnRoute: SafeReturnRoute;
      appRedirectUrl?: string | null;
      flowMode: 'popup' | 'redirect';
      message: string;
    }
  | {
      status: 'ERROR';
      intentId: string | null;
      returnRoute: SafeReturnRoute;
      appRedirectUrl?: string | null;
      flowMode: 'popup' | 'redirect';
      message: string;
    };

export async function handleGoogleCallback(
  query: { code?: string; state?: string; error?: string },
  deps: GoogleOAuthDeps = {},
): Promise<GoogleCallbackOutcome> {
  const db = getDb();
  const stateParam = typeof query.state === 'string' ? query.state.trim() : '';
  if (!stateParam) {
    await recordAuditLogSafe({
      action: 'GOOGLE_AUTH_FAILURE',
      entityType: 'OAUTH',
      entityId: 'missing_state',
      outcome: 'FAILURE',
      requestId: deps.requestId,
      details: 'Missing OAuth state parameter on callback.',
    });
    return {
      status: 'ERROR',
      intentId: null,
      returnRoute: 'home',
      flowMode: 'popup',
      message: 'Missing OAuth state parameter. Please try signing in with Google again.',
    };
  }

  // Atomic single-statement consumption of persisted OAuth state in PostgreSQL
  const consumedState = await db.queryOne<{
    state: string;
    nonce: string;
    code_verifier: string;
    redirect_uri: string;
    return_route: string;
    intent_id: string | null;
    flow_mode: 'popup' | 'redirect';
  }>(
    `UPDATE oauth_states
     SET consumed_at = NOW()
     WHERE state = $1 AND consumed_at IS NULL AND expires_at > NOW()
     RETURNING state, nonce, code_verifier, redirect_uri, return_route, intent_id, flow_mode`,
    [stateParam],
  );

  if (!consumedState) {
    const existing = await db.queryOne<{
      consumed_at: string | null;
      expires_at: string;
      flow_mode: 'popup' | 'redirect';
      return_route: string;
    }>(
      'SELECT consumed_at, expires_at, flow_mode, return_route FROM oauth_states WHERE state = $1 LIMIT 1',
      [stateParam],
    );

    const existingFlowMode = existing?.flow_mode === 'redirect' ? 'redirect' : 'popup';
    const existingAppRedirect =
      existingFlowMode === 'redirect' ? normalizeSafeMobileAppRedirect(existing?.return_route) : null;
    const isExpired = Boolean(existing && !existing.consumed_at && new Date(existing.expires_at).getTime() <= Date.now());
    await recordAuditLogSafe({
      action: 'GOOGLE_AUTH_FAILURE',
      entityType: 'OAUTH',
      entityId: existing ? (isExpired ? 'expired_state' : 'replayed_state') : 'invalid_state',
      outcome: 'FAILURE',
      requestId: deps.requestId,
      details: isExpired
        ? 'Google OAuth state expired before callback.'
        : existing
          ? 'Google OAuth state replay attempt blocked.'
          : 'Invalid or unknown Google OAuth state.',
    });

    if (isExpired) {
      return {
        status: 'ERROR',
        intentId: null,
        returnRoute: 'home',
        appRedirectUrl: existingAppRedirect,
        flowMode: existingFlowMode,
        message: 'Google sign-in timed out. Please try again.',
      };
    }

    return {
      status: 'ERROR',
      intentId: null,
      returnRoute: 'home',
      appRedirectUrl: existingAppRedirect,
      flowMode: existingFlowMode,
      message: 'This Google sign-in link has already been used or is invalid. Please try again.',
    };
  }

  const flowMode = consumedState.flow_mode === 'redirect' ? 'redirect' : 'popup';
  const appRedirectUrl =
    flowMode === 'redirect' ? normalizeSafeMobileAppRedirect(consumedState.return_route) : null;
  const safeRoute = normalizeSafeReturnRoute(consumedState.return_route);

  if (query.error) {
    await recordAuditLogSafe({
      action: 'GOOGLE_AUTH_FAILURE',
      entityType: 'OAUTH',
      entityId: String(query.error),
      outcome: 'FAILURE',
      requestId: deps.requestId,
      details: `Google returned OAuth error: ${query.error}`,
    });
    if (query.error === 'access_denied') {
      return {
        status: 'CANCELLED',
        intentId: consumedState.intent_id,
        returnRoute: safeRoute,
        appRedirectUrl,
        flowMode,
        message: 'Google sign-in was cancelled. Your selection is still right here.',
      };
    }
    return {
      status: 'ERROR',
      intentId: consumedState.intent_id,
      returnRoute: safeRoute,
      appRedirectUrl,
      flowMode,
      message: `Google sign-in could not complete (${query.error}).`,
    };
  }

  const codeParam = typeof query.code === 'string' ? query.code.trim() : '';
  if (!codeParam) {
    await recordAuditLogSafe({
      action: 'GOOGLE_AUTH_FAILURE',
      entityType: 'OAUTH',
      entityId: 'missing_code',
      outcome: 'FAILURE',
      requestId: deps.requestId,
      details: 'Google authorization code missing on callback.',
    });
    return {
      status: 'ERROR',
      intentId: consumedState.intent_id,
      returnRoute: safeRoute,
      appRedirectUrl,
      flowMode,
      message: 'Google authorization code missing.',
    };
  }

  const creds = getGoogleOAuthCredentials();
  if (!creds) {
    return {
      status: 'ERROR',
      intentId: consumedState.intent_id,
      returnRoute: safeRoute,
      appRedirectUrl,
      flowMode,
      message: 'Google Sign-In credentials are not configured on the server.',
    };
  }

  try {
    const fetchFn = deps.fetchFn || fetch;
    const tokenRes = await fetchFn('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: codeParam,
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        redirect_uri: consumedState.redirect_uri,
        grant_type: 'authorization_code',
        code_verifier: consumedState.code_verifier,
      }).toString(),
    });

    const tokenJson = (await tokenRes.json()) as { id_token?: string; error?: string; error_description?: string };
    if (!tokenRes.ok || !tokenJson.id_token) {
      if (tokenJson.error === 'redirect_uri_mismatch') {
        throw new UnauthorizedError(
          `Google redirect URI mismatch (${consumedState.redirect_uri}). Add this exact callback URI to Google Cloud Console.`,
        );
      }
      if (tokenJson.error === 'invalid_client') {
        throw new UnauthorizedError(
          'Google OAuth client credentials were rejected. Verify GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET on the server.',
        );
      }
      throw new UnauthorizedError(tokenJson.error_description || 'Google rejected the authorization exchange.');
    }

    const identity = deps.verifyIdTokenFn
      ? await deps.verifyIdTokenFn(tokenJson.id_token, consumedState.nonce, creds.clientId)
      : await verifyGoogleIdTokenWithJwks(tokenJson.id_token, consumedState.nonce, creds.clientId, fetchFn);

    if (!identity.emailVerified) {
      throw new ForbiddenError('Please verify your Google email address before signing in to Nítòsí.');
    }

    const result = await withTransaction(async (tx) => {
      const txNow = new Date().toISOString();
      let userId: string | null = null;
      let isNewAccount = false;
      let linkedExistingAccount = false;

      const existingOauth = await tx.queryOne<{ id: string; user_id: string }>(
        "SELECT id, user_id FROM oauth_accounts WHERE provider = 'GOOGLE' AND provider_subject = $1 LIMIT 1",
        [identity.sub],
      );

      if (existingOauth) {
        const userRow = await tx.queryOne<{ id: string; is_suspended: boolean | number }>(
          'SELECT id, is_suspended FROM users WHERE id = $1 LIMIT 1',
          [existingOauth.user_id],
        );
        if (!userRow || toBool(userRow.is_suspended)) {
          throw new ForbiddenError('This account has been suspended by Nítòsí Operations.');
        }
        userId = userRow.id;
        await tx.execute('UPDATE oauth_accounts SET email = $1, avatar_url = $2, updated_at = $3 WHERE id = $4', [
          identity.email,
          identity.picture || null,
          txNow,
          existingOauth.id,
        ]);
      } else {
        const existingUser = await tx.queryOne<{ id: string; role: string; is_suspended: boolean | number }>(
          'SELECT id, role, is_suspended FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
          [identity.email],
        );

        if (existingUser) {
          if (toBool(existingUser.is_suspended)) {
            throw new ForbiddenError('This account has been suspended by Nítòsí Operations.');
          }
          const boundGoogle = await tx.queryOne<{ provider_subject: string }>(
            "SELECT provider_subject FROM oauth_accounts WHERE user_id = $1 AND provider = 'GOOGLE' LIMIT 1",
            [existingUser.id],
          );
          if (boundGoogle && boundGoogle.provider_subject !== identity.sub) {
            throw new ForbiddenError(
              'This account is already linked to a different Google identity. Sign in with that Google account or email password.',
            );
          }
          userId = existingUser.id;
          linkedExistingAccount = true;
          await tx.execute(
            `UPDATE users
             SET email_verified = TRUE,
                 email_verified_at = COALESCE(email_verified_at, $1),
                 updated_at = $1
             WHERE id = $2`,
            [txNow, existingUser.id],
          );
          if (!boundGoogle) {
            await tx.execute(
              `INSERT INTO oauth_accounts (id, user_id, provider, provider_subject, email, email_verified, avatar_url, created_at, updated_at)
               VALUES ($1, $2, 'GOOGLE', $3, $4, TRUE, $5, $6, $7)`,
              [
                crypto.randomUUID(),
                existingUser.id,
                identity.sub,
                identity.email,
                identity.picture || null,
                txNow,
                txNow,
              ],
            );
          }
        } else {
          userId = crypto.randomUUID();
          isNewAccount = true;
          await tx.execute(
            `INSERT INTO users (
              id, email, password_hash, full_name, phone, role, default_area, saved_address,
              email_verified, email_verified_at, created_at, updated_at
            ) VALUES ($1, $2, '!OAUTH_GOOGLE_ONLY!', $3, '', 'CUSTOMER', 'Oke-Fia', '', TRUE, $4, $4, $5)`,
            [userId, identity.email, identity.name, txNow, txNow],
          );

          await tx.execute(
            `INSERT INTO oauth_accounts (id, user_id, provider, provider_subject, email, email_verified, avatar_url, created_at, updated_at)
             VALUES ($1, $2, 'GOOGLE', $3, $4, TRUE, $5, $6, $7)`,
            [crypto.randomUUID(), userId, identity.sub, identity.email, identity.picture || null, txNow, txNow],
          );
        }
      }

      if (consumedState.intent_id) {
        await tx.execute('UPDATE purchase_intents SET user_id = COALESCE(user_id, $1), updated_at = $2 WHERE id = $3', [
          userId,
          txNow,
          consumedState.intent_id,
        ]);
      }

      // Generate opaque cryptographically random single-use handoff token & store ONLY SHA-256 hash in PG
      const handoffCode = crypto.randomBytes(32).toString('base64url');
      const codeHash = hashOAuthCode(handoffCode);
      const handoffExpires = new Date(Date.now() + 2 * 60 * 1000).toISOString();

      await tx.execute(
        `INSERT INTO oauth_handoffs (
          code_hash, user_id, intent_id, return_route, is_new_account, linked_existing_account, expires_at, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          codeHash,
          userId,
          consumedState.intent_id,
          safeRoute,
          isNewAccount,
          linkedExistingAccount,
          handoffExpires,
          txNow,
        ],
      );

      return { handoffCode, userId, isNewAccount, linkedExistingAccount };
    });

    if (result.isNewAccount) {
      await createNotificationSafe({
        userId: result.userId,
        title: 'Welcome to Nítòsí Osogbo',
        message: 'Your Google account is ready. Add a phone number at checkout so riders and pharmacists can reach you.',
        category: 'SYSTEM',
      });
    }

    await trackAnalyticsEvent('google_auth_completed', 'CUSTOMER', {
      isNewAccount: result.isNewAccount,
      linkedExistingAccount: result.linkedExistingAccount,
    });

    return {
      status: 'SUCCESS',
      handoffCode: result.handoffCode,
      intentId: consumedState.intent_id,
      returnRoute: safeRoute,
      appRedirectUrl,
      flowMode,
    };
  } catch (err) {
    await recordAuditLogSafe({
      action: 'GOOGLE_AUTH_FAILURE',
      entityType: 'OAUTH',
      entityId: consumedState.state,
      outcome: 'FAILURE',
      requestId: deps.requestId,
      details: err instanceof AppError ? err.message : 'Google token exchange failed.',
    });
    const msg = err instanceof AppError ? err.message : 'Unable to complete Google sign-in right now.';
    return {
      status: 'ERROR',
      intentId: consumedState.intent_id,
      returnRoute: safeRoute,
      appRedirectUrl,
      flowMode,
      message: msg,
    };
  }
}

export async function exchangeGoogleHandoff(
  code: string,
  requestId?: string,
): Promise<{
  token: string;
  user: AuthUser;
  intentId: string | null;
  returnRoute: SafeReturnRoute;
  isNewAccount: boolean;
  linkedExistingAccount: boolean;
}> {
  const trimmed = code.trim();
  if (!trimmed) {
    throw new UnauthorizedError('Missing sign-in exchange code.');
  }

  const db = getDb();
  const codeHash = hashOAuthCode(trimmed);

  // Atomic single-statement PG UPDATE prevents concurrent double-consumption race conditions
  const consumed = await db.queryOne<{
    code_hash: string;
    user_id: string;
    intent_id: string | null;
    return_route: string;
    is_new_account: boolean | number;
    linked_existing_account: boolean | number;
  }>(
    `UPDATE oauth_handoffs
     SET consumed_at = NOW()
     WHERE code_hash = $1 AND consumed_at IS NULL AND expires_at > NOW()
     RETURNING code_hash, user_id, intent_id, return_route, is_new_account, linked_existing_account`,
    [codeHash],
  );

  if (!consumed) {
    const existing = await db.queryOne<{
      user_id: string;
      consumed_at: string | null;
      expires_at: string;
    }>('SELECT user_id, consumed_at, expires_at FROM oauth_handoffs WHERE code_hash = $1 LIMIT 1', [codeHash]);

    const isExpired = Boolean(existing && !existing.consumed_at && new Date(existing.expires_at).getTime() <= Date.now());
    await recordAuditLogSafe({
      actorId: existing?.user_id || 'anonymous',
      action: 'GOOGLE_AUTH_FAILURE',
      entityType: 'OAUTH_HANDOFF',
      entityId: isExpired ? 'expired_handoff' : existing ? 'replayed_handoff' : 'invalid_handoff',
      outcome: 'FAILURE',
      requestId,
      details: isExpired
        ? 'OAuth handoff exchange expired before redemption.'
        : existing
          ? 'Duplicate or replayed OAuth handoff exchange blocked.'
          : 'Invalid OAuth handoff code rejected.',
    });

    if (isExpired) {
      throw new ConflictError('Sign-in session expired. Please sign in with Google again.');
    }
    throw new UnauthorizedError('This sign-in code is invalid or has already been used.');
  }

  const user = await loadAuthUserById(consumed.user_id);
  if (!user) {
    throw new ForbiddenError('Unable to sign in: account is unavailable or suspended.');
  }

  const token = await signAuthToken(user.id, user.role);
  await recordAuditLogSafe({
    actor: user,
    action: 'GOOGLE_AUTH_SUCCESS',
    entityType: 'USER',
    entityId: user.id,
    outcome: 'SUCCESS',
    requestId,
    details: toBool(consumed.is_new_account)
      ? 'Google Sign-In completed (new account)'
      : toBool(consumed.linked_existing_account)
        ? 'Google Sign-In completed (linked existing account)'
        : 'Google Sign-In completed',
  });

  return {
    token,
    user,
    intentId: consumed.intent_id,
    returnRoute: normalizeSafeReturnRoute(consumed.return_route),
    isNewAccount: toBool(consumed.is_new_account),
    linkedExistingAccount: toBool(consumed.linked_existing_account),
  };
}
