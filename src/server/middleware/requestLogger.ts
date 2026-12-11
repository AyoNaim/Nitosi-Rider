import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { getAppEnvironment } from '../config/env';

declare global {
  namespace Express {
    interface Request {
      requestId?: string;
    }
  }
}

const SENSITIVE_KEY_PATTERN =
  /^(password|passwordhash|password_hash|token|session|secret|code|code_verifier|codeverifier|authorization|cookie|set-cookie|flw_secret_key|paystack_secret_key|google_client_secret|database_url|direct_database_url|apikey|api_key)$/i;

export function sanitizeLogValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (/^Bearer\s+/i.test(value)) return 'Bearer [REDACTED]';
    if (value.length > 500) return `${value.slice(0, 200)}...[REDACTED_LEN_${value.length}]`;
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeLogValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeLogValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export type LogLevel = 'info' | 'warn' | 'error';

type DiagnosticLogSink = (
  level: LogLevel,
  event: string,
  entryFields: Record<string, unknown>,
) => void;

let diagnosticLogSink: DiagnosticLogSink | null = null;

export function registerDiagnosticLogSink(sink: DiagnosticLogSink): void {
  diagnosticLogSink = sink;
}

export function emitStructuredLog(
  level: LogLevel,
  event: string,
  fields: Record<string, unknown>,
): void {
  const sanitizedFields = (sanitizeLogValue(fields) as Record<string, unknown>) || {};
  const entry = {
    level,
    event,
    timestamp: new Date().toISOString(),
    environment: getAppEnvironment(),
    ...sanitizedFields,
  };
  const serialized = JSON.stringify(entry);
  if (level === 'error') {
    console.error(serialized);
  } else if (level === 'warn') {
    console.warn(serialized);
  } else if (process.env.NODE_ENV !== 'test' || process.env.NITOSI_LOG_IN_TEST === 'true') {
    console.log(serialized);
  }

  if (diagnosticLogSink) {
    try {
      diagnosticLogSink(level, event, sanitizedFields);
    } catch {
      // Telemetry sink must never interrupt primary logging
    }
  }
}

export function deriveErrorCategory(statusCode: number, code?: string): string | undefined {
  if (statusCode < 400) return undefined;
  if (code) return code;
  if (statusCode === 401 || statusCode === 403) return 'AUTH_OR_ACCESS_DENIED';
  if (statusCode === 404) return 'NOT_FOUND';
  if (statusCode === 409) return 'CONFLICT';
  if (statusCode === 429) return 'RATE_LIMITED';
  if (statusCode >= 500) return 'SERVER_ERROR';
  return 'CLIENT_ERROR';
}

export function getRequestId(req?: Request): string {
  if (req?.requestId) return req.requestId;
  const headerVal = req?.headers['x-request-id'];
  if (typeof headerVal === 'string' && /^[a-zA-Z0-9._-]{8,64}$/.test(headerVal.trim())) {
    return headerVal.trim();
  }
  return crypto.randomUUID();
}

export function shouldLogRequest(routePath: string, statusCode: number): boolean {
  if (statusCode >= 400) return true;
  return routePath === '/api' || routePath.startsWith('/api/');
}

export function requestLogger(req: Request, res: Response, next: NextFunction): void {
  const startNs = process.hrtime.bigint();
  const requestId = getRequestId(req);
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
    const statusCode = res.statusCode;
    const routePath = req.route?.path ? `${req.baseUrl || ''}${req.route.path}` : req.path;

    if (!shouldLogRequest(routePath, statusCode)) {
      return;
    }

    const errorCode = res.locals?.errorCode as string | undefined;
    const errorCategory = deriveErrorCategory(statusCode, errorCode);

    const level: LogLevel = statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info';
    emitStructuredLog(level, 'http_request', {
      requestId,
      method: req.method,
      route: routePath,
      statusCode,
      durationMs: Math.round(durationMs * 100) / 100,
      errorCategory,
      userId: (req as unknown as { authUser?: { id?: string } }).authUser?.id,
      sessionId: (req as unknown as { authSessionId?: string }).authSessionId,
      correlationId: (req.headers['x-correlation-id'] as string | undefined) || requestId,
    });
  });

  next();
}
