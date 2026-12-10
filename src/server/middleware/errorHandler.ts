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

export interface PgErrorDetails {
  code?: string;
  constraint?: string;
  table?: string;
  column?: string;
}

export function extractPgErrorDetails(err: unknown, depth = 0): PgErrorDetails {
  if (!err || typeof err !== 'object' || depth > 4) return {};
  const e = err as {
    code?: unknown;
    constraint?: unknown;
    table?: unknown;
    column?: unknown;
    cause?: unknown;
    causeErr?: unknown;
    errors?: unknown[];
  };
  if (typeof e.code === 'string' && e.code.trim()) {
    return {
      code: e.code.trim(),
      constraint: typeof e.constraint === 'string' ? e.constraint : undefined,
      table: typeof e.table === 'string' ? e.table : undefined,
      column: typeof e.column === 'string' ? e.column : undefined,
    };
  }
  if (Array.isArray(e.errors)) {
    for (const inner of e.errors) {
      const found = extractPgErrorDetails(inner, depth + 1);
      if (found.code) return found;
    }
  }
  if (e.cause) {
    const found = extractPgErrorDetails(e.cause, depth + 1);
    if (found.code) return found;
  }
  if (e.causeErr) {
    const found = extractPgErrorDetails(e.causeErr, depth + 1);
    if (found.code) return found;
  }
  return {};
}

interface ClassifiedBodyParserError {
  statusCode: number;
  code: string;
  message: string;
}

function classifyBodyParserError(err: unknown, routePath: string): ClassifiedBodyParserError | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as {
    type?: unknown;
    status?: unknown;
    statusCode?: unknown;
    name?: unknown;
  };
  const type = typeof e.type === 'string' ? e.type : '';
  const rawStatus =
    typeof e.statusCode === 'number'
      ? e.statusCode
      : typeof e.status === 'number'
        ? e.status
        : undefined;
  const isVerificationUpload =
    routePath.includes('vehicle-photo') || routePath.includes('verification');

  if (type === 'entity.too.large' || rawStatus === 413 || e.name === 'PayloadTooLargeError') {
    return {
      statusCode: 413,
      code: isVerificationUpload ? 'FILE_TOO_LARGE' : 'PAYLOAD_TOO_LARGE',
      message: isVerificationUpload
        ? 'Photograph exceeds the maximum allowed upload limit. Please compress or choose a smaller image.'
        : 'Request payload exceeds the maximum allowed size.',
    };
  }
  if (type === 'entity.parse.failed' || (err instanceof SyntaxError && 'body' in e)) {
    return {
      statusCode: 400,
      code: 'INVALID_JSON',
      message: 'Malformed JSON in request body.',
    };
  }
  if (type === 'request.aborted') {
    return {
      statusCode: 400,
      code: 'REQUEST_ABORTED',
      message: 'The upload or request was interrupted before completion. Please try again.',
    };
  }
  if (type === 'encoding.unsupported' || type === 'charset.unsupported' || rawStatus === 415) {
    return {
      statusCode: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      message: 'Unsupported request content encoding.',
    };
  }
  if (typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus < 500) {
    return {
      statusCode: rawStatus,
      code: 'BAD_REQUEST',
      message: 'The request could not be processed. Check your input and try again.',
    };
  }
  return null;
}

interface ClassifiedPgError {
  statusCode: number;
  code: string;
  message: string;
}

function classifyPostgresError(pg: PgErrorDetails): ClassifiedPgError | null {
  switch (pg.code) {
    case '23505': {
      const mentionsEmail = Boolean(pg.constraint && pg.constraint.toLowerCase().includes('email'));
      return {
        statusCode: 409,
        code: 'CONFLICT',
        message: mentionsEmail
          ? 'An account with this email address already exists.'
          : 'A record with this identifier or email already exists.',
      };
    }
    case '23502':
      return {
        statusCode: 400,
        code: 'DATABASE_CONSTRAINT_ERROR',
        message: 'A required application field is missing. Check your details and try again.',
      };
    case '23503':
      return {
        statusCode: 409,
        code: 'DATABASE_REFERENCE_ERROR',
        message: 'Referenced account or verification record could not be linked.',
      };
    case '23514':
    case '22P02':
    case '22001':
    case '22003':
      return {
        statusCode: 400,
        code: 'DATABASE_CONSTRAINT_ERROR',
        message: 'Submitted application details did not match accepted field formats or limits.',
      };
    case '42703':
    case '42P01':
    case '42883':
      return {
        statusCode: 503,
        code: 'SCHEMA_NOT_READY',
        message: 'Service database schema is updating. Please try again shortly.',
      };
    case '40001':
    case '40P01':
      return {
        statusCode: 409,
        code: 'CONCURRENT_MODIFICATION',
        message: 'Another update occurred simultaneously. Please retry your submission.',
      };
    default:
      return null;
  }
}

export interface ObservedErrorMeta {
  failureStage?: string;
  userId?: string;
  riderId?: string;
  errorCategory?: string;
  durationMs?: number;
}

export function logObservedError(
  context: string,
  err: unknown,
  requestId?: string,
  meta?: ObservedErrorMeta,
): void {
  const pg = extractPgErrorDetails(err);
  const stage =
    meta?.failureStage ??
    (err && typeof err === 'object' && 'failureStage' in err && typeof (err as { failureStage?: unknown }).failureStage === 'string'
      ? (err as { failureStage: string }).failureStage
      : undefined);

  emitStructuredLog('error', 'observed_error', {
    requestId,
    context,
    ...(stage ? { failureStage: stage } : {}),
    ...(meta?.userId ? { userId: meta.userId } : {}),
    ...(meta?.riderId ? { riderId: meta.riderId } : {}),
    errorCategory:
      meta?.errorCategory ??
      (err instanceof AppError ? err.code : pg.code ? `PG_${pg.code}` : 'UNHANDLED_ERROR'),
    ...(pg.code ? { dbCode: pg.code } : {}),
    ...(pg.constraint ? { constraint: pg.constraint } : {}),
    ...(pg.table ? { table: pg.table } : {}),
    ...(pg.column ? { column: pg.column } : {}),
    ...(meta?.durationMs !== undefined ? { durationMs: meta.durationMs } : {}),
    message: err instanceof Error ? err.message : String(err),
    stack: process.env.NODE_ENV !== 'production' && err instanceof Error ? err.stack : undefined,
  });
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  const requestId = getRequestId(req);
  const routePath = `${req.baseUrl || ''}${req.path || ''}` || req.originalUrl || '';
  const failureStage =
    typeof res.locals?.failureStage === 'string' ? res.locals.failureStage : undefined;
  const userId = req.authUser?.id;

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
    if (err.statusCode >= 500 || failureStage) {
      logObservedError(`${req.method} ${routePath}`, err, requestId, {
        failureStage,
        userId,
        errorCategory: err.code,
      });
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

  const bodyErr = classifyBodyParserError(err, routePath);
  if (bodyErr) {
    res.locals.errorCode = bodyErr.code;
    logObservedError(`${req.method} ${routePath}`, err, requestId, {
      failureStage: failureStage ?? 'request_body_parse',
      userId,
      errorCategory: bodyErr.code,
    });
    res.status(bodyErr.statusCode).json({
      error: {
        code: bodyErr.code,
        message: bodyErr.message,
        requestId,
      },
    });
    return;
  }

  if (isDatabaseConnectivityError(err)) {
    res.locals.errorCode = 'DATABASE_UNAVAILABLE';
    logObservedError(`${req.method} ${routePath}`, err, requestId, {
      failureStage: failureStage ?? 'database_connection',
      userId,
      errorCategory: 'DATABASE_UNAVAILABLE',
    });
    res.status(503).json({
      error: {
        code: 'DATABASE_UNAVAILABLE',
        message: 'Temporary database connectivity issue. Please try again shortly.',
        requestId,
      },
    });
    return;
  }

  const pg = extractPgErrorDetails(err);
  const classifiedPg = classifyPostgresError(pg);
  if (classifiedPg) {
    res.locals.errorCode = classifiedPg.code;
    logObservedError(`${req.method} ${routePath}`, err, requestId, {
      failureStage: failureStage ?? 'database_query',
      userId,
      errorCategory: classifiedPg.code,
    });
    res.status(classifiedPg.statusCode).json({
      error: {
        code: classifiedPg.code,
        message: classifiedPg.message,
        requestId,
      },
    });
    return;
  }

  res.locals.errorCode = 'INTERNAL_ERROR';
  logObservedError(`${req.method} ${routePath}`, err, requestId, {
    failureStage,
    userId,
    errorCategory: 'INTERNAL_ERROR',
  });
  res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred while processing your request.',
      requestId,
    },
  });
}
