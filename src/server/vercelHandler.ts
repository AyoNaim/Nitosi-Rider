import 'dotenv/config';
import type { Request, Response } from 'express';
import { getDemoDataConfig } from './config/demoConfig';
import { EnvConfigurationError, getAppEnvironment, isProductionLikeRuntime, validateServerEnv } from './config/env';
import { ensureOptionalPostGisSpatialIndex, MigrationExecutionError, runMigrations } from './db/migrations';
import {
  extractSafeErrorCode,
  extractSafeSchemaErrorHint,
  isDatabaseConnectivityError,
} from './middleware/errorHandler';
import { emitStructuredLog, getRequestId } from './middleware/requestLogger';
import { logGoogleOAuthStartupDiagnostics } from './services/googleAuthService';
import { createApiApp } from './app';

type ApiApp = ReturnType<typeof createApiApp>;
type ServerlessStage = 'env_validation' | 'migrations' | 'postgis_check' | 'app_init' | 'request_dispatch';

class StageError extends Error {
  readonly stage: ServerlessStage;
  readonly causeErr: unknown;

  constructor(stage: ServerlessStage, causeErr: unknown) {
    super(causeErr instanceof Error ? causeErr.message : String(causeErr));
    this.stage = stage;
    this.causeErr = causeErr;
  }
}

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

  try {
    validateServerEnv({
      requireDatabase: isProductionLikeRuntime() || Boolean(process.env.DATABASE_URL?.trim()),
    });
  } catch (err) {
    throw new StageError('env_validation', err);
  }

  try {
    await runMigrations();
  } catch (err) {
    throw new StageError('migrations', err);
  }

  try {
    await ensureOptionalPostGisSpatialIndex();
  } catch (err) {
    throw new StageError('postgis_check', err);
  }

  let app: ApiApp;
  try {
    logGoogleOAuthStartupDiagnostics();
    // Note: Do NOT auto-seed demo/sample records or start setInterval schedulers in serverless functions.
    app = createApiApp();
  } catch (err) {
    throw new StageError('app_init', err);
  }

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
    try {
      await dispatchExpressRequest(app, req, res);
    } catch (dispatchErr) {
      throw new StageError('request_dispatch', dispatchErr);
    }
  } catch (caught) {
    const stage: ServerlessStage = caught instanceof StageError ? caught.stage : 'request_dispatch';
    const rootErr = caught instanceof StageError ? caught.causeErr : caught;

    const isConfigErr = rootErr instanceof EnvConfigurationError;
    const isDbErr = isDatabaseConnectivityError(rootErr);
    const reasonCode = extractSafeErrorCode(rootErr);
    const migrationId = rootErr instanceof MigrationExecutionError ? rootErr.migrationId : undefined;
    const schemaHint = extractSafeSchemaErrorHint(rootErr);
    const statusCode = isDbErr ? 503 : 500;
    const errorCode = isConfigErr
      ? rootErr.code
      : isDbErr
        ? 'DATABASE_UNAVAILABLE'
        : 'INTERNAL_SERVER_ERROR';

    emitStructuredLog('error', 'vercel_handler_failed', {
      requestId,
      stage,
      route: req.url,
      method: req.method,
      errorCategory: errorCode,
      reasonCode,
      ...(migrationId ? { migrationId } : {}),
      ...(schemaHint ? { schemaHint } : {}),
      durationMs: Date.now() - startedAt,
      message: rootErr instanceof Error ? rootErr.message : String(rootErr),
    });

    if (!res.headersSent) {
      res.status(statusCode).json({
        error: {
          code: errorCode,
          stage,
          ...(reasonCode ? { reasonCode } : {}),
          ...(migrationId ? { migrationId } : {}),
          ...(schemaHint ? { schemaHint } : {}),
          message: isConfigErr
            ? rootErr.message
            : isDbErr
              ? 'Database temporarily unavailable. Please try again shortly.'
              : `Service temporarily unavailable during ${stage}${reasonCode ? ` (${reasonCode})` : ''}. Please try again.`,
          requestId,
        },
      });
    }
  }
}
