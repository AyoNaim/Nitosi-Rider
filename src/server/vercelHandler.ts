import 'dotenv/config';
import type { Request, Response } from 'express';
import { EnvConfigurationError, isProductionLikeRuntime, validateServerEnv } from './config/env';
import { ensureOptionalPostGisSpatialIndex, runMigrations } from './db/migrations';
import { seedInitialData } from './db/seed';
import { isDatabaseConnectivityError } from './middleware/errorHandler';
import { emitStructuredLog, getRequestId } from './middleware/requestLogger';
import { logGoogleOAuthStartupDiagnostics } from './services/googleAuthService';
import { createApiApp } from './app';

type ApiApp = ReturnType<typeof createApiApp>;

let appPromise: Promise<ApiApp> | null = null;

async function initializeServerlessApp(): Promise<ApiApp> {
  validateServerEnv({
    requireDatabase: isProductionLikeRuntime() || Boolean(process.env.DATABASE_URL?.trim()),
  });
  await runMigrations();
  await ensureOptionalPostGisSpatialIndex();
  await seedInitialData();
  logGoogleOAuthStartupDiagnostics();
  // Note: Do NOT start setInterval background schedulers in serverless functions.
  return createApiApp();
}

export function resetVercelAppCacheForTest(): void {
  appPromise = null;
}

async function getInitializedApp(): Promise<ApiApp> {
  if (!appPromise) {
    appPromise = initializeServerlessApp().catch((err) => {
      appPromise = null;
      throw err;
    });
  }
  return appPromise;
}

export default async function handler(req: Request, res: Response) {
  const requestId = getRequestId(req);
  if (!res.headersSent) {
    res.setHeader('X-Request-Id', requestId);
  }

  try {
    const app = await getInitializedApp();
    return app(req, res);
  } catch (err) {
    const isConfigErr = err instanceof EnvConfigurationError;
    const isDbErr = isDatabaseConnectivityError(err);
    const statusCode = isDbErr ? 503 : 500;
    const errorCode = isConfigErr
      ? err.code
      : isDbErr
        ? 'DATABASE_UNAVAILABLE'
        : 'INTERNAL_SERVER_ERROR';

    emitStructuredLog('error', 'vercel_handler_init_failed', {
      requestId,
      route: req.url,
      errorCategory: errorCode,
      message: err instanceof Error ? err.message : String(err),
    });

    if (!res.headersSent) {
      res.status(statusCode).json({
        error: {
          code: errorCode,
          message: isConfigErr
            ? err.message
            : isDbErr
              ? 'Database temporarily unavailable. Please try again shortly.'
              : 'Service temporarily unavailable. Please try again.',
          requestId,
        },
      });
    }
  }
}
