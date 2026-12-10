import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { getDb, toBool, toInt, toIso, withTransaction } from '../db/client';
import {
  clearSessionCookie,
  hashPassword,
  loadAuthUserById,
  rejectIfAuthenticated,
  requireAuth,
  revokeAuthSession,
  setSessionCookie,
  signAuthToken,
  verifyPassword,
} from '../middleware/auth';
import { rateLimit } from '../middleware/rateLimit';
import { asyncHandler, ConflictError, ForbiddenError, UnauthorizedError } from '../middleware/errorHandler';
import { emitStructuredLog } from '../middleware/requestLogger';
import { isDemoDataEnabled } from '../config/demoConfig';
import {
  createSupportTicketSchema,
  loginSchema,
  registerCustomerSchema,
  registerMerchantSchema,
  updateProfileSchema,
} from '../../shared/validation';
import { createNotificationSafe } from '../services/jobScheduler';
import { recordAuditLogSafe } from '../services/adminService';
import {
  createGoogleAuthUrl,
  exchangeGoogleHandoff,
  getGoogleOAuthDiagnostics,
  getGoogleRedirectUri,
  handleGoogleCallback,
} from '../services/googleAuthService';

export const authRouter = Router();

const authLimiter = rateLimit({ keyPrefix: 'auth', windowMs: 60_000, maxRequests: 30 });

authRouter.post(
  '/register',
  authLimiter,
  asyncHandler(async (req, res) => {
    rejectIfAuthenticated(req, 'register a new customer account');
    const input = registerCustomerSchema.parse(req.body);
    const db = getDb();
    const normalizedEmail = input.email.toLowerCase();

    const existing = await db.queryOne<{ id: string }>(
      'SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
      [normalizedEmail],
    );
    if (existing) {
      throw new ConflictError('An account with this email already exists.');
    }

    const id = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    await db.execute(
      `INSERT INTO users (
        id, email, password_hash, full_name, phone, role, default_area, saved_address, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, 'CUSTOMER', $6, $7, $8, $9)`,
      [
        id,
        normalizedEmail,
        hashPassword(input.password),
        input.fullName,
        input.phone,
        input.defaultArea,
        input.savedAddress,
        nowIso,
        nowIso,
      ],
    );

    await createNotificationSafe({
      userId: id,
      title: 'Welcome to Nítòsí Osogbo',
      message: 'You can now track pharmacy orders, availability enquiries, and neighbourhood kitchen deliveries.',
      category: 'SYSTEM',
    });

    const user = (await loadAuthUserById(id))!;
    const token = await signAuthToken(user.id, user.role);
    setSessionCookie(req, res, token);

    await recordAuditLogSafe({
      actor: user,
      action: 'USER_REGISTERED',
      entityType: 'USER',
      entityId: user.id,
      outcome: 'SUCCESS',
      requestId: req.requestId,
      details: 'Customer account registered via email/password',
      metadata: { role: user.role, area: user.defaultArea },
    });

    res.status(201).json({ token, user });
  }),
);

authRouter.post(
  '/register-merchant',
  authLimiter,
  asyncHandler(async (req, res) => {
    rejectIfAuthenticated(req, 'register a new business account');
    const input = registerMerchantSchema.parse(req.body);
    const nowIso = new Date().toISOString();
    const normalizedEmail = input.email.toLowerCase();

    const { userId, bizId } = await withTransaction(async (tx) => {
      const existing = await tx.queryOne<{ id: string }>(
        'SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
        [normalizedEmail],
      );
      if (existing) {
        throw new ConflictError('An account with this email already exists.');
      }

      const newUserId = crypto.randomUUID();
      const orgId = crypto.randomUUID();
      const newBizId = crypto.randomUUID();
      const baseSlug = input.businessName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '');
      const slug = `${baseSlug || 'business'}-${crypto.randomInt(100, 999)}`;

      await tx.execute(
        `INSERT INTO users (id, email, password_hash, full_name, phone, role, default_area, saved_address, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'MERCHANT_OWNER', $6, '', $7, $8)`,
        [newUserId, normalizedEmail, hashPassword(input.password), input.fullName, input.phone, input.area, nowIso, nowIso],
      );

      await tx.execute('INSERT INTO organisations (id, name, slug, created_at) VALUES ($1, $2, $3, $4)', [
        orgId,
        input.businessName,
        `${slug}-org`,
        nowIso,
      ]);

      await tx.execute(
        "INSERT INTO organisation_memberships (id, organisation_id, user_id, role, created_at) VALUES ($1, $2, $3, 'MERCHANT_OWNER', $4)",
        [crypto.randomUUID(), orgId, newUserId, nowIso],
      );

      const defaultHero =
        input.businessType === 'PHARMACY'
          ? '/images/pharm_oluyole_store.jpg'
          : input.businessType === 'RESTAURANT'
            ? '/images/rest_oriolokun_dining.jpg'
            : '/images/local_odua_botanical.jpg';

      // Newly registered businesses ALWAYS start UNVERIFIED and are hidden from public discovery
      // until verification details + premises photographs are submitted and approved by an admin.
      await tx.execute(
        `INSERT INTO businesses (
          id, organisation_id, slug, name, type, category_label, tagline, description,
          verification_status, pcn_license_ref, superintendent_pharmacist,
          area, address, landmark, latitude, longitude, phone, email, hero_image_url,
          is_featured, hours_verified, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'UNVERIFIED', $9, $10, $11, $12, $13, 7.7710, 4.5560, $14, $15, $16, FALSE, FALSE, $17, $18)`,
        [
          newBizId,
          orgId,
          slug,
          input.businessName,
          input.businessType,
          input.businessType === 'PHARMACY'
            ? 'Community Pharmacy'
            : input.businessType === 'RESTAURANT'
              ? 'Independent Kitchen'
              : 'Local Business',
          'Newly registered Osogbo business awaiting verification.',
          'Complete business verification from your dashboard to go live in public discovery.',
          input.pcnLicenseRef || null,
          input.superintendentPharmacist || null,
          input.area,
          input.address,
          input.landmark,
          input.phone,
          normalizedEmail,
          defaultHero,
          nowIso,
          nowIso,
        ],
      );

      for (let day = 0; day < 7; day++) {
        await tx.execute(
          'INSERT INTO business_hours (id, business_id, day_of_week, open_time, close_time, is_closed) VALUES ($1, $2, $3, $4, $5, FALSE)',
          [crypto.randomUUID(), newBizId, day, '08:30', '20:30'],
        );
      }

      return { userId: newUserId, bizId: newBizId };
    });

    const user = (await loadAuthUserById(userId))!;
    const token = await signAuthToken(user.id, user.role);
    setSessionCookie(req, res, token);

    await recordAuditLogSafe({
      actor: user,
      action: 'USER_REGISTERED',
      entityType: 'USER',
      entityId: user.id,
      outcome: 'SUCCESS',
      requestId: req.requestId,
      details: 'Merchant owner account registered',
    });

    await recordAuditLogSafe({
      actor: user,
      action: 'BUSINESS_REGISTERED',
      entityType: 'BUSINESS',
      entityId: bizId,
      outcome: 'SUCCESS',
      requestId: req.requestId,
      details: `Registered ${input.businessName} (${input.businessType})`,
      metadata: { businessType: input.businessType, area: input.area },
    });

    res.status(201).json({ token, user });
  }),
);

authRouter.post(
  '/login',
  authLimiter,
  asyncHandler(async (req, res) => {
    rejectIfAuthenticated(req, 'sign into a different account');
    const input = loginSchema.parse(req.body);
    const normalizedEmail = input.email.toLowerCase();
    const db = getDb();

    const row = await db.queryOne<{ id: string; password_hash: string | null; is_suspended: boolean | number }>(
      'SELECT id, password_hash, is_suspended FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
      [normalizedEmail],
    );

    if (!row || !row.password_hash || !verifyPassword(input.password, row.password_hash)) {
      emitStructuredLog('warn', 'login_failed', {
        requestId: req.requestId,
        route: '/api/auth/login',
        errorCategory: 'INVALID_CREDENTIALS',
      });
      await recordAuditLogSafe({
        actorId: row?.id || 'anonymous',
        actorEmail: normalizedEmail,
        actorRole: 'USER',
        action: 'LOGIN_FAILURE',
        entityType: 'AUTH',
        entityId: 'password_login',
        outcome: 'FAILURE',
        requestId: req.requestId,
        details: 'Invalid email or password sign-in attempt',
      });
      throw new UnauthorizedError('Invalid email or password.');
    }

    if (toBool(row.is_suspended)) {
      await recordAuditLogSafe({
        actorId: row.id,
        actorEmail: normalizedEmail,
        actorRole: 'USER',
        action: 'LOGIN_FAILURE',
        entityType: 'AUTH',
        entityId: row.id,
        outcome: 'FAILURE',
        requestId: req.requestId,
        details: 'Suspended account login blocked',
      });
      throw new ForbiddenError('This account has been suspended by Nítòsí Operations.');
    }

    const user = await loadAuthUserById(row.id);
    if (!user) throw new UnauthorizedError('Unable to load account.');
    const token = await signAuthToken(user.id, user.role);
    setSessionCookie(req, res, token);

    await recordAuditLogSafe({
      actor: user,
      action: 'LOGIN_SUCCESS',
      entityType: 'USER',
      entityId: user.id,
      outcome: 'SUCCESS',
      requestId: req.requestId,
      details: 'Password sign-in succeeded',
    });

    res.json({ token, user });
  }),
);

authRouter.get(
  '/admin/status',
  asyncHandler(async (req, res) => {
    const startedAt = Date.now();
    const db = getDb();
    const countRow = await db.queryOne<{ c: number }>("SELECT COUNT(*)::int AS c FROM users WHERE role = 'ADMIN'");
    const hasClaimedAdmin = toInt(countRow?.c ?? 0) > 0;
    const passcodeConfigured = Boolean(process.env.NITOSI_ADMIN_PASSCODE?.trim());
    const demoDataEnabled = isDemoDataEnabled();

    emitStructuredLog('info', 'admin_status_checked', {
      requestId: req.requestId,
      route: '/api/auth/admin/status',
      hasClaimedAdmin,
      passcodeConfigured,
      demoDataEnabled,
      durationMs: Date.now() - startedAt,
    });

    res.json({
      hasClaimedAdmin,
      passcodeConfigured,
      demoDataEnabled,
    });
  }),
);

const adminClaimOrLoginSchema = z.object({
  email: z.string().trim().email(),
  fullName: z.string().trim().min(2).max(100).optional(),
  password: z.string().min(1).max(128),
});

authRouter.post(
  '/admin/claim',
  authLimiter,
  asyncHandler(async (req, res) => {
    const startedAt = Date.now();
    rejectIfAuthenticated(req, 'sign into operations admin');
    const input = adminClaimOrLoginSchema.parse(req.body);
    const normalizedEmail = input.email.toLowerCase();
    const envPasscode = process.env.NITOSI_ADMIN_PASSCODE?.trim();
    const claimMode = envPasscode ? 'passcode' : 'password';

    emitStructuredLog('info', 'admin_claim_attempt', {
      requestId: req.requestId,
      route: '/api/auth/admin/claim',
      claimMode,
    });

    if (envPasscode) {
      const passBuf = Buffer.from(input.password, 'utf8');
      const envBuf = Buffer.from(envPasscode, 'utf8');
      if (passBuf.length !== envBuf.length || !crypto.timingSafeEqual(passBuf, envBuf)) {
        emitStructuredLog('warn', 'admin_claim_failed', {
          requestId: req.requestId,
          route: '/api/auth/admin/claim',
          claimMode,
          errorCategory: 'INVALID_PASSCODE',
          durationMs: Date.now() - startedAt,
        });
        await recordAuditLogSafe({
          actorEmail: normalizedEmail,
          actorRole: 'ADMIN',
          action: 'LOGIN_FAILURE',
          entityType: 'ADMIN_AUTH',
          entityId: 'passcode_claim',
          outcome: 'FAILURE',
          requestId: req.requestId,
          details: 'Invalid operations passcode attempt',
        });
        throw new UnauthorizedError('Invalid operations passcode.');
      }

      const adminId = await withTransaction(async (tx) => {
        const existingByEmail = await tx.queryOne<{ id: string; role: string; is_suspended: boolean | number }>(
          'SELECT id, role, is_suspended FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
          [normalizedEmail],
        );

        if (existingByEmail) {
          if (existingByEmail.role !== 'ADMIN') {
            throw new ConflictError(
              'This email is already registered as a customer or business account. Use a dedicated operations email not already registered as a customer or merchant.',
            );
          }
          if (toBool(existingByEmail.is_suspended)) {
            throw new ForbiddenError('This administrator account has been suspended by Nítòsí Operations.');
          }
          return existingByEmail.id;
        }

        const id = crypto.randomUUID();
        const nowIso = new Date().toISOString();
        await tx.execute(
          `INSERT INTO users (id, email, password_hash, full_name, phone, role, default_area, saved_address, created_at, updated_at)
           VALUES ($1, $2, $3, $4, '+234 800 000 0000', 'ADMIN', 'Oke-Fia', '', $5, $6)`,
          [id, normalizedEmail, hashPassword(input.password), input.fullName || 'Nítòsí Operations Lead', nowIso, nowIso],
        );
        return id;
      });

      const user = await loadAuthUserById(adminId);
      if (!user) {
        throw new ForbiddenError('This administrator account is suspended or unavailable.');
      }
      const token = await signAuthToken(user.id, user.role);
      setSessionCookie(req, res, token);
      await recordAuditLogSafe({
        actor: user,
        action: 'LOGIN_SUCCESS',
        entityType: 'ADMIN_AUTH',
        entityId: user.id,
        outcome: 'SUCCESS',
        requestId: req.requestId,
        details: 'Operations console sign-in via passcode',
      });
      emitStructuredLog('info', 'admin_claim_succeeded', {
        requestId: req.requestId,
        route: '/api/auth/admin/claim',
        claimMode,
        userId: user.id,
        durationMs: Date.now() - startedAt,
      });
      res.json({ token, user });
      return;
    }

    if (input.password.length < 8) {
      throw new UnauthorizedError('Password must be at least 8 characters.');
    }

    const userId = await withTransaction(async (tx) => {
      const adminCountRow = await tx.queryOne<{ c: number | string }>(
        "SELECT COUNT(*)::int AS c FROM users WHERE role = 'ADMIN'",
      );
      const hasAnyAdmin = toInt(adminCountRow?.c ?? 0) > 0;

      if (hasAnyAdmin) {
        const matchedAdmin = await tx.queryOne<{
          id: string;
          email: string;
          password_hash: string | null;
          is_suspended: boolean | number;
        }>(
          "SELECT id, email, password_hash, is_suspended FROM users WHERE role = 'ADMIN' AND LOWER(email) = LOWER($1) LIMIT 1",
          [normalizedEmail],
        );

        if (!matchedAdmin || !matchedAdmin.password_hash || !verifyPassword(input.password, matchedAdmin.password_hash)) {
          emitStructuredLog('warn', 'admin_claim_failed', {
            requestId: req.requestId,
            route: '/api/auth/admin/claim',
            claimMode,
            existingAdmin: true,
            errorCategory: 'INVALID_ADMIN_CREDENTIALS',
            durationMs: Date.now() - startedAt,
          });
          throw new UnauthorizedError('Operations console already claimed. Sign in with the claimed administrator credentials.');
        }
        if (toBool(matchedAdmin.is_suspended)) {
          throw new ForbiddenError('This administrator account has been suspended by Nítòsí Operations.');
        }
        return matchedAdmin.id;
      }

      const emailConflict = await tx.queryOne<{ id: string }>(
        'SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
        [normalizedEmail],
      );
      if (emailConflict) {
        throw new ConflictError('Use a dedicated operations email not already registered as a customer or merchant.');
      }

      const id = crypto.randomUUID();
      const nowIso = new Date().toISOString();
      await tx.execute(
        `INSERT INTO users (id, email, password_hash, full_name, phone, role, default_area, saved_address, created_at, updated_at)
         VALUES ($1, $2, $3, $4, '+234 800 000 0000', 'ADMIN', 'Oke-Fia', '', $5, $6)`,
        [
          id,
          normalizedEmail,
          hashPassword(input.password),
          input.fullName || 'Nítòsí Operations Administrator',
          nowIso,
          nowIso,
        ],
      );
      return id;
    });

    const user = await loadAuthUserById(userId);
    if (!user) {
      throw new ForbiddenError('This administrator account is suspended or unavailable.');
    }
    const token = await signAuthToken(user.id, user.role);
    setSessionCookie(req, res, token);
    await recordAuditLogSafe({
      actor: user,
      action: 'LOGIN_SUCCESS',
      entityType: 'ADMIN_AUTH',
      entityId: user.id,
      outcome: 'SUCCESS',
      requestId: req.requestId,
      details: 'Operations administrator sign-in succeeded',
    });
    emitStructuredLog('info', 'admin_claim_succeeded', {
      requestId: req.requestId,
      route: '/api/auth/admin/claim',
      claimMode,
      userId: user.id,
      durationMs: Date.now() - startedAt,
    });
    res.json({ token, user });
  }),
);

authRouter.get('/session', (req, res) => {
  res.json({
    authenticated: Boolean(req.authUser),
    user: req.authUser ?? null,
  });
});

authRouter.post(
  '/logout',
  asyncHandler(async (req, res) => {
    const prevUser = req.authUser;
    const prevSessionId = req.authSessionId;
    await revokeAuthSession(prevSessionId);
    clearSessionCookie(req, res);

    await recordAuditLogSafe({
      actor: prevUser ?? null,
      actorId: prevUser?.id || 'anonymous',
      actorRole: prevUser?.role || 'USER',
      action: 'LOGOUT',
      entityType: 'SESSION',
      entityId: prevSessionId || 'none',
      outcome: 'SUCCESS',
      requestId: req.requestId,
      details: 'User logged out and server session revoked',
    });

    res.json({ ok: true });
  }),
);

authRouter.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.authUser });
});

authRouter.patch(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const input = updateProfileSchema.parse(req.body);
    const db = getDb();
    await db.execute(
      `UPDATE users
       SET full_name = $1, phone = $2, default_area = $3, saved_address = $4, notify_sms = $5, notify_email = $6, updated_at = $7
       WHERE id = $8`,
      [
        input.fullName,
        input.phone,
        input.defaultArea,
        input.savedAddress,
        Boolean(input.notifySms),
        Boolean(input.notifyEmail),
        new Date().toISOString(),
        req.authUser!.id,
      ],
    );
    res.json({ user: await loadAuthUserById(req.authUser!.id) });
  }),
);

authRouter.get(
  '/notifications',
  requireAuth,
  asyncHandler(async (req, res) => {
    const db = getDb();
    const resRows = await db.query<{
      id: string;
      title: string;
      message: string;
      category: 'ENQUIRY' | 'ORDER' | 'SYSTEM';
      is_read: boolean | number;
      created_at: string;
    }>(
      'SELECT id, title, message, category, is_read, created_at FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 30',
      [req.authUser!.id],
    );

    res.json({
      notifications: resRows.rows.map((r) => ({
        id: r.id,
        title: r.title,
        message: r.message,
        category: r.category,
        isRead: toBool(r.is_read),
        createdAt: toIso(r.created_at),
      })),
    });
  }),
);

authRouter.post(
  '/notifications/read-all',
  requireAuth,
  asyncHandler(async (req, res) => {
    const db = getDb();
    await db.execute('UPDATE notifications SET is_read = TRUE WHERE user_id = $1', [req.authUser!.id]);
    res.json({ ok: true });
  }),
);

authRouter.get(
  '/support-tickets',
  requireAuth,
  asyncHandler(async (req, res) => {
    const db = getDb();
    const rowsRes = await db.query('SELECT * FROM support_tickets WHERE user_id = $1 ORDER BY created_at DESC', [
      req.authUser!.id,
    ]);
    res.json({ tickets: rowsRes.rows });
  }),
);

authRouter.post(
  '/support-tickets',
  requireAuth,
  asyncHandler(async (req, res) => {
    const input = createSupportTicketSchema.parse(req.body);
    const db = getDb();
    const id = crypto.randomUUID();
    const ref = `TKT-OSG-${crypto.randomInt(1000, 9999)}`;
    const nowIso = new Date().toISOString();

    await db.execute(
      `INSERT INTO support_tickets (id, reference_code, user_id, subject, category, description, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'OPEN', $7, $8)`,
      [id, ref, req.authUser!.id, input.subject, input.category, input.description, nowIso, nowIso],
    );

    res.status(201).json({
      ticket: {
        id,
        referenceCode: ref,
        subject: input.subject,
        category: input.category,
        description: input.description,
        status: 'OPEN',
        createdAt: nowIso,
      },
    });
  }),
);

authRouter.get('/google/status', (req, res) => {
  const diag = getGoogleOAuthDiagnostics();
  res.json({
    configured: diag.configured,
    callbackPath: '/api/auth/google/callback',
    redirectUri: getGoogleRedirectUri(req),
    missing: diag.missing,
    warnings: diag.warnings,
  });
});

authRouter.get(
  '/google/url',
  authLimiter,
  asyncHandler(async (req, res) => {
    rejectIfAuthenticated(req, 'sign in with Google');
    const returnRoute = typeof req.query.returnRoute === 'string' ? req.query.returnRoute : 'home';
    const appRedirect = typeof req.query.appRedirect === 'string' ? req.query.appRedirect : null;
    const intentId = typeof req.query.intentId === 'string' ? req.query.intentId : null;
    const flowMode = req.query.flowMode === 'redirect' ? 'redirect' : 'popup';
    const redirectUri = getGoogleRedirectUri(req);
    const data = await createGoogleAuthUrl({
      redirectUri,
      returnRoute,
      appRedirect,
      intentId,
      flowMode,
    });
    res.json(data);
  }),
);

function buildMobileAppRedirectUrl(baseUrl: string, params: Record<string, string>): string {
  const target = new URL(baseUrl);
  for (const [key, value] of Object.entries(params)) {
    target.searchParams.set(key, value);
  }
  return target.toString();
}

function renderGoogleCallbackHtml(payload: Record<string, unknown>, fallbackRelativeUrl: string): string {
  const safePayload = JSON.stringify(payload).replace(/</g, '\\u003c');
  const safeFallback = JSON.stringify(fallbackRelativeUrl).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Signing in to Nítòsí...</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; background: #EDE9DF; color: #22221F; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 24px; text-align: center; }
      .card { max-width: 380px; border: 1px solid rgba(34,34,31,.2); background: #F5F2EA; padding: 24px; }
    </style>
  </head>
  <body>
    <div class="card">
      <p>Completing Google sign-in for Nítòsí...</p>
    </div>
    <script>
      (function () {
        var data = ${safePayload};
        var fallbackUrl = ${safeFallback};
        var targetOrigin = window.location.origin;
        if (window.opener && !window.opener.closed) {
          try {
            window.opener.postMessage(data, targetOrigin);
            window.close();
            return;
          } catch (e) {}
        }
        window.location.replace(fallbackUrl);
      })();
    </script>
  </body>
</html>`;
}

authRouter.get(
  ['/google/callback', '/google/callback/'],
  asyncHandler(async (req, res) => {
    const outcome = await handleGoogleCallback(
      {
        code: typeof req.query.code === 'string' ? req.query.code : undefined,
        state: typeof req.query.state === 'string' ? req.query.state : undefined,
        error: typeof req.query.error === 'string' ? req.query.error : undefined,
      },
      { requestId: req.requestId },
    );

    if (outcome.status === 'SUCCESS') {
      if (outcome.appRedirectUrl) {
        res.redirect(
          302,
          buildMobileAppRedirectUrl(outcome.appRedirectUrl, {
            google_auth_code: outcome.handoffCode,
            ...(outcome.intentId ? { intent: outcome.intentId } : {}),
          }),
        );
        return;
      }
      const qs = new URLSearchParams({
        google_auth_code: outcome.handoffCode,
        view: outcome.returnRoute,
      });
      if (outcome.intentId) qs.set('intent', outcome.intentId);
      res
        .status(200)
        .type('html')
        .send(
          renderGoogleCallbackHtml(
            {
              type: 'NITOSI_GOOGLE_AUTH_SUCCESS',
              code: outcome.handoffCode,
              intentId: outcome.intentId,
              returnRoute: outcome.returnRoute,
            },
            `/?${qs.toString()}`,
          ),
        );
      return;
    }

    if (outcome.status === 'CANCELLED') {
      if (outcome.appRedirectUrl) {
        res.redirect(
          302,
          buildMobileAppRedirectUrl(outcome.appRedirectUrl, {
            google_auth_cancelled: '1',
            ...(outcome.intentId ? { intent: outcome.intentId } : {}),
          }),
        );
        return;
      }
      const qs = new URLSearchParams({
        google_auth_cancelled: '1',
        view: outcome.returnRoute,
      });
      if (outcome.intentId) qs.set('intent', outcome.intentId);
      res
        .status(200)
        .type('html')
        .send(
          renderGoogleCallbackHtml(
            {
              type: 'NITOSI_GOOGLE_AUTH_CANCELLED',
              intentId: outcome.intentId,
              returnRoute: outcome.returnRoute,
              message: outcome.message,
            },
            `/?${qs.toString()}`,
          ),
        );
      return;
    }

    if (outcome.appRedirectUrl) {
      res.redirect(
        302,
        buildMobileAppRedirectUrl(outcome.appRedirectUrl, {
          google_auth_error: outcome.message,
          ...(outcome.intentId ? { intent: outcome.intentId } : {}),
        }),
      );
      return;
    }

    const qs = new URLSearchParams({
      google_auth_error: outcome.message,
      view: outcome.returnRoute,
    });
    if (outcome.intentId) qs.set('intent', outcome.intentId);
    res
      .status(200)
      .type('html')
      .send(
        renderGoogleCallbackHtml(
          {
            type: 'NITOSI_GOOGLE_AUTH_ERROR',
            intentId: outcome.intentId,
            returnRoute: outcome.returnRoute,
            message: outcome.message,
          },
          `/?${qs.toString()}`,
        ),
      );
  }),
);

const exchangeSchema = z.object({
  code: z.string().trim().min(4).max(4096),
});

authRouter.post(
  '/google/exchange',
  authLimiter,
  asyncHandler(async (req, res) => {
    rejectIfAuthenticated(req, 'complete another Google sign-in');
    const { code } = exchangeSchema.parse(req.body);
    const result = await exchangeGoogleHandoff(code, req.requestId);
    setSessionCookie(req, res, result.token);
    res.json(result);
  }),
);
