import 'dotenv/config';
import type { Request, Response } from 'express';
import { getDemoDataConfig } from './config/demoConfig';
import { EnvConfigurationError, getAppEnvironment, isProductionLikeRuntime, validateServerEnv } from './config/env';
import { ensureOptionalPostGisSpatialIndex, runMigrations } from './db/migrations';
import { isDatabaseConnectivityError } from './middleware/errorHandler';
import { emitStructuredLog, getRequestId } from './middleware/requestLogger';
import { logGoogleOAuthStartupDiagnostics } from './services/googleAuthService';
import { createApiApp } from './app';

type ApiApp = ReturnType<typeof createApiApp>;

let appPromise: Promise<ApiApp> | null = null;

async function initializeServerlessApp(): Promise<ApiApp> {
  const startedAt = Date.now();
  const demoConfig = getDemoDataConfig();
  const env = getAppEnvironment();

  emitStructuredLog('info', 'vercel_cold_start_start', {
    environment: env,
    demoDataEnabled: demoConfig.enabled,
    hasDatabaseUrl: Boolean(process.env.DATABASE_URL?.trim()),
    hasDirectDatabaseUrl: Boolean(process.env.DIRECT_DATABASE_URL?.trim()),
    hasSessionSecret: Boolean(process.env.SESSION_SECRET?.trim()),
  });

  validateServerEnv({
    requireDatabase: isProductionLikeRuntime() || Boolean(process.env.DATABASE_URL?.trim()),
  });
  await runMigrations();
  await ensureOptionalPostGisSpatialIndex();
  logGoogleOAuthStartupDiagnostics();
  // Note: Do NOT auto-seed demo/sample records or start setInterval schedulers in serverless functions.
  const app = createApiApp();

  emitStructuredLog('info', 'vercel_cold_start_ready', {
    environment: env,
    demoDataEnabled: demoConfig.enabled,
    durationMs: Date.now() - startedAt,
  });

  return app;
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

function dispatchExpressRequest(app: ApiApp, req: Request, res: Response): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      res.removeListener('finish', finish);
      res.removeListener('close', finish);
      res.removeListener('error', onError);
      resolve();
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      res.removeListener('finish', finish);
      res.removeListener('close', finish);
      res.removeListener('error', onError);
      reject(err);
    };

    res.once('finish', finish);
    res.once('close', finish);
    res.once('error', onError);

    try {
      app(req, res, (err?: unknown) => {
        if (err) {
          onError(err instanceof Error ? err : new Error(String(err)));
        } else if (!res.writableEnded) {
          finish();
        }
      });
    } catch (syncErr) {
      onError(syncErr instanceof Error ? syncErr : new Error(String(syncErr)));
    }
  });
}

export default async function handler(req: Request, res: Response) {
  const startedAt = Date.now();
  const requestId = getRequestId(req);
  if (!res.headersSent) {
    res.setHeader('X-Request-Id', requestId);
  }

  try {
    const app = await getInitializedApp();
    await dispatchExpressRequest(app, req, res);
  } catch (err) {
    const isConfigErr = err instanceof EnvConfigurationError;
    const isDbErr = isDatabaseConnectivityError(err);
    const statusCode = isDbErr ? 503 : 500;
    const errorCode = isConfigErr
      ? err.code
      : isDbErr
        ? 'DATABASE_UNAVAILABLE'
        : 'INTERNAL_SERVER_ERROR';

    emitStructuredLog('error', 'vercel_handler_failed', {
      requestId,
      route: req.url,
      method: req.method,
      errorCategory: errorCode,
      durationMs: Date.now() - startedAt,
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
