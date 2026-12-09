import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { emitStructuredLog, getRequestId } from './requestLogger';

export class AppError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required.') {
    super(401, 'UNAUTHORIZED', message);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Forbidden.') {
    super(403, 'FORBIDDEN', message);
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found.') {
    super(404, 'NOT_FOUND', message);
  }
}

export class ConflictError extends AppError {
  constructor(message = 'Action violates current workflow state.') {
    super(409, 'CONFLICT', message);
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(code = 'SERVICE_UNAVAILABLE', message = 'Service temporarily unavailable. Please try again.') {
    super(503, code, message);
  }
}

export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown> | unknown,
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function extractSafeErrorCode(err: unknown, depth = 0): string | undefined {
  if (!err || typeof err !== 'object' || depth > 4) return undefined;
  const e = err as { code?: unknown; cause?: unknown; causeErr?: unknown; errors?: unknown[] };
  if (typeof e.code === 'string' && e.code.trim()) {
    return e.code.trim();
  }
  if (Array.isArray(e.errors)) {
    for (const inner of e.errors) {
      const code = extractSafeErrorCode(inner, depth + 1);
      if (code) return code;
    }
  }
  if (e.cause) {
    const code = extractSafeErrorCode(e.cause, depth + 1);
    if (code) return code;
  }
  if (e.causeErr) {
    const code = extractSafeErrorCode(e.causeErr, depth + 1);
    if (code) return code;
  }
  return undefined;
}

export function extractSafeSchemaErrorHint(err: unknown, depth = 0): string | undefined {
  if (!err || typeof err !== 'object' || depth > 4) return undefined;
  const e = err as {
    schemaHint?: unknown;
    message?: unknown;
    cause?: unknown;
    causeErr?: unknown;
    errors?: unknown[];
  };
  if (typeof e.schemaHint === 'string' && e.schemaHint.trim()) {
    return e.schemaHint.trim();
  }
  if (typeof e.message === 'string') {
    const match = e.message.match(
      /(?:column\s+"?[a-zA-Z0-9_.]+"?(?:\s+of\s+relation\s+"?[a-zA-Z0-9_.]+"?)?\s+does\s+not\s+exist|relation\s+"?[a-zA-Z0-9_.]+"?\s+does\s+not\s+exist)/i,
    );
    if (match) {
      return match[0];
    }
  }
  if (e.causeErr) {
    const hint = extractSafeSchemaErrorHint(e.causeErr, depth + 1);
    if (hint) return hint;
  }
  if (e.cause) {
    const hint = extractSafeSchemaErrorHint(e.cause, depth + 1);
    if (hint) return hint;
  }
  if (Array.isArray(e.errors)) {
    for (const inner of e.errors) {
      const hint = extractSafeSchemaErrorHint(inner, depth + 1);
      if (hint) return hint;
    }
  }
  return undefined;
}

export function isDatabaseConnectivityError(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== 'object' || depth > 4) return false;
  const e = err as { code?: string; message?: string; errors?: unknown[]; cause?: unknown; causeErr?: unknown };
  const pgConnectivityCodes = new Set([
    'ECONNREFUSED',
    'ENOTFOUND',
    'ENETUNREACH',
    'EAI_AGAIN',
    'ETIMEDOUT',
    'ECONNRESET',
    'EHOSTUNREACH',
    'EPIPE',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'CERT_HAS_EXPIRED',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'ERR_SSL_WRONG_VERSION_NUMBER',
    '08000',
    '08001',
    '08003',
    '08004',
    '08006',
    '57P01',
    '57P02',
    '57P03',
    '53300',
  ]);
  if (e.code && pgConnectivityCodes.has(e.code)) return true;

  if (Array.isArray(e.errors) && e.errors.some((inner) => isDatabaseConnectivityError(inner, depth + 1))) {
    return true;
  }
  if (e.cause && isDatabaseConnectivityError(e.cause, depth + 1)) {
    return true;
  }
  if (e.causeErr && isDatabaseConnectivityError(e.causeErr, depth + 1)) {
    return true;
  }

  const msg = String(e.message || '').toLowerCase();
  return (
    msg.includes('connection terminated') ||
    msg.includes('timeout exceeded when trying to connect') ||
    msg.includes('connect econnrefused') ||
    msg.includes('connect enetunreach') ||
    msg.includes('getaddrinfo') ||
    msg.includes('the database system is starting up') ||
    msg.includes('maxclientsinsessionmode') ||
    msg.includes('remaining connection slots are reserved') ||
    msg.includes('too many clients already') ||
    msg.includes('self-signed certificate')
  );
}

export function logObservedError(context: string, err: unknown, requestId?: string): void {
  emitStructuredLog('error', 'observed_error', {
    requestId,
    context,
    errorCategory: err instanceof AppError ? err.code : 'UNHANDLED_ERROR',
    message: err instanceof Error ? err.message : String(err),
    stack: process.env.NODE_ENV !== 'production' && err instanceof Error ? err.stack : undefined,
  });
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  const requestId = getRequestId(req);

  if (err instanceof ZodError) {
    res.locals.errorCode = 'VALIDATION_ERROR';
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: err.issues[0]?.message || 'Invalid request input.',
        requestId,
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
    return;
  }

  if (err instanceof AppError) {
    res.locals.errorCode = err.code;
    if (err.statusCode >= 500) {
      logObservedError(`${req.method} ${req.path}`, err, requestId);
    }
    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        requestId,
      },
    });
    return;
  }

  if (isDatabaseConnectivityError(err)) {
    res.locals.errorCode = 'DATABASE_UNAVAILABLE';
    logObservedError(`${req.method} ${req.path}`, err, requestId);
    res.status(503).json({
      error: {
        code: 'DATABASE_UNAVAILABLE',
        message: 'Temporary database connectivity issue. Please try again shortly.',
        requestId,
      },
    });
    return;
  }

  if (err && typeof err === 'object' && (err as { code?: string }).code === '23505') {
    res.locals.errorCode = 'CONFLICT';
    res.status(409).json({
      error: {
        code: 'CONFLICT',
        message: 'A record with this identifier or email already exists.',
        requestId,
      },
    });
    return;
  }

  res.locals.errorCode = 'INTERNAL_ERROR';
  logObservedError(`${req.method} ${req.path}`, err, requestId);
  res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred while processing your request.',
      requestId,
    },
  });
}
