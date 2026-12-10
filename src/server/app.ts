import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getAllowedCorsOrigins, isServerlessRuntime } from './config/env';
import { attachOptionalAuth, requireAuth } from './middleware/auth';
import { asyncHandler, errorHandler, ForbiddenError, UnauthorizedError } from './middleware/errorHandler';
import { requestLogger } from './middleware/requestLogger';
import { getAuthorizedVerificationPhoto } from './services/verificationService';
import { authRouter } from './routes/authRoutes';
import { publicRouter } from './routes/publicRoutes';
import { enquiryRouter } from './routes/enquiryRoutes';
import { orderRouter } from './routes/orderRoutes';
import { paymentRouter } from './routes/paymentRoutes';
import { merchantRouter } from './routes/merchantRoutes';
import { adminRouter } from './routes/adminRoutes';
import { seoRouter } from './routes/seoRoutes';
import { purchaseIntentRouter } from './routes/purchaseIntentRoutes';
import { ussdRouter } from './routes/ussdRoutes';
import { riderRouter } from './routes/riderRoutes';
import { mountBetterAuthBridge } from './services/betterAuthBridge';
import { canSubscribeToChannel, registerSseClient, type RealtimeChannel } from './services/realtimeService';
import { runPendingBackgroundJobs } from './services/jobScheduler';
import { getDb } from './db/client';

function isAllowedOrigin(origin: string, req: express.Request, configuredOrigins: Set<string>): boolean {
  try {
    const parsedOrigin = new URL(origin);
    if (configuredOrigins.has(parsedOrigin.origin)) {
      return true;
    }
    const requestHost = (
      (typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host'].split(',')[0]?.trim()
        : null) ||
      req.get('host') ||
      ''
    ).toLowerCase();
    if (requestHost && parsedOrigin.host.toLowerCase() === requestHost) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function createApiApp() {
  const app = express();
  app.set('trust proxy', 1);

  const allowedOrigins = new Set(getAllowedCorsOrigins());

  app.use(requestLogger);

  app.use((req, res, next) => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (origin) {
      res.setHeader('Vary', 'Origin');
      if (isAllowedOrigin(origin, req, allowedOrigins)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Content-Type, Authorization, X-Requested-With, X-Request-Id, X-Correlation-Id, X-Admin-Passcode, X-Filename, X-Upload-Idempotency-Key',
        );
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
      } else if (req.method === 'OPTIONS') {
        res.status(403).end();
        return;
      }
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  const defaultJsonParser = express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
      (req as unknown as { rawBody?: string }).rawBody = buf.toString('utf8');
    },
  });

  app.use((req, res, next) => {
    if (req.method === 'POST' && req.path === '/api/rider/verification/vehicle-photo') {
      next();
      return;
    }
    defaultJsonParser(req, res, next);
  });

  // Basic security headers appropriate for iframe preview and production hosting
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use('/api', attachOptionalAuth);

  // Mount Better Auth + shared PostgreSQL / Google OAuth session bridge
  mountBetterAuthBridge(app);

  // SEO endpoints
  app.use('/', seoRouter);

  // Domain API routes
  app.use('/api/auth', authRouter);
  app.use('/api', publicRouter);
  app.use('/api/enquiries', enquiryRouter);
  app.use('/api/orders', orderRouter);
  app.use('/api/payments', paymentRouter);
  app.use('/api/merchant', merchantRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/rider', riderRouter);
  app.use('/api/purchase-intents', purchaseIntentRouter);
  app.use('/api/ussd', ussdRouter);

  // Vercel Cron / Ops Dispatch & Expiry Sweep endpoint
  app.get(
    '/api/cron/dispatch-tick',
    asyncHandler(async (req, res) => {
      const cronSecret = process.env.CRON_SECRET?.trim() || '';
      const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
      const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

      let hasValidCronSecret = false;
      if (cronSecret && bearerToken) {
        const expected = Buffer.from(cronSecret, 'utf8');
        const provided = Buffer.from(bearerToken, 'utf8');
        hasValidCronSecret = expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
      }

      if (!hasValidCronSecret) {
        if (req.authUser) {
          if (req.authUser.role !== 'ADMIN') {
            throw new ForbiddenError('Admin role or valid CRON_SECRET required.');
          }
        } else {
          throw new UnauthorizedError('Valid CRON_SECRET bearer token or ADMIN session is required.');
        }
      }

      const summary = await runPendingBackgroundJobs();
      res.json({
        ok: true,
        ...summary,
        executedAt: new Date().toISOString(),
      });
    }),
  );

  // Authenticated Server-Sent Events stream for real-time dispatch, rider offers, & live tracking
  app.get(
    '/api/realtime/stream',
    requireAuth,
    asyncHandler(async (req, res) => {
      const user = req.authUser!;
      const rawChannels =
        typeof req.query.channels === 'string'
          ? req.query.channels
          : typeof req.query.channel === 'string'
            ? req.query.channel
            : '';
      const requested = rawChannels
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean);

      if (requested.length === 0) {
        if (user.role === 'ADMIN') requested.push('ops:dispatch');
        else if (user.role === 'RIDER') {
          const r = await getDb().queryOne<{ id: string }>(
            'SELECT id FROM rider_profiles WHERE user_id = $1 LIMIT 1',
            [user.id],
          );
          if (r) requested.push(`rider:${r.id}`);
        }
      }

      const authorized = new Set<RealtimeChannel>();
      for (const ch of requested) {
        if (await canSubscribeToChannel(user, ch)) {
          authorized.add(ch as RealtimeChannel);
        }
      }

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');

      if (isServerlessRuntime()) {
        res.flushHeaders?.();
        res.write(
          `event: connected\ndata: ${JSON.stringify({
            mode: 'serverless_poll',
            pollIntervalMs: 4000,
            subscribedChannels: Array.from(authorized),
          })}\n\n`,
        );
        res.end();
        return;
      }

      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const unregister = registerSseClient({
        id: `${user.id}:${Date.now()}`,
        channels: authorized,
        res,
      });

      res.write(
        `event: connected\ndata: ${JSON.stringify({
          mode: 'sse',
          subscribedChannels: Array.from(authorized),
        })}\n\n`,
      );

      const keepalive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(keepalive);
          unregister();
        }
      }, 25_000);

      req.on('close', () => {
        clearInterval(keepalive);
        unregister();
      });
    }),
  );

  // Private verification photographs: strictly authenticated (Admin OR owning business tenant)
  app.get(
    '/api/verification-photos/:id',
    requireAuth,
    asyncHandler(async (req, res) => {
      const file = await getAuthorizedVerificationPhoto(req.authUser!, String(req.params.id));
      res.setHeader('Content-Type', file.mimeType);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Disposition', `inline; filename="${file.filename.replace(/"/g, '')}"`);
      res.send(file.buffer);
    }),
  );

  // Serve manifest cleanly (supports local disk & Vercel bundled lambdas)
  app.get('/manifest.webmanifest', (_req, res) => {
    const candidates = [
      path.resolve(process.cwd(), 'public/manifest.webmanifest'),
      path.resolve(process.cwd(), 'dist/manifest.webmanifest'),
    ];
    for (const filePath of candidates) {
      if (fs.existsSync(filePath)) {
        res.sendFile(filePath);
        return;
      }
    }
    res.type('application/manifest+json').json({
      name: 'Nítòsí — Osogbo Delivery & Emergency Dispatch',
      short_name: 'Nítòsí Ops',
      start_url: '/',
      display: 'standalone',
      background_color: '#EDE9DF',
      theme_color: '#B86B49',
      icons: [
        {
          src: '/favicon.svg',
          sizes: 'any',
          type: 'image/svg+xml',
        },
      ],
    });
  });

  app.use(errorHandler);
  return app;
}
