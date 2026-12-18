var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res, err) => function __init() {
  if (err) throw err[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err = [e], e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// src/server/middleware/requestLogger.ts
import crypto from "node:crypto";
function sanitizeLogValue(value, depth = 0) {
  if (depth > 4) return "[TRUNCATED]";
  if (value === null || value === void 0) return value;
  if (typeof value === "string") {
    if (/^Bearer\s+/i.test(value)) return "Bearer [REDACTED]";
    if (value.length > 500) return `${value.slice(0, 200)}...[REDACTED_LEN_${value.length}]`;
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeLogValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeLogValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}
function registerDiagnosticLogSink(sink) {
  diagnosticLogSink = sink;
}
function emitStructuredLog(level, event, fields) {
  const sanitizedFields = sanitizeLogValue(fields) || {};
  const entry = {
    level,
    event,
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    environment: getAppEnvironment(),
    ...sanitizedFields
  };
  const serialized = JSON.stringify(entry);
  if (level === "error") {
    console.error(serialized);
  } else if (level === "warn") {
    console.warn(serialized);
  } else if (process.env.NODE_ENV !== "test" || process.env.NITOSI_LOG_IN_TEST === "true") {
    console.log(serialized);
  }
  if (diagnosticLogSink) {
    try {
      diagnosticLogSink(level, event, sanitizedFields);
    } catch {
    }
  }
}
function deriveErrorCategory(statusCode, code) {
  if (statusCode < 400) return void 0;
  if (code) return code;
  if (statusCode === 401 || statusCode === 403) return "AUTH_OR_ACCESS_DENIED";
  if (statusCode === 404) return "NOT_FOUND";
  if (statusCode === 409) return "CONFLICT";
  if (statusCode === 429) return "RATE_LIMITED";
  if (statusCode >= 500) return "SERVER_ERROR";
  return "CLIENT_ERROR";
}
function getRequestId(req) {
  if (req?.requestId) return req.requestId;
  const headerVal = req?.headers["x-request-id"];
  if (typeof headerVal === "string" && /^[a-zA-Z0-9._-]{8,64}$/.test(headerVal.trim())) {
    return headerVal.trim();
  }
  return crypto.randomUUID();
}
function shouldLogRequest(routePath, statusCode) {
  if (statusCode >= 400) return true;
  return routePath === "/api" || routePath.startsWith("/api/");
}
function requestLogger(req, res, next) {
  const startNs = process.hrtime.bigint();
  const requestId = getRequestId(req);
  req.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);
  res.on("finish", () => {
    const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
    const statusCode = res.statusCode;
    const routePath = req.route?.path ? `${req.baseUrl || ""}${req.route.path}` : req.path;
    if (!shouldLogRequest(routePath, statusCode)) {
      return;
    }
    const errorCode = res.locals?.errorCode;
    const errorCategory = deriveErrorCategory(statusCode, errorCode);
    const level = statusCode >= 500 ? "error" : statusCode >= 400 ? "warn" : "info";
    emitStructuredLog(level, "http_request", {
      requestId,
      method: req.method,
      route: routePath,
      statusCode,
      durationMs: Math.round(durationMs * 100) / 100,
      errorCategory,
      userId: req.authUser?.id,
      sessionId: req.authSessionId,
      correlationId: req.headers["x-correlation-id"] || requestId
    });
  });
  next();
}
var SENSITIVE_KEY_PATTERN, diagnosticLogSink;
var init_requestLogger = __esm({
  "src/server/middleware/requestLogger.ts"() {
    init_env();
    SENSITIVE_KEY_PATTERN = /^(password|passwordhash|password_hash|token|session|secret|code|code_verifier|codeverifier|authorization|cookie|set-cookie|flw_secret_key|paystack_secret_key|google_client_secret|database_url|direct_database_url|apikey|api_key)$/i;
    diagnosticLogSink = null;
  }
});

// src/server/middleware/errorHandler.ts
import { ZodError } from "zod";
function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
function extractSafeErrorCode(err, depth = 0) {
  if (!err || typeof err !== "object" || depth > 4) return void 0;
  const e = err;
  if (typeof e.code === "string" && e.code.trim()) {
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
  return void 0;
}
function extractSafeSchemaErrorHint(err, depth = 0) {
  if (!err || typeof err !== "object" || depth > 4) return void 0;
  const e = err;
  if (typeof e.schemaHint === "string" && e.schemaHint.trim()) {
    return e.schemaHint.trim();
  }
  if (typeof e.message === "string") {
    const match = e.message.match(
      /(?:column\s+"?[a-zA-Z0-9_.]+"?(?:\s+of\s+relation\s+"?[a-zA-Z0-9_.]+"?)?\s+does\s+not\s+exist|relation\s+"?[a-zA-Z0-9_.]+"?\s+does\s+not\s+exist)/i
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
  return void 0;
}
function isDatabaseConnectivityError(err, depth = 0) {
  if (!err || typeof err !== "object" || depth > 4) return false;
  const e = err;
  const pgConnectivityCodes = /* @__PURE__ */ new Set([
    "ECONNREFUSED",
    "ENOTFOUND",
    "ENETUNREACH",
    "EAI_AGAIN",
    "ETIMEDOUT",
    "ECONNRESET",
    "EHOSTUNREACH",
    "EPIPE",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "CERT_HAS_EXPIRED",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "ERR_SSL_WRONG_VERSION_NUMBER",
    "08000",
    "08001",
    "08003",
    "08004",
    "08006",
    "57P01",
    "57P02",
    "57P03",
    "53300"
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
  const msg = String(e.message || "").toLowerCase();
  return msg.includes("connection terminated") || msg.includes("timeout exceeded when trying to connect") || msg.includes("connect econnrefused") || msg.includes("connect enetunreach") || msg.includes("getaddrinfo") || msg.includes("the database system is starting up") || msg.includes("maxclientsinsessionmode") || msg.includes("remaining connection slots are reserved") || msg.includes("too many clients already") || msg.includes("self-signed certificate");
}
function extractPgErrorDetails(err, depth = 0) {
  if (!err || typeof err !== "object" || depth > 4) return {};
  const e = err;
  if (typeof e.code === "string" && e.code.trim()) {
    const msg = typeof e.message === "string" ? e.message : "";
    const relMatch = msg.match(/relation\s+"([^"]+)"/i);
    const conMatch = msg.match(/constraint\s+"([^"]+)"/i);
    const colMatch = msg.match(/column\s+"([^"]+)"/i);
    return {
      code: e.code.trim(),
      constraint: typeof e.constraint === "string" && e.constraint.trim() ? e.constraint.trim() : conMatch?.[1],
      table: typeof e.table === "string" && e.table.trim() ? e.table.trim() : relMatch?.[1],
      column: typeof e.column === "string" && e.column.trim() ? e.column.trim() : colMatch?.[1]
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
function classifyBodyParserError(err, routePath) {
  if (!err || typeof err !== "object") return null;
  const e = err;
  const type = typeof e.type === "string" ? e.type : "";
  const rawStatus = typeof e.statusCode === "number" ? e.statusCode : typeof e.status === "number" ? e.status : void 0;
  const isVerificationUpload = routePath.includes("vehicle-photo") || routePath.includes("verification");
  if (type === "entity.too.large" || rawStatus === 413 || e.name === "PayloadTooLargeError") {
    return {
      statusCode: 413,
      code: isVerificationUpload ? "FILE_TOO_LARGE" : "PAYLOAD_TOO_LARGE",
      message: isVerificationUpload ? "Photograph exceeds the maximum allowed upload limit. Please compress or choose a smaller image." : "Request payload exceeds the maximum allowed size."
    };
  }
  if (type === "entity.parse.failed" || err instanceof SyntaxError && "body" in e) {
    return {
      statusCode: 400,
      code: "INVALID_JSON",
      message: "Malformed JSON in request body."
    };
  }
  if (type === "request.aborted") {
    return {
      statusCode: 400,
      code: "REQUEST_ABORTED",
      message: "The upload or request was interrupted before completion. Please try again."
    };
  }
  if (type === "encoding.unsupported" || type === "charset.unsupported" || rawStatus === 415) {
    return {
      statusCode: 415,
      code: "UNSUPPORTED_MEDIA_TYPE",
      message: "Unsupported request content encoding."
    };
  }
  if (typeof rawStatus === "number" && rawStatus >= 400 && rawStatus < 500) {
    return {
      statusCode: rawStatus,
      code: "BAD_REQUEST",
      message: "The request could not be processed. Check your input and try again."
    };
  }
  return null;
}
function buildPgDiagnosticTag(pg, stage) {
  const parts = [
    stage,
    pg.code ? `PG_${pg.code}` : void 0,
    pg.table && pg.column ? `${pg.table}.${pg.column}` : pg.table || pg.column,
    pg.constraint
  ].filter(Boolean);
  return parts.length > 0 ? ` [${parts.join(" \u2022 ")}]` : "";
}
function classifyPostgresError(pg, failureStage) {
  const hintTarget = `${pg.column || ""} ${pg.constraint || ""}`.toLowerCase();
  const tag = buildPgDiagnosticTag(pg, failureStage);
  switch (pg.code) {
    case "23505": {
      const mentionsEmail = Boolean(pg.constraint && pg.constraint.toLowerCase().includes("email"));
      return {
        statusCode: 409,
        code: "CONFLICT",
        message: mentionsEmail ? "An account with this email address already exists." : "A record with this identifier or email already exists."
      };
    }
    case "23502":
      return {
        statusCode: 400,
        code: "DATABASE_CONSTRAINT_ERROR",
        message: `A required application field${pg.column ? ` (${pg.column})` : ""} is missing. Check your details and try again.${tag}`
      };
    case "23503":
      return {
        statusCode: 409,
        code: "DATABASE_REFERENCE_ERROR",
        message: `Referenced account or verification record could not be linked.${tag}`
      };
    case "23514": {
      let specific = "Submitted application details did not match database field constraints.";
      if (hintTarget.includes("size_bytes")) {
        specific = "Uploaded photograph size exceeds the database storage limit (5 MB max).";
      } else if (hintTarget.includes("mime_type")) {
        specific = "Unsupported image format for database storage. Upload a JPEG, PNG, or WebP photograph.";
      } else if (hintTarget.includes("role")) {
        specific = "Account role constraint rejected this registration role.";
      } else if (hintTarget.includes("phone")) {
        specific = "Phone number format or length did not match accepted database limits.";
      } else if (hintTarget.includes("verification_status") || hintTarget.includes("operational_state")) {
        specific = "Rider verification status did not match database constraints.";
      }
      return {
        statusCode: 400,
        code: "DATABASE_CONSTRAINT_ERROR",
        message: `${specific}${tag}`
      };
    }
    case "22P02":
      return {
        statusCode: 400,
        code: "DATABASE_CONSTRAINT_ERROR",
        message: `A submitted field value${pg.column ? ` (${pg.column})` : ""} has an invalid format.${tag}`
      };
    case "22001":
      return {
        statusCode: 400,
        code: "DATABASE_CONSTRAINT_ERROR",
        message: `One of the submitted values${pg.column ? ` (${pg.column})` : ""} exceeds the maximum allowed text length.${tag}`
      };
    case "22003":
      return {
        statusCode: 400,
        code: "DATABASE_CONSTRAINT_ERROR",
        message: `A submitted numeric value${pg.column ? ` (${pg.column})` : ""} exceeds the accepted numeric range.${tag}`
      };
    case "42703":
    case "42P01":
    case "42883":
      return {
        statusCode: 503,
        code: "SCHEMA_NOT_READY",
        message: "Service database schema is updating. Please try again shortly."
      };
    case "40001":
    case "40P01":
      return {
        statusCode: 409,
        code: "CONCURRENT_MODIFICATION",
        message: "Another update occurred simultaneously. Please retry your submission."
      };
    default:
      return null;
  }
}
function logObservedError(context, err, requestId, meta) {
  const pg = extractPgErrorDetails(err);
  const stage = meta?.failureStage ?? (err && typeof err === "object" && "failureStage" in err && typeof err.failureStage === "string" ? err.failureStage : void 0);
  emitStructuredLog("error", "observed_error", {
    requestId,
    context,
    ...stage ? { failureStage: stage } : {},
    ...meta?.userId ? { userId: meta.userId } : {},
    ...meta?.riderId ? { riderId: meta.riderId } : {},
    errorCategory: meta?.errorCategory ?? (err instanceof AppError ? err.code : pg.code ? `PG_${pg.code}` : "UNHANDLED_ERROR"),
    ...pg.code ? { dbCode: pg.code } : {},
    ...pg.constraint ? { constraint: pg.constraint } : {},
    ...pg.table ? { table: pg.table } : {},
    ...pg.column ? { column: pg.column } : {},
    ...meta?.durationMs !== void 0 ? { durationMs: meta.durationMs } : {},
    message: err instanceof Error ? err.message : String(err),
    stack: process.env.NODE_ENV !== "production" && err instanceof Error ? err.stack : void 0
  });
}
function errorHandler(err, req, res, _next) {
  const requestId = getRequestId(req);
  const routePath = `${req.baseUrl || ""}${req.path || ""}` || req.originalUrl || "";
  const failureStage = typeof res.locals?.failureStage === "string" ? res.locals.failureStage : void 0;
  const userId = req.authUser?.id;
  if (err instanceof ZodError) {
    res.locals.errorCode = "VALIDATION_ERROR";
    res.status(400).json({
      error: {
        code: "VALIDATION_ERROR",
        message: err.issues[0]?.message || "Invalid request input.",
        requestId,
        issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message }))
      }
    });
    return;
  }
  if (err instanceof AppError) {
    res.locals.errorCode = err.code;
    if (err.statusCode >= 500 || failureStage) {
      logObservedError(`${req.method} ${routePath}`, err, requestId, {
        failureStage,
        userId,
        errorCategory: err.code
      });
    }
    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        requestId,
        ...err.meta ? err.meta : {}
      }
    });
    return;
  }
  const bodyErr = classifyBodyParserError(err, routePath);
  if (bodyErr) {
    res.locals.errorCode = bodyErr.code;
    logObservedError(`${req.method} ${routePath}`, err, requestId, {
      failureStage: failureStage ?? "request_body_parse",
      userId,
      errorCategory: bodyErr.code
    });
    res.status(bodyErr.statusCode).json({
      error: {
        code: bodyErr.code,
        message: bodyErr.message,
        requestId
      }
    });
    return;
  }
  if (isDatabaseConnectivityError(err)) {
    res.locals.errorCode = "DATABASE_UNAVAILABLE";
    logObservedError(`${req.method} ${routePath}`, err, requestId, {
      failureStage: failureStage ?? "database_connection",
      userId,
      errorCategory: "DATABASE_UNAVAILABLE"
    });
    res.status(503).json({
      error: {
        code: "DATABASE_UNAVAILABLE",
        message: "Temporary database connectivity issue. Please try again shortly.",
        requestId
      }
    });
    return;
  }
  const pg = extractPgErrorDetails(err);
  const effectiveStage = failureStage ?? (err && typeof err === "object" && "failureStage" in err && typeof err.failureStage === "string" ? err.failureStage : void 0);
  const classifiedPg = classifyPostgresError(pg, effectiveStage);
  if (classifiedPg) {
    res.locals.errorCode = classifiedPg.code;
    logObservedError(`${req.method} ${routePath}`, err, requestId, {
      failureStage: effectiveStage ?? "database_query",
      userId,
      errorCategory: classifiedPg.code
    });
    res.status(classifiedPg.statusCode).json({
      error: {
        code: classifiedPg.code,
        message: classifiedPg.message,
        requestId,
        details: {
          ...effectiveStage ? { stage: effectiveStage } : {},
          ...pg.code ? { dbCode: pg.code } : {},
          ...pg.table ? { table: pg.table } : {},
          ...pg.column ? { column: pg.column } : {},
          ...pg.constraint ? { constraint: pg.constraint } : {}
        }
      }
    });
    return;
  }
  res.locals.errorCode = "INTERNAL_ERROR";
  logObservedError(`${req.method} ${routePath}`, err, requestId, {
    failureStage,
    userId,
    errorCategory: "INTERNAL_ERROR"
  });
  res.status(500).json({
    error: {
      code: "INTERNAL_ERROR",
      message: "An unexpected error occurred while processing your request.",
      requestId
    }
  });
}
var AppError, UnauthorizedError, ForbiddenError, NotFoundError, ConflictError, ServiceUnavailableError;
var init_errorHandler = __esm({
  "src/server/middleware/errorHandler.ts"() {
    init_requestLogger();
    AppError = class extends Error {
      constructor(statusCode, code, message, meta) {
        super(message);
        this.statusCode = statusCode;
        this.code = code;
        this.meta = meta;
      }
    };
    UnauthorizedError = class extends AppError {
      constructor(message = "Authentication required.") {
        super(401, "UNAUTHORIZED", message);
      }
    };
    ForbiddenError = class extends AppError {
      constructor(message = "Forbidden.") {
        super(403, "FORBIDDEN", message);
      }
    };
    NotFoundError = class extends AppError {
      constructor(message = "Resource not found.") {
        super(404, "NOT_FOUND", message);
      }
    };
    ConflictError = class extends AppError {
      constructor(message = "Action violates current workflow state.") {
        super(409, "CONFLICT", message);
      }
    };
    ServiceUnavailableError = class extends AppError {
      constructor(code = "SERVICE_UNAVAILABLE", message = "Service temporarily unavailable. Please try again.") {
        super(503, code, message);
      }
    };
  }
});

// src/server/config/env.ts
import crypto2 from "node:crypto";
function getAppEnvironment() {
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    return "test";
  }
  const vercelEnv = process.env.VERCEL_ENV?.trim().toLowerCase();
  if (vercelEnv === "production") {
    return "production";
  }
  if (vercelEnv === "preview") {
    return "preview";
  }
  if (process.env.NODE_ENV?.trim().toLowerCase() === "production") {
    return "production";
  }
  return "development";
}
function isProductionLikeRuntime() {
  const env = getAppEnvironment();
  return env === "production" || env === "preview";
}
function isStrictProductionRuntime() {
  return getAppEnvironment() === "production";
}
function isPlaceholder(value) {
  return KNOWN_PLACEHOLDERS.has(value.trim().toLowerCase());
}
function sanitizeEnvScalar(raw) {
  let value = (raw ?? "").trim();
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2 || value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    value = value.slice(1, -1).trim();
  }
  return value;
}
function sanitizePostgresUrlInput(rawUrl) {
  let value = sanitizeEnvScalar(rawUrl);
  const keyPrefixMatch = value.match(/^[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.+)$/);
  if (keyPrefixMatch) {
    value = sanitizeEnvScalar(keyPrefixMatch[1]);
  }
  return value;
}
function sanitizeGatewaySecret(rawSecret) {
  const normalized = (rawSecret ?? "").replace(/[\u200B-\u200D\uFEFF]/g, "").replace(/\u00A0/g, " ");
  let value = sanitizeEnvScalar(normalized);
  value = value.replace(/^export\s+/i, "").trim();
  const envAssignMatch = value.match(/^[A-Z][A-Z0-9_]{2,}\s*=\s*(.+)$/);
  if (envAssignMatch) {
    value = sanitizeEnvScalar(envAssignMatch[1]);
  }
  value = value.replace(/^Bearer\s+/i, "").trim();
  value = value.replace(/^(?:\\r|\\n)+|(?:\\r|\\n)+$/g, "").trim();
  value = sanitizeEnvScalar(value);
  return value;
}
function classifyKeyPrefix(provider, value) {
  if (!value) return "none";
  if (/^sk_live_/i.test(value)) return "sk_live_***";
  if (/^sk_test_/i.test(value)) return "sk_test_***";
  if (/^pk_live_/i.test(value)) return "pk_live_***";
  if (/^pk_test_/i.test(value)) return "pk_test_***";
  if (/^FLWSECK_TEST/i.test(value)) return "FLWSECK_TEST***";
  if (/^FLWSECK-/i.test(value)) return "FLWSECK-***";
  if (/^FLWPUBK/i.test(value)) return "FLWPUBK***";
  return `${provider.toLowerCase()}_unrecognized(len=${value.length})`;
}
function inspectGatewayCredential(provider, rawOverride) {
  const raw = rawOverride !== void 0 ? rawOverride : provider === "PAYSTACK" ? process.env.PAYSTACK_SECRET_KEY : process.env.FLW_SECRET_KEY;
  const clean = sanitizeGatewaySecret(raw);
  if (!clean) {
    return {
      provider,
      configured: false,
      validFormat: false,
      issue: "MISSING",
      prefixClassification: "none",
      keyLength: 0,
      key: null
    };
  }
  const prefixClassification = classifyKeyPrefix(provider, clean);
  const keyLength = clean.length;
  if (isPlaceholder(clean)) {
    return {
      provider,
      configured: true,
      validFormat: false,
      issue: "PLACEHOLDER",
      prefixClassification,
      keyLength,
      key: null
    };
  }
  if (/\s/.test(clean)) {
    return {
      provider,
      configured: true,
      validFormat: false,
      issue: "CONTAINS_WHITESPACE",
      prefixClassification,
      keyLength,
      key: null
    };
  }
  if (provider === "PAYSTACK" && /^pk_(live|test)_/i.test(clean) || provider === "FLUTTERWAVE" && /^FLWPUBK/i.test(clean)) {
    return {
      provider,
      configured: true,
      validFormat: false,
      issue: "PUBLIC_KEY_USED",
      prefixClassification,
      keyLength,
      key: null
    };
  }
  if (provider === "PAYSTACK" && /^FLW(SECK|PUBK)/i.test(clean) || provider === "FLUTTERWAVE" && /^(sk|pk)_(live|test)_/i.test(clean)) {
    return {
      provider,
      configured: true,
      validFormat: false,
      issue: "WRONG_PROVIDER_KEY",
      prefixClassification,
      keyLength,
      key: null
    };
  }
  if (provider === "PAYSTACK" && !/^sk_(live|test)_/i.test(clean) || provider === "FLUTTERWAVE" && !/^FLWSECK/i.test(clean)) {
    return {
      provider,
      configured: true,
      validFormat: false,
      issue: "INVALID_PREFIX",
      prefixClassification,
      keyLength,
      key: null
    };
  }
  return {
    provider,
    configured: true,
    validFormat: true,
    issue: "OK",
    prefixClassification,
    keyLength,
    key: clean
  };
}
function validateSessionSecretValue(secret, strict) {
  const trimmed = sanitizeEnvScalar(secret);
  if (!trimmed) {
    if (strict) {
      throw new EnvConfigurationError(
        "Missing SESSION_SECRET environment variable. Generate a strong secret (e.g. `openssl rand -hex 32`) and set it in Vercel before starting the application.",
        ["SESSION_SECRET"]
      );
    }
    return null;
  }
  if (isPlaceholder(trimmed)) {
    throw new EnvConfigurationError(
      "Invalid SESSION_SECRET configuration: placeholder values are not permitted.",
      ["SESSION_SECRET"]
    );
  }
  if (strict && trimmed.length < 32) {
    throw new EnvConfigurationError(
      "Invalid SESSION_SECRET configuration: must be at least 32 characters long in production/preview environments.",
      ["SESSION_SECRET"]
    );
  }
  return trimmed;
}
function getRequiredSessionSecret() {
  const strict = isProductionLikeRuntime();
  const configured = validateSessionSecretValue(process.env.SESSION_SECRET, strict);
  if (configured) {
    return configured;
  }
  return DEV_TEST_FALLBACK_SESSION_SECRET;
}
function isLocalhostPostgresUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "::1";
  } catch {
    return false;
  }
}
function validatePostgresUrl(rawUrl, varName) {
  const trimmed = sanitizePostgresUrlInput(rawUrl);
  if (!trimmed) {
    throw new EnvConfigurationError(
      `Missing ${varName} environment variable. Provide a Supabase PostgreSQL connection string (postgresql://...).`,
      [varName]
    );
  }
  if (/sqlite|\.sqlite|file:/i.test(trimmed)) {
    throw new EnvConfigurationError(
      `Invalid ${varName} configuration: SQLite connection strings are not permitted in PostgreSQL runtime.`,
      [varName]
    );
  }
  if (!/^postgres(ql)?:\/\//i.test(trimmed)) {
    throw new EnvConfigurationError(
      `Invalid ${varName} configuration: connection URL must begin with postgres:// or postgresql://.`,
      [varName]
    );
  }
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname) {
      throw new Error("Missing database host");
    }
  } catch {
    throw new EnvConfigurationError(`Invalid ${varName} configuration: malformed PostgreSQL URL.`, [varName]);
  }
  return trimmed;
}
function isServerlessRuntime() {
  return Boolean(process.env.VERCEL || process.env.VERCEL_ENV || process.env.AWS_LAMBDA_FUNCTION_NAME);
}
function getDatabaseConnectionConfig(overrideUrl) {
  const connectionString = validatePostgresUrl(
    overrideUrl ?? process.env.DATABASE_URL,
    overrideUrl ? "DATABASE_URL" : "DATABASE_URL"
  );
  const directRaw = process.env.DIRECT_DATABASE_URL?.trim();
  const directConnectionString = directRaw ? validatePostgresUrl(directRaw, "DIRECT_DATABASE_URL") : void 0;
  const isLocal = isLocalhostPostgresUrl(connectionString);
  const sslModeParam = (() => {
    try {
      return new URL(connectionString).searchParams.get("sslmode")?.toLowerCase() || "";
    } catch {
      return "";
    }
  })();
  let ssl = false;
  if (sslModeParam === "disable") {
    ssl = false;
  } else if (!isLocal || sslModeParam === "require" || sslModeParam === "verify-full" || sslModeParam === "no-verify") {
    const strictVerify = process.env.PGSSL_REJECT_UNAUTHORIZED === "true" || sslModeParam === "verify-full";
    ssl = { rejectUnauthorized: strictVerify };
  }
  const isServerless = isServerlessRuntime();
  return {
    connectionString,
    directConnectionString,
    ssl,
    maxPoolSize: isServerless ? 5 : 10,
    idleTimeoutMillis: isServerless ? 1e4 : 3e4,
    connectionTimeoutMillis: 8e3
  };
}
function isVercelDomainHost(hostname) {
  return hostname.trim().toLowerCase().endsWith(".vercel.app");
}
function parseHttpOrigin(raw) {
  const clean = sanitizeEnvScalar(raw);
  if (!clean || isPlaceholder(clean)) return null;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return { origin: parsed.origin, hostname: parsed.hostname.toLowerCase() };
  } catch {
    return null;
  }
}
function getAppBaseUrl() {
  const env = getAppEnvironment();
  const appOrigin = parseHttpOrigin(process.env.APP_URL);
  const betterAuthOrigin = parseHttpOrigin(process.env.BETTER_AUTH_URL);
  if (env === "production") {
    if (appOrigin && !isVercelDomainHost(appOrigin.hostname)) {
      return appOrigin.origin;
    }
    if (betterAuthOrigin && !isVercelDomainHost(betterAuthOrigin.hostname)) {
      return betterAuthOrigin.origin;
    }
    const prodVercelHost = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
    if (prodVercelHost) {
      const candidate = parseHttpOrigin(
        /^https?:\/\//i.test(prodVercelHost) ? prodVercelHost : `https://${prodVercelHost}`
      );
      if (candidate && !isVercelDomainHost(candidate.hostname)) {
        return candidate.origin;
      }
    }
    return CANONICAL_PRODUCTION_ORIGIN;
  }
  if (appOrigin) {
    return appOrigin.origin;
  }
  if (betterAuthOrigin) {
    return betterAuthOrigin.origin;
  }
  const vercelUrl = process.env.VERCEL_URL?.trim() || process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  if (vercelUrl) {
    const withScheme = /^https?:\/\//i.test(vercelUrl) ? vercelUrl : `https://${vercelUrl}`;
    const parsed = parseHttpOrigin(withScheme);
    if (parsed) {
      return parsed.origin;
    }
  }
  if (!isProductionLikeRuntime()) {
    return "http://localhost:3000";
  }
  return null;
}
function resolveBetterAuthBaseUrl() {
  const env = getAppEnvironment();
  const betterAuthOrigin = parseHttpOrigin(process.env.BETTER_AUTH_URL);
  if (betterAuthOrigin && (env !== "production" || !isVercelDomainHost(betterAuthOrigin.hostname))) {
    return betterAuthOrigin.origin;
  }
  return getAppBaseUrl() || "http://localhost:3000";
}
function getOtpPepper() {
  const configured = sanitizeEnvScalar(process.env.OTP_PEPPER);
  if (configured && !isPlaceholder(configured)) {
    return configured;
  }
  return crypto2.createHmac("sha256", getRequiredSessionSecret()).update("nitosi-email-otp-pepper-v1").digest("hex");
}
function getResendConfig() {
  const apiKey = sanitizeGatewaySecret(process.env.RESEND_API_KEY);
  const fromEmail = sanitizeEnvScalar(process.env.RESEND_FROM_EMAIL) || "N\xEDt\xF2s\xED <no-reply@nitosi.ng>";
  return {
    apiKey: apiKey && !isPlaceholder(apiKey) ? apiKey : null,
    fromEmail,
    configured: Boolean(apiKey && !isPlaceholder(apiKey))
  };
}
function isTrustedOriginHost(host) {
  const raw = host.trim().toLowerCase();
  if (!raw) return false;
  let hostname = raw;
  try {
    hostname = new URL(`http://${raw}`).hostname.toLowerCase();
  } catch {
    hostname = raw.split(":")[0]?.toLowerCase() || "";
  }
  if (!hostname || hostname === "0.0.0.0") return false;
  if (hostname === CANONICAL_PRODUCTION_HOST) {
    return true;
  }
  const env = getAppEnvironment();
  const allowVercelHosts = env !== "production";
  const appOrigin = parseHttpOrigin(process.env.APP_URL);
  if (appOrigin && appOrigin.hostname === hostname && (allowVercelHosts || !isVercelDomainHost(hostname))) {
    return true;
  }
  const betterAuthOrigin = parseHttpOrigin(process.env.BETTER_AUTH_URL);
  if (betterAuthOrigin && betterAuthOrigin.hostname === hostname && (allowVercelHosts || !isVercelDomainHost(hostname))) {
    return true;
  }
  const rawCors = process.env.ALLOWED_CORS_ORIGINS?.trim();
  if (rawCors) {
    for (const part of rawCors.split(",")) {
      const parsed = parseHttpOrigin(part);
      if (parsed && parsed.hostname === hostname && (allowVercelHosts || !isVercelDomainHost(hostname))) {
        return true;
      }
    }
  }
  if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "10.0.2.2") {
    return env !== "production";
  }
  if (hostname.endsWith(".run.app")) {
    return !process.env.VERCEL_ENV || env !== "production";
  }
  if (allowVercelHosts) {
    if (hostname.endsWith(".vercel.app")) {
      return true;
    }
    const vercelHosts = [
      process.env.VERCEL_URL?.trim(),
      process.env.VERCEL_BRANCH_URL?.trim(),
      process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim()
    ].filter(Boolean);
    for (const vh of vercelHosts) {
      if (vh.toLowerCase() === hostname) {
        return true;
      }
    }
  } else if (process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim()) {
    const prodHost = process.env.VERCEL_PROJECT_PRODUCTION_URL.trim().toLowerCase();
    if (!isVercelDomainHost(prodHost) && prodHost === hostname) {
      return true;
    }
  }
  return false;
}
function getAllowedCorsOrigins() {
  const origins = /* @__PURE__ */ new Set();
  const strictProd = isStrictProductionRuntime();
  const rawList = process.env.ALLOWED_CORS_ORIGINS?.trim();
  if (rawList) {
    for (const part of rawList.split(",")) {
      const candidate = part.trim().replace(/\/+$/, "");
      if (candidate && candidate !== "*") {
        try {
          origins.add(new URL(candidate).origin);
        } catch {
          throw new EnvConfigurationError(
            `Invalid ALLOWED_CORS_ORIGINS entry (${candidate}). Must be a valid URL origin without wildcards.`,
            ["ALLOWED_CORS_ORIGINS"]
          );
        }
      }
    }
  }
  const appUrl = getAppBaseUrl();
  if (appUrl) {
    try {
      origins.add(new URL(appUrl).origin);
    } catch {
    }
  }
  const betterAuthOrigin = parseHttpOrigin(process.env.BETTER_AUTH_URL);
  if (betterAuthOrigin && (!strictProd || !isVercelDomainHost(betterAuthOrigin.hostname))) {
    origins.add(betterAuthOrigin.origin);
  }
  if (strictProd) {
    origins.add(CANONICAL_PRODUCTION_ORIGIN);
    if (process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim()) {
      const prodHost = process.env.VERCEL_PROJECT_PRODUCTION_URL.trim().toLowerCase();
      if (!isVercelDomainHost(prodHost)) {
        try {
          origins.add(new URL(`https://${prodHost}`).origin);
        } catch {
        }
      }
    }
  } else {
    if (process.env.VERCEL_URL?.trim()) {
      try {
        origins.add(new URL(`https://${process.env.VERCEL_URL.trim()}`).origin);
      } catch {
      }
    }
    if (process.env.VERCEL_BRANCH_URL?.trim()) {
      try {
        origins.add(new URL(`https://${process.env.VERCEL_BRANCH_URL.trim()}`).origin);
      } catch {
      }
    }
    if (process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim()) {
      try {
        origins.add(new URL(`https://${process.env.VERCEL_PROJECT_PRODUCTION_URL.trim()}`).origin);
      } catch {
      }
    }
  }
  if (!isProductionLikeRuntime()) {
    origins.add("http://localhost:3000");
    origins.add("http://127.0.0.1:3000");
    origins.add("http://localhost:5173");
  }
  return Array.from(origins);
}
function validateServerEnv(options) {
  const environment = getAppEnvironment();
  const isProdOrPreview = environment === "production" || environment === "preview";
  const requireDb = options?.requireDatabase ?? isProdOrPreview;
  validateSessionSecretValue(process.env.SESSION_SECRET, isProdOrPreview);
  let hasDatabaseUrl = Boolean(sanitizePostgresUrlInput(process.env.DATABASE_URL));
  if (requireDb || hasDatabaseUrl) {
    const cleanDbUrl = validatePostgresUrl(process.env.DATABASE_URL, "DATABASE_URL");
    process.env.DATABASE_URL = cleanDbUrl;
    hasDatabaseUrl = true;
  }
  if (process.env.DIRECT_DATABASE_URL?.trim()) {
    const cleanDirectUrl = validatePostgresUrl(process.env.DIRECT_DATABASE_URL, "DIRECT_DATABASE_URL");
    process.env.DIRECT_DATABASE_URL = cleanDirectUrl;
  }
  for (const [envKey, rawVal] of [
    ["APP_URL", sanitizeEnvScalar(process.env.APP_URL)],
    ["BETTER_AUTH_URL", sanitizeEnvScalar(process.env.BETTER_AUTH_URL)]
  ]) {
    if (rawVal && !isPlaceholder(rawVal)) {
      try {
        const parsed = new URL(rawVal);
        if (environment === "production" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")) {
          throw new EnvConfigurationError(
            `Invalid ${envKey} configuration: localhost URLs are not allowed in production.`,
            [envKey]
          );
        }
        if (environment === "production" && isVercelDomainHost(parsed.hostname)) {
          console.warn(
            `[Nitosi Config] ${envKey} is still set to legacy Vercel host (${parsed.hostname}) in production; using canonical ${CANONICAL_PRODUCTION_ORIGIN} instead. Update ${envKey}=${CANONICAL_PRODUCTION_ORIGIN} in Vercel.`
          );
        }
      } catch (err) {
        if (err instanceof EnvConfigurationError) throw err;
        throw new EnvConfigurationError(`Invalid ${envKey} configuration: must be a valid http(s) URL.`, [envKey]);
      }
    }
  }
  const googleClientId = sanitizeEnvScalar(process.env.GOOGLE_CLIENT_ID);
  const googleClientSecret = sanitizeEnvScalar(process.env.GOOGLE_CLIENT_SECRET);
  const googleRedirectUri = sanitizeEnvScalar(process.env.GOOGLE_REDIRECT_URI);
  if (googleClientId && !googleClientSecret || !googleClientId && googleClientSecret) {
    throw new EnvConfigurationError(
      "Incomplete Google OAuth configuration: both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set together.",
      ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]
    );
  }
  if (googleRedirectUri) {
    try {
      const parsed = new URL(googleRedirectUri);
      if (environment === "production" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")) {
        throw new EnvConfigurationError(
          "Invalid GOOGLE_REDIRECT_URI configuration: localhost redirect URI is not allowed in production.",
          ["GOOGLE_REDIRECT_URI"]
        );
      }
      if (environment === "production" && parsed.protocol !== "https:") {
        throw new EnvConfigurationError(
          "Invalid GOOGLE_REDIRECT_URI configuration: HTTPS is required in production.",
          ["GOOGLE_REDIRECT_URI"]
        );
      }
      if (environment === "production" && isVercelDomainHost(parsed.hostname)) {
        console.warn(
          `[Nitosi Config] GOOGLE_REDIRECT_URI is still set to legacy Vercel host (${parsed.hostname}) in production; using ${CANONICAL_PRODUCTION_ORIGIN}/api/auth/google/callback instead. Update or remove GOOGLE_REDIRECT_URI in Vercel.`
        );
      }
    } catch (err) {
      if (err instanceof EnvConfigurationError) throw err;
      throw new EnvConfigurationError("Invalid GOOGLE_REDIRECT_URI configuration: malformed URL.", ["GOOGLE_REDIRECT_URI"]);
    }
  }
  const allowedOrigins = getAllowedCorsOrigins();
  return {
    environment,
    hasDatabaseUrl,
    hasGoogleOAuth: Boolean(googleClientId && googleClientSecret),
    appBaseUrl: getAppBaseUrl(),
    allowedOrigins
  };
}
var DEV_TEST_FALLBACK_SESSION_SECRET, KNOWN_PLACEHOLDERS, EnvConfigurationError, CANONICAL_PRODUCTION_ORIGIN, CANONICAL_PRODUCTION_HOST;
var init_env = __esm({
  "src/server/config/env.ts"() {
    init_errorHandler();
    DEV_TEST_FALLBACK_SESSION_SECRET = crypto2.createHash("sha256").update("nitosi-local-dev-and-test-session-secret-v1").digest("hex");
    KNOWN_PLACEHOLDERS = /* @__PURE__ */ new Set([
      "my_session_secret",
      "changeme",
      "secret",
      "replace_me",
      "replace-with-session-secret",
      "dev-secret",
      "test-secret",
      "my_gemini_api_key",
      "my_app_url"
    ]);
    EnvConfigurationError = class extends AppError {
      constructor(message, keys = []) {
        super(500, "SERVER_CONFIGURATION_ERROR", message);
        this.missingOrInvalidKeys = keys;
      }
    };
    CANONICAL_PRODUCTION_ORIGIN = "https://rider.nitosi.ng";
    CANONICAL_PRODUCTION_HOST = "rider.nitosi.ng";
  }
});

// src/server/config/demoConfig.ts
function getDemoDataConfig() {
  const raw = process.env.ENABLE_DEMO_DATA;
  if (raw === void 0 || raw.trim() === "") {
    return {
      enabled: false,
      source: "default_disabled",
      isValid: true,
      configuredValue: null
    };
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true") {
    return {
      enabled: true,
      source: "env",
      isValid: true,
      configuredValue: "true"
    };
  }
  if (normalized === "false") {
    return {
      enabled: false,
      source: "env",
      isValid: true,
      configuredValue: "false"
    };
  }
  if (warnedInvalidValue !== normalized) {
    warnedInvalidValue = normalized;
    emitStructuredLog("warn", "invalid_enable_demo_data_value", {
      configuredValue: raw.trim().slice(0, 32),
      fallbackEnabled: false
    });
  }
  return {
    enabled: false,
    source: "invalid_fail_closed",
    isValid: false,
    configuredValue: raw.trim()
  };
}
function isDemoDataEnabled() {
  return getDemoDataConfig().enabled;
}
var warnedInvalidValue;
var init_demoConfig = __esm({
  "src/server/config/demoConfig.ts"() {
    init_env();
    init_requestLogger();
    warnedInvalidValue = null;
  }
});

// src/server/db/client.ts
import { Pool, types } from "pg";
function wrapPoolClient(client) {
  const executor = {
    async query(sql, params = []) {
      const res = await client.query(sql, params);
      return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
    },
    async queryOne(sql, params = []) {
      const res = await client.query(sql, params);
      return res.rows[0] ?? void 0;
    },
    async execute(sql, params = []) {
      const res = await client.query(sql, params);
      return { rowCount: res.rowCount ?? 0 };
    },
    async exec(sql) {
      await client.query(sql);
    },
    async withTransaction(fn) {
      const savepoint = `sp_${Date.now()}_${Math.floor(Math.random() * 1e4)}`;
      await client.query(`SAVEPOINT ${savepoint}`);
      try {
        const result = await fn(executor);
        await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (err) {
        await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => {
        });
        throw err;
      }
    }
  };
  return executor;
}
function createPgPoolExecutor(connectionString) {
  const config2 = getDatabaseConnectionConfig(connectionString);
  const pool = new Pool({
    connectionString: config2.connectionString,
    ssl: config2.ssl,
    max: config2.maxPoolSize,
    idleTimeoutMillis: config2.idleTimeoutMillis,
    connectionTimeoutMillis: config2.connectionTimeoutMillis,
    allowExitOnIdle: true
  });
  pool.on("error", (err) => {
    emitStructuredLog("error", "postgres_pool_error", {
      errorCategory: "DATABASE_POOL_ERROR",
      message: err.message
    });
  });
  return {
    async query(sql, params = []) {
      const res = await pool.query(sql, params);
      return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
    },
    async queryOne(sql, params = []) {
      const res = await pool.query(sql, params);
      return res.rows[0] ?? void 0;
    },
    async execute(sql, params = []) {
      const res = await pool.query(sql, params);
      return { rowCount: res.rowCount ?? 0 };
    },
    async exec(sql) {
      await pool.query(sql);
    },
    async withTransaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const tx = wrapPoolClient(client);
        const result = await fn(tx);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {
        });
        throw err;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    }
  };
}
function hasDbInstance() {
  return Boolean(dbInstance);
}
function getDb() {
  if (!dbInstance) {
    dbInstance = createPgPoolExecutor();
  }
  return dbInstance;
}
function getDirectDb() {
  if (dbInstance && isTestDbActive) {
    return dbInstance;
  }
  const directUrl = process.env.DIRECT_DATABASE_URL?.trim();
  if (!directUrl) {
    return getDb();
  }
  if (!directDbInstance) {
    directDbInstance = createPgPoolExecutor(directUrl);
  }
  return directDbInstance;
}
async function withTransaction(fn) {
  return getDb().withTransaction(fn);
}
async function checkDatabaseHealth() {
  const started = Date.now();
  await getDb().queryOne("SELECT 1 AS ok");
  return {
    ok: true,
    latencyMs: Date.now() - started
  };
}
function toIso(value) {
  if (!value) return (/* @__PURE__ */ new Date()).toISOString();
  if (value instanceof Date) return value.toISOString();
  const str = String(value);
  const parsed = Date.parse(str);
  return Number.isNaN(parsed) ? str : new Date(parsed).toISOString();
}
function toIsoOrNull(value) {
  if (value === null || value === void 0 || value === "") return null;
  if (value instanceof Date) return value.toISOString();
  const str = String(value);
  const parsed = Date.parse(str);
  return Number.isNaN(parsed) ? str : new Date(parsed).toISOString();
}
function toBool(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized === "true" || normalized === "t" || normalized === "1";
  }
  return false;
}
function toInt(value, fallback = 0) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return fallback;
}
function toNum(value, fallback = 0) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}
function parseJsonColumn(value, fallback) {
  if (value === null || value === void 0) return fallback;
  if (typeof value === "object") return value;
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return fallback;
    }
  }
  return fallback;
}
var dbInstance, directDbInstance, isTestDbActive;
var init_client = __esm({
  "src/server/db/client.ts"() {
    init_env();
    init_requestLogger();
    types.setTypeParser(1184, (val) => new Date(val).toISOString());
    types.setTypeParser(1114, (val) => (/* @__PURE__ */ new Date(val + "Z")).toISOString());
    types.setTypeParser(20, (val) => {
      const parsed = Number(val);
      return Number.isSafeInteger(parsed) ? parsed : val;
    });
    dbInstance = null;
    directDbInstance = null;
    isTestDbActive = false;
  }
});

// src/server/db/migrations.ts
import crypto3 from "node:crypto";
async function isPostGisEnabled(executor) {
  if (!executor && postGisSupportChecked) return postGisEnabled;
  try {
    const db = executor ?? getDb();
    const row = await db.queryOne(
      "SELECT extname FROM pg_extension WHERE extname = 'postgis' LIMIT 1"
    );
    const enabled = Boolean(row);
    if (!executor) {
      postGisEnabled = enabled;
      postGisSupportChecked = true;
    }
    return enabled;
  } catch {
    if (!executor) {
      postGisEnabled = false;
      postGisSupportChecked = true;
    }
    return false;
  }
}
async function ensureOptionalPostGisSpatialIndex(executor) {
  const candidates = executor ? [executor] : process.env.DIRECT_DATABASE_URL?.trim() ? [getDirectDb(), getDb()] : [getDb()];
  for (const db of candidates) {
    try {
      await db.exec("CREATE EXTENSION IF NOT EXISTS postgis");
      await db.exec(
        `ALTER TABLE rider_latest_location
         ADD COLUMN IF NOT EXISTS geo_point geography(Point, 4326)
         GENERATED ALWAYS AS (ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)::geography) STORED`
      );
      await db.exec(
        "CREATE INDEX IF NOT EXISTS idx_rider_latest_location_gist ON rider_latest_location USING GIST (geo_point)"
      );
      postGisSupportChecked = true;
      postGisEnabled = true;
      return true;
    } catch (err) {
      if (isDatabaseConnectivityError(err) && db !== candidates[candidates.length - 1]) {
        continue;
      }
      postGisSupportChecked = true;
      postGisEnabled = false;
      return false;
    }
  }
  postGisSupportChecked = true;
  postGisEnabled = false;
  return false;
}
function computeMigrationChecksum(sql) {
  return crypto3.createHash("sha256").update(sql.trim(), "utf8").digest("hex").slice(0, 16);
}
function splitPostgresStatements(sql) {
  const statements = [];
  let start = 0;
  let i = 0;
  const len = sql.length;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inLineComment = false;
  let blockCommentDepth = 0;
  let dollarTag = null;
  let hasNonTrivia = false;
  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : "";
    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
      }
      i += 1;
      continue;
    }
    if (blockCommentDepth > 0) {
      if (ch === "/" && next === "*") {
        blockCommentDepth += 1;
        i += 2;
        continue;
      }
      if (ch === "*" && next === "/") {
        blockCommentDepth -= 1;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (dollarTag !== null) {
      if (sql.startsWith(dollarTag, i)) {
        i += dollarTag.length;
        dollarTag = null;
        continue;
      }
      hasNonTrivia = true;
      i += 1;
      continue;
    }
    if (inSingleQuote) {
      hasNonTrivia = true;
      if (ch === "'" && next === "'") {
        i += 2;
        continue;
      }
      if (ch === "'") {
        inSingleQuote = false;
      }
      i += 1;
      continue;
    }
    if (inDoubleQuote) {
      hasNonTrivia = true;
      if (ch === '"' && next === '"') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        inDoubleQuote = false;
      }
      i += 1;
      continue;
    }
    if (ch === "-" && next === "-") {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      blockCommentDepth = 1;
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingleQuote = true;
      hasNonTrivia = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDoubleQuote = true;
      hasNonTrivia = true;
      i += 1;
      continue;
    }
    if (ch === "$") {
      const rest = sql.slice(i);
      const tagMatch = rest.match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch) {
        dollarTag = tagMatch[0];
        hasNonTrivia = true;
        i += dollarTag.length;
        continue;
      }
    }
    if (ch === ";") {
      if (hasNonTrivia) {
        const stmt = sql.slice(start, i).trim();
        if (stmt) statements.push(stmt);
      }
      start = i + 1;
      hasNonTrivia = false;
      i += 1;
      continue;
    }
    if (!/\s/.test(ch)) {
      hasNonTrivia = true;
    }
    i += 1;
  }
  if (hasNonTrivia) {
    const tail = sql.slice(start).trim();
    if (tail) statements.push(tail);
  }
  return statements;
}
async function ensureSchemaMigrationsTable(executor) {
  const statements = splitPostgresStatements(SCHEMA_MIGRATIONS_BOOTSTRAP_SQL);
  for (const stmt of statements) {
    await executor.exec(stmt);
  }
}
async function readMigrationRowsReadOnly(db) {
  const regRow = await db.queryOne(
    "SELECT to_regclass('schema_migrations')::text AS tbl"
  );
  if (!regRow?.tbl) {
    return { tableExists: false, hasStatusColumn: false, rows: [] };
  }
  const colRes = await db.query(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'schema_migrations'`
  );
  const colNames = new Set(colRes.rows.map((r) => r.column_name));
  const hasStatusColumn = colNames.has("status");
  if (!hasStatusColumn) {
    const rows2 = await db.query(
      "SELECT id, applied_at FROM schema_migrations"
    );
    return {
      tableExists: true,
      hasStatusColumn: false,
      rows: rows2.rows.map((r) => ({ ...r, status: "APPLIED" }))
    };
  }
  const rows = await db.query(
    `SELECT id, COALESCE(status, 'APPLIED') AS status, applied_at, execution_ms, last_error_code, last_error_message, failing_statement
     FROM schema_migrations`
  );
  return { tableExists: true, hasStatusColumn: true, rows: rows.rows };
}
async function verifyDatabaseSchemaReady(executor, migrations = MIGRATIONS) {
  const db = executor ?? getDb();
  const migrationState = await readMigrationRowsReadOnly(db);
  const rowMap = new Map(migrationState.rows.map((r) => [r.id, r]));
  const appliedMigrations = [];
  const pendingMigrations = [];
  const failedMigrations = [];
  for (const migration of migrations) {
    const row = rowMap.get(migration.id);
    if (!row) {
      pendingMigrations.push(migration.id);
    } else if (row.status === "FAILED") {
      failedMigrations.push({
        id: migration.id,
        code: row.last_error_code || void 0,
        message: row.last_error_message || void 0,
        failingStatement: row.failing_statement || void 0
      });
    } else {
      appliedMigrations.push(migration.id);
    }
  }
  const requiredTables = Object.keys(REQUIRED_SCHEMA_COLUMNS);
  const tableInList = requiredTables.map((t) => `'${t}'`).join(", ");
  const colsRes = await db.query(
    `SELECT table_name, column_name
     FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name IN (${tableInList})`
  );
  const presentByTable = /* @__PURE__ */ new Map();
  for (const row of colsRes.rows) {
    let set = presentByTable.get(row.table_name);
    if (!set) {
      set = /* @__PURE__ */ new Set();
      presentByTable.set(row.table_name, set);
    }
    set.add(row.column_name);
  }
  const missingSchemaObjects = [];
  for (const [tableName, requiredCols] of Object.entries(REQUIRED_SCHEMA_COLUMNS)) {
    const presentCols = presentByTable.get(tableName);
    if (!presentCols) {
      missingSchemaObjects.push(tableName);
      continue;
    }
    for (const col of requiredCols) {
      if (!presentCols.has(col)) {
        missingSchemaObjects.push(`${tableName}.${col}`);
      }
    }
  }
  return {
    ready: migrationState.tableExists && failedMigrations.length === 0 && pendingMigrations.length === 0 && missingSchemaObjects.length === 0,
    appliedMigrations,
    pendingMigrations,
    failedMigrations,
    missingSchemaObjects
  };
}
async function recordMigrationApplied(executor, migration, executionMs) {
  const checksum = computeMigrationChecksum(migration.sql);
  await executor.execute(
    `INSERT INTO schema_migrations (
      id, status, checksum, applied_at, execution_ms, last_error_code, last_error_message, failing_statement, updated_at
    ) VALUES ($1, 'APPLIED', $2, NOW(), $3, NULL, NULL, NULL, NOW())
    ON CONFLICT (id) DO UPDATE SET
      status = 'APPLIED',
      checksum = EXCLUDED.checksum,
      applied_at = NOW(),
      execution_ms = EXCLUDED.execution_ms,
      last_error_code = NULL,
      last_error_message = NULL,
      failing_statement = NULL,
      updated_at = NOW()`,
    [migration.id, checksum, Math.max(0, Math.round(executionMs))]
  );
}
async function recordMigrationFailed(executor, migration, err, executionMs) {
  const checksum = computeMigrationChecksum(migration.sql);
  const safeStatement = err.failingStatement ? err.failingStatement.slice(0, 1200) : null;
  const safeMessage = err.message.slice(0, 1e3);
  await executor.execute(
    `INSERT INTO schema_migrations (
      id, status, checksum, applied_at, execution_ms, last_error_code, last_error_message, failing_statement, updated_at
    ) VALUES ($1, 'FAILED', $2, NOW(), $3, $4, $5, $6, NOW())
    ON CONFLICT (id) DO UPDATE SET
      status = 'FAILED',
      checksum = EXCLUDED.checksum,
      execution_ms = EXCLUDED.execution_ms,
      last_error_code = EXCLUDED.last_error_code,
      last_error_message = EXCLUDED.last_error_message,
      failing_statement = EXCLUDED.failing_statement,
      updated_at = NOW()`,
    [
      migration.id,
      checksum,
      Math.max(0, Math.round(executionMs)),
      err.code ?? null,
      safeMessage,
      safeStatement
    ]
  );
}
async function executeStatementsSequentially(executor, migration) {
  const statements = splitPostgresStatements(migration.sql);
  for (let idx = 0; idx < statements.length; idx += 1) {
    const stmt = statements[idx];
    try {
      await executor.exec(stmt);
    } catch (stmtErr) {
      if (isDatabaseConnectivityError(stmtErr)) {
        throw stmtErr;
      }
      throw new MigrationExecutionError(migration.id, stmtErr, {
        statementIndex: idx + 1,
        failingStatement: stmt
      });
    }
  }
}
async function runMigrationsOnExecutor(db, migrations = MIGRATIONS) {
  const applied = [];
  const skipped = [];
  const preCheck = await readMigrationRowsReadOnly(db);
  if (preCheck.tableExists && preCheck.hasStatusColumn) {
    const appliedSet = new Set(
      preCheck.rows.filter((r) => r.status === "APPLIED").map((r) => r.id)
    );
    if (migrations.every((m) => appliedSet.has(m.id))) {
      return {
        applied: [],
        skipped: migrations.map((m) => m.id)
      };
    }
  }
  let i = 0;
  while (i < migrations.length) {
    const batchStart = i;
    while (i < migrations.length && migrations[i].transactional !== false) {
      i += 1;
    }
    if (i > batchStart) {
      const txBatch = migrations.slice(batchStart, i);
      let pendingFailure = null;
      await db.withTransaction(async (tx) => {
        await tx.queryOne("SELECT pg_advisory_xact_lock($1)", [MIGRATION_ADVISORY_LOCK_KEY]);
        await ensureSchemaMigrationsTable(tx);
        const existingRows = await tx.query(
          "SELECT id, COALESCE(status, 'APPLIED') AS status FROM schema_migrations"
        );
        const appliedSet = new Set(
          existingRows.rows.filter((r) => r.status === "APPLIED").map((r) => r.id)
        );
        for (const migration of txBatch) {
          if (appliedSet.has(migration.id)) {
            skipped.push(migration.id);
            continue;
          }
          const startedAt = Date.now();
          try {
            await tx.withTransaction(async (savepointTx) => {
              await executeStatementsSequentially(savepointTx, migration);
              await recordMigrationApplied(savepointTx, migration, Date.now() - startedAt);
            });
            applied.push(migration.id);
            emitStructuredLog("info", "migration_applied", {
              migrationId: migration.id,
              durationMs: Date.now() - startedAt
            });
          } catch (migrationErr) {
            if (isDatabaseConnectivityError(migrationErr)) {
              throw migrationErr;
            }
            const wrapped = migrationErr instanceof MigrationExecutionError ? migrationErr : new MigrationExecutionError(migration.id, migrationErr);
            await recordMigrationFailed(tx, migration, wrapped, Date.now() - startedAt);
            emitStructuredLog("error", "migration_failed", {
              migrationId: migration.id,
              errorCode: wrapped.code,
              schemaHint: wrapped.schemaHint,
              statementIndex: wrapped.statementIndex,
              message: wrapped.message
            });
            pendingFailure = wrapped;
            break;
          }
        }
      });
      if (pendingFailure) {
        throw pendingFailure;
      }
    }
    if (i < migrations.length && migrations[i].transactional === false) {
      const migration = migrations[i];
      i += 1;
      await ensureSchemaMigrationsTable(db);
      const row = await db.queryOne(
        "SELECT COALESCE(status, 'APPLIED') AS status FROM schema_migrations WHERE id = $1",
        [migration.id]
      );
      if (row && row.status === "APPLIED") {
        skipped.push(migration.id);
        continue;
      }
      const startedAt = Date.now();
      try {
        await executeStatementsSequentially(db, migration);
        await recordMigrationApplied(db, migration, Date.now() - startedAt);
        applied.push(migration.id);
        emitStructuredLog("info", "migration_applied", {
          migrationId: migration.id,
          durationMs: Date.now() - startedAt
        });
      } catch (migrationErr) {
        if (isDatabaseConnectivityError(migrationErr)) {
          throw migrationErr;
        }
        const wrapped = migrationErr instanceof MigrationExecutionError ? migrationErr : new MigrationExecutionError(migration.id, migrationErr);
        await recordMigrationFailed(db, migration, wrapped, Date.now() - startedAt).catch(() => {
        });
        throw wrapped;
      }
    }
  }
  return { applied, skipped };
}
async function runMigrations(executor) {
  if (executor) {
    return runMigrationsOnExecutor(executor, MIGRATIONS);
  }
  const hasDirectUrl = Boolean(process.env.DIRECT_DATABASE_URL?.trim());
  const primary = hasDirectUrl ? getDirectDb() : getDb();
  try {
    return await runMigrationsOnExecutor(primary, MIGRATIONS);
  } catch (err) {
    if (hasDirectUrl && isDatabaseConnectivityError(err)) {
      emitStructuredLog("warn", "migrations_direct_db_fallback_to_pool", {
        errorCode: extractSafeErrorCode(err) || "CONNECTIVITY_ERROR"
      });
      return runMigrationsOnExecutor(getDb(), MIGRATIONS);
    }
    throw err;
  }
}
var MigrationExecutionError, SchemaNotReadyError, INITIAL_POSTGRES_MIGRATION_SQL, PAYMENT_INTEGRITY_MIGRATION_SQL, RIDER_DISPATCH_POSTGIS_MIGRATION_SQL, DEMO_ISOLATION_MIGRATION_SQL, SCHEMA_COLUMN_RECONCILIATION_SQL, RIDER_SCHEMA_AND_REALTIME_RECONCILIATION_SQL, REALTIME_RLS_AND_DIAGNOSTICS_SQL, MIGRATIONS, postGisSupportChecked, postGisEnabled, MIGRATION_ADVISORY_LOCK_KEY, SCHEMA_MIGRATIONS_BOOTSTRAP_SQL, REQUIRED_SCHEMA_COLUMNS;
var init_migrations = __esm({
  "src/server/db/migrations.ts"() {
    init_client();
    init_errorHandler();
    init_requestLogger();
    MigrationExecutionError = class extends Error {
      constructor(migrationId, causeErr, details) {
        const code = extractSafeErrorCode(causeErr);
        const schemaHint = extractSafeSchemaErrorHint(causeErr);
        super(
          `Migration ${migrationId} failed${details?.statementIndex ? ` at statement #${details.statementIndex}` : ""}${code ? ` (${code})` : ""}${schemaHint ? `: ${schemaHint}` : ""}`
        );
        this.migrationId = migrationId;
        this.code = code;
        this.schemaHint = schemaHint;
        this.statementIndex = details?.statementIndex;
        this.failingStatement = details?.failingStatement;
        this.causeErr = causeErr;
      }
    };
    SchemaNotReadyError = class extends Error {
      constructor(report) {
        const failed = report.failedMigrations[0];
        const pending = report.pendingMigrations[0];
        const missing = report.missingSchemaObjects[0];
        const detail = failed ? `migration ${failed.id} is in FAILED state${failed.code ? ` (${failed.code})` : ""}` : pending ? `pending migration ${pending} has not been applied` : missing ? `missing required schema object ${missing}` : "database schema is not ready";
        super(`Database schema requires migrations before serving requests (${detail}). Run npm run db:migrate.`);
        this.code = "SCHEMA_MIGRATION_REQUIRED";
        this.report = report;
      }
    };
    INITIAL_POSTGRES_MIGRATION_SQL = `
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT,
  password_hash TEXT,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  phone_normalized TEXT,
  is_ussd_guest BOOLEAN NOT NULL DEFAULT FALSE,
  role TEXT NOT NULL CHECK (role IN ('CUSTOMER', 'MERCHANT_OWNER', 'MERCHANT_STAFF', 'ADMIN')),
  default_area TEXT NOT NULL DEFAULT 'Oke-Fia',
  saved_address TEXT NOT NULL DEFAULT '',
  notify_sms BOOLEAN NOT NULL DEFAULT TRUE,
  notify_email BOOLEAN NOT NULL DEFAULT TRUE,
  is_suspended BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS full_name TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_normalized TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_ussd_guest BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'CUSTOMER';
ALTER TABLE users ADD COLUMN IF NOT EXISTS default_area TEXT NOT NULL DEFAULT 'Oke-Fia';
ALTER TABLE users ADD COLUMN IF NOT EXISTS saved_address TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_sms BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_email BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_suspended BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower
  ON users (LOWER(email))
  WHERE email IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_phone_normalized
  ON users (phone_normalized)
  WHERE phone_normalized IS NOT NULL;

CREATE TABLE IF NOT EXISTS user_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('CUSTOMER', 'MERCHANT_OWNER', 'MERCHANT_STAFF', 'ADMIN')),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'CUSTOMER';
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_user_sessions_user_active
  ON user_sessions (user_id, revoked_at, expires_at);

CREATE TABLE IF NOT EXISTS organisations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE organisations ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT '';
ALTER TABLE organisations ADD COLUMN IF NOT EXISTS slug TEXT;
ALTER TABLE organisations ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS organisation_memberships (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('MERCHANT_OWNER', 'MERCHANT_STAFF')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organisation_id, user_id)
);

ALTER TABLE organisation_memberships ADD COLUMN IF NOT EXISTS organisation_id TEXT;
ALTER TABLE organisation_memberships ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE organisation_memberships ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'MERCHANT_STAFF';
ALTER TABLE organisation_memberships ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS idx_org_memberships_user_unique
  ON organisation_memberships (user_id);

CREATE TABLE IF NOT EXISTS businesses (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('PHARMACY', 'RESTAURANT', 'LOCAL_BUSINESS')),
  category_label TEXT NOT NULL,
  tagline TEXT NOT NULL,
  description TEXT NOT NULL,
  verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED'
    CHECK (verification_status IN (
      'UNVERIFIED', 'PENDING', 'PENDING_REVIEW', 'VERIFIED', 'REJECTED', 'RESUBMISSION_REQUIRED', 'SUSPENDED'
    )),
  pcn_license_ref TEXT,
  superintendent_pharmacist TEXT,
  area TEXT NOT NULL,
  address TEXT NOT NULL,
  landmark TEXT NOT NULL DEFAULT '',
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  phone TEXT NOT NULL,
  email TEXT NOT NULL,
  hero_image_url TEXT NOT NULL,
  is_featured BOOLEAN NOT NULL DEFAULT FALSE,
  is_demo BOOLEAN NOT NULL DEFAULT FALSE,
  hours_verified BOOLEAN NOT NULL DEFAULT FALSE,
  average_response_minutes INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE businesses ADD COLUMN IF NOT EXISTS organisation_id TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS slug TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS type TEXT NOT NULL DEFAULT 'LOCAL_BUSINESS';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS category_label TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS tagline TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS pcn_license_ref TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS superintendent_pharmacist TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS area TEXT NOT NULL DEFAULT 'Oke-Fia';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS address TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS landmark TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION NOT NULL DEFAULT 7.771;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION NOT NULL DEFAULT 4.556;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS phone TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS email TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS hero_image_url TEXT NOT NULL DEFAULT '';
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS is_featured BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS hours_verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS average_response_minutes INTEGER;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_businesses_type_area ON businesses (type, area);
CREATE INDEX IF NOT EXISTS idx_businesses_org ON businesses (organisation_id);
CREATE INDEX IF NOT EXISTS idx_businesses_pub ON businesses (verification_status, is_demo);
CREATE INDEX IF NOT EXISTS idx_businesses_discovery_cursor ON businesses (verification_status, is_demo, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_businesses_fts ON businesses USING GIN (
  to_tsvector('simple', coalesce(name, '') || ' ' || coalesce(category_label, '') || ' ' || coalesce(tagline, '') || ' ' || coalesce(area, ''))
);
CREATE INDEX IF NOT EXISTS idx_businesses_name_trgm ON businesses USING GIN (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_businesses_category_trgm ON businesses USING GIN (category_label gin_trgm_ops);

CREATE TABLE IF NOT EXISTS business_hours (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  day_of_week INTEGER NOT NULL CHECK (day_of_week >= 0 AND day_of_week <= 6),
  open_time TEXT NOT NULL,
  close_time TEXT NOT NULL,
  is_closed BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (business_id, day_of_week)
);

CREATE TABLE IF NOT EXISTS business_verifications (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  submitted_business_name TEXT NOT NULL DEFAULT '',
  submitted_category TEXT NOT NULL DEFAULT '',
  submitted_address TEXT NOT NULL DEFAULT '',
  submitted_area TEXT NOT NULL DEFAULT '',
  submitted_phone TEXT NOT NULL DEFAULT '',
  submitted_license_ref TEXT NOT NULL DEFAULT '',
  submitted_pharmacist_name TEXT NOT NULL DEFAULT '',
  submitted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  submitted_at TIMESTAMPTZ,
  reviewer_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  decision_status TEXT NOT NULL CHECK (decision_status IN (
    'UNVERIFIED', 'PENDING', 'PENDING_REVIEW', 'VERIFIED', 'REJECTED', 'RESUBMISSION_REQUIRED', 'SUSPENDED'
  )),
  review_note TEXT NOT NULL DEFAULT '',
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE business_verifications ADD COLUMN IF NOT EXISTS business_id TEXT;
ALTER TABLE business_verifications ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ;
ALTER TABLE business_verifications ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
ALTER TABLE business_verifications ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_business_verifications_biz
  ON business_verifications (business_id, reviewed_at DESC, submitted_at DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS business_verification_photos (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  verification_id TEXT REFERENCES business_verifications(id) ON DELETE SET NULL,
  original_filename TEXT NOT NULL,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
  storage_key TEXT NOT NULL UNIQUE,
  uploaded_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE business_verification_photos ADD COLUMN IF NOT EXISTS business_id TEXT;
ALTER TABLE business_verification_photos ADD COLUMN IF NOT EXISTS verification_id TEXT;

CREATE INDEX IF NOT EXISTS idx_verification_photos_biz
  ON business_verification_photos (business_id, verification_id);

CREATE TABLE IF NOT EXISTS business_verification_photo_blobs (
  storage_key TEXT PRIMARY KEY REFERENCES business_verification_photos(storage_key) ON DELETE CASCADE,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS pharmacy_products (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  brand TEXT NOT NULL DEFAULT '',
  generic_name TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  image_url TEXT,
  strength_or_pack TEXT NOT NULL,
  category TEXT NOT NULL,
  requires_pharmacist_review BOOLEAN NOT NULL DEFAULT FALSE,
  requires_prescription BOOLEAN NOT NULL DEFAULT FALSE,
  regulatory_classification TEXT NOT NULL DEFAULT 'NOT_APPROVED'
    CHECK (regulatory_classification IN (
      'ELIGIBLE_ORDINARY',
      'REQUIRES_PHARMACIST_REVIEW',
      'REQUIRES_PRESCRIPTION',
      'PROHIBITED_CONTROLLED',
      'NOT_APPROVED'
    )),
  listing_status TEXT NOT NULL DEFAULT 'PENDING_ADMIN_APPROVAL'
    CHECK (listing_status IN ('ACTIVE', 'PAUSED', 'PENDING_ADMIN_APPROVAL')),
  availability_confidence TEXT NOT NULL DEFAULT 'UNVERIFIED'
    CHECK (availability_confidence IN ('PROVIDER_CONFIRMED', 'AWAITING_CONFIRMATION', 'UNVERIFIED', 'UNAVAILABLE')),
  indicative_price_kobo INTEGER,
  stock_quantity INTEGER NOT NULL DEFAULT 15 CHECK (stock_quantity >= 0),
  last_confirmed_at TIMESTAMPTZ,
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS business_id TEXT;
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT '';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS brand TEXT NOT NULL DEFAULT '';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS generic_name TEXT NOT NULL DEFAULT '';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS image_url TEXT;
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS strength_or_pack TEXT NOT NULL DEFAULT '';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT '';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS requires_pharmacist_review BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS requires_prescription BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS regulatory_classification TEXT NOT NULL DEFAULT 'NOT_APPROVED';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS listing_status TEXT NOT NULL DEFAULT 'PENDING_ADMIN_APPROVAL';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS availability_confidence TEXT NOT NULL DEFAULT 'UNVERIFIED';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS indicative_price_kobo INTEGER;
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS stock_quantity INTEGER NOT NULL DEFAULT 15;
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS last_confirmed_at TIMESTAMPTZ;
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS notes TEXT NOT NULL DEFAULT '';
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE pharmacy_products ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_pharmacy_products_biz ON pharmacy_products (business_id);
CREATE INDEX IF NOT EXISTS idx_pharmacy_products_fts ON pharmacy_products USING GIN (
  to_tsvector('simple', coalesce(name, '') || ' ' || coalesce(brand, '') || ' ' || coalesce(generic_name, '') || ' ' || coalesce(category, ''))
);
CREATE INDEX IF NOT EXISTS idx_pharmacy_products_name_trgm ON pharmacy_products USING GIN (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_pharmacy_products_generic_trgm ON pharmacy_products USING GIN (generic_name gin_trgm_ops);

CREATE TABLE IF NOT EXISTS availability_enquiries (
  id TEXT PRIMARY KEY,
  reference_code TEXT NOT NULL UNIQUE,
  customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  pharmacy_product_id TEXT REFERENCES pharmacy_products(id) ON DELETE SET NULL,
  requested_query TEXT NOT NULL,
  quantity_requested INTEGER NOT NULL DEFAULT 1,
  customer_note TEXT NOT NULL DEFAULT '',
  fulfilment_preference TEXT NOT NULL CHECK (fulfilment_preference IN ('COLLECTION', 'DELIVERY')),
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'RESPONDED', 'CONFIRMED_AVAILABLE', 'UNAVAILABLE', 'EXPIRED', 'CANCELLED')),
  expires_at TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE availability_enquiries ADD COLUMN IF NOT EXISTS business_id TEXT;
ALTER TABLE availability_enquiries ADD COLUMN IF NOT EXISTS customer_id TEXT;
ALTER TABLE availability_enquiries ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'PENDING';

CREATE INDEX IF NOT EXISTS idx_enquiries_biz_status ON availability_enquiries (business_id, status);
CREATE INDEX IF NOT EXISTS idx_enquiries_customer ON availability_enquiries (customer_id);

CREATE TABLE IF NOT EXISTS enquiry_responses (
  id TEXT PRIMARY KEY,
  enquiry_id TEXT NOT NULL UNIQUE REFERENCES availability_enquiries(id) ON DELETE CASCADE,
  responder_user_id TEXT NOT NULL REFERENCES users(id),
  responder_name TEXT NOT NULL,
  status_set TEXT NOT NULL CHECK (status_set IN ('RESPONDED', 'CONFIRMED_AVAILABLE', 'UNAVAILABLE')),
  availability_confidence TEXT NOT NULL CHECK (availability_confidence IN ('PROVIDER_CONFIRMED', 'AWAITING_CONFIRMATION', 'UNVERIFIED', 'UNAVAILABLE')),
  quoted_price_kobo INTEGER,
  collection_ready_text TEXT,
  eligible_for_local_delivery BOOLEAN NOT NULL DEFAULT FALSE,
  pharmacist_note TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS menu_items (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  menu_category TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  price_kobo INTEGER NOT NULL CHECK (price_kobo > 0),
  prep_time_minutes INTEGER NOT NULL DEFAULT 20,
  is_available BOOLEAN NOT NULL DEFAULT TRUE,
  dietary_note TEXT,
  image_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS business_id TEXT;
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS menu_category TEXT NOT NULL DEFAULT '';
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT '';
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS prep_time_minutes INTEGER NOT NULL DEFAULT 20;
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS is_available BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS dietary_note TEXT;
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS image_url TEXT;
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_menu_items_biz ON menu_items (business_id);
CREATE INDEX IF NOT EXISTS idx_menu_items_fts ON menu_items USING GIN (
  to_tsvector('simple', coalesce(name, '') || ' ' || coalesce(menu_category, '') || ' ' || coalesce(description, ''))
);
CREATE INDEX IF NOT EXISTS idx_menu_items_name_trgm ON menu_items USING GIN (name gin_trgm_ops);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  order_number TEXT NOT NULL UNIQUE,
  order_category TEXT NOT NULL DEFAULT 'RESTAURANT' CHECK (order_category IN ('PHARMACY', 'RESTAURANT')),
  customer_id TEXT NOT NULL REFERENCES users(id),
  business_id TEXT NOT NULL REFERENCES businesses(id),
  fulfilment_method TEXT NOT NULL CHECK (fulfilment_method IN ('DELIVERY', 'COLLECTION')),
  delivery_area TEXT NOT NULL,
  delivery_address TEXT NOT NULL,
  delivery_instructions TEXT NOT NULL DEFAULT '',
  requires_pharmacist_confirmation BOOLEAN NOT NULL DEFAULT FALSE,
  requires_prescription_validation BOOLEAN NOT NULL DEFAULT FALSE,
  prescription_reference TEXT,
  prescription_verified BOOLEAN NOT NULL DEFAULT FALSE,
  subtotal_kobo INTEGER NOT NULL,
  delivery_fee_kobo INTEGER NOT NULL,
  service_fee_kobo INTEGER NOT NULL,
  total_kobo INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN (
      'PENDING',
      'AWAITING_PHARMACY_CONFIRMATION',
      'AWAITING_PRESCRIPTION_VERIFICATION',
      'ACCEPTED',
      'PREPARING',
      'READY',
      'READY_FOR_COLLECTION',
      'READY_FOR_DISPATCH',
      'OUT_FOR_DELIVERY',
      'DELIVERED',
      'REJECTED',
      'CANCELLED',
      'PAYMENT_FAILED',
      'REFUND_PENDING',
      'REFUNDED'
    )),
  payment_status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (payment_status IN ('PENDING', 'INITIALIZED', 'PAID', 'FAILED', 'REFUNDED')),
  payment_provider TEXT NOT NULL CHECK (payment_provider IN ('FLUTTERWAVE', 'PAYSTACK')),
  payment_reference TEXT NOT NULL UNIQUE,
  idempotency_key TEXT,
  order_channel TEXT NOT NULL DEFAULT 'WEB' CHECK (order_channel IN ('WEB', 'USSD')),
  ussd_session_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_number TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_category TEXT NOT NULL DEFAULT 'RESTAURANT';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS business_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS requires_pharmacist_confirmation BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS requires_prescription_validation BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS prescription_reference TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS prescription_verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_reference TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_channel TEXT NOT NULL DEFAULT 'WEB';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ussd_session_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE orders ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_orders_biz_status ON orders (business_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders (customer_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_customer_idempotency
  ON orders (customer_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS order_items (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  menu_item_id TEXT REFERENCES menu_items(id),
  pharmacy_product_id TEXT REFERENCES pharmacy_products(id),
  item_name TEXT NOT NULL,
  unit_price_kobo INTEGER NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  line_total_kobo INTEGER NOT NULL,
  CHECK (menu_item_id IS NOT NULL OR pharmacy_product_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items (order_id);

CREATE TABLE IF NOT EXISTS order_status_history (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  actor_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_order_status_history_order ON order_status_history (order_id, created_at ASC);

CREATE TABLE IF NOT EXISTS delivery_partners (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  zone TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS delivery_requests (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  partner_id TEXT NOT NULL REFERENCES delivery_partners(id),
  status TEXT NOT NULL CHECK (status IN ('REQUESTED', 'ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'DELIVERED', 'ISSUE_REPORTED')),
  estimated_minutes INTEGER NOT NULL DEFAULT 30,
  is_approaching_destination BOOLEAN NOT NULL DEFAULT FALSE,
  proof_note TEXT,
  issue_report TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('FLUTTERWAVE', 'PAYSTACK')),
  reference TEXT NOT NULL UNIQUE,
  amount_kobo INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN',
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'INITIALIZED', 'PAID', 'FAILED', 'REFUNDED')),
  gateway_transaction_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payment_webhook_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  reference TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('ENQUIRY', 'ORDER', 'SYSTEM')),
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE notifications ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS is_read BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications (user_id, is_read);

CREATE TABLE IF NOT EXISTS support_tickets (
  id TEXT PRIMARY KEY,
  reference_code TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('ENQUIRY_ISSUE', 'ORDER_DELIVERY', 'VERIFICATION', 'PAYMENT', 'GENERAL')),
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'IN_PROGRESS', 'RESOLVED')),
  resolution_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  actor_id TEXT NOT NULL,
  actor_email TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'SUCCESS' CHECK (outcome IN ('SUCCESS', 'FAILURE')),
  request_id TEXT,
  details TEXT NOT NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS actor_id TEXT NOT NULL DEFAULT '';
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS action TEXT NOT NULL DEFAULT '';
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS outcome TEXT NOT NULL DEFAULT 'SUCCESS';
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS request_id TEXT;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs (action, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs (actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_request_id ON audit_logs (request_id) WHERE request_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS system_configurations (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  description TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS background_jobs (
  id TEXT PRIMARY KEY,
  job_type TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'RUNNING', 'COMPLETED', 'FAILED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  run_at TIMESTAMPTZ NOT NULL,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE background_jobs ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE background_jobs ADD COLUMN IF NOT EXISTS run_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_jobs_status_run ON background_jobs (status, run_at);

CREATE TABLE IF NOT EXISTS analytics_events (
  id TEXT PRIMARY KEY,
  event_name TEXT NOT NULL,
  actor_role TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS oauth_accounts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('GOOGLE')),
  provider_subject TEXT NOT NULL,
  email TEXT NOT NULL,
  email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  avatar_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider, provider_subject)
);

CREATE INDEX IF NOT EXISTS idx_oauth_accounts_user ON oauth_accounts (user_id);

CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  return_route TEXT NOT NULL DEFAULT 'home',
  intent_id TEXT,
  flow_mode TEXT NOT NULL DEFAULT 'popup',
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_oauth_states_expires ON oauth_states (expires_at);

CREATE TABLE IF NOT EXISTS oauth_handoffs (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  intent_id TEXT,
  return_route TEXT NOT NULL DEFAULT 'home',
  is_new_account BOOLEAN NOT NULL DEFAULT FALSE,
  linked_existing_account BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_oauth_handoffs_expires ON oauth_handoffs (expires_at);

CREATE TABLE IF NOT EXISTS purchase_intents (
  id TEXT PRIMARY KEY,
  intent_type TEXT NOT NULL CHECK (intent_type IN ('DIRECT_CHECKOUT', 'CART_CHECKOUT', 'PHARMACY_ENQUIRY')),
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  business_slug TEXT NOT NULL,
  return_route TEXT NOT NULL DEFAULT 'business-detail',
  payload_json JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_purchase_intents_expires ON purchase_intents (expires_at);

CREATE TABLE IF NOT EXISTS ussd_sessions (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'AFRICAS_TALKING',
  provider_session_id TEXT NOT NULL,
  phone_number TEXT NOT NULL,
  service_code TEXT NOT NULL,
  menu_state TEXT NOT NULL,
  context_json JSONB NOT NULL,
  last_input_seq INTEGER NOT NULL DEFAULT 0,
  order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  UNIQUE (provider, provider_session_id)
);

CREATE INDEX IF NOT EXISTS idx_ussd_sessions_phone ON ussd_sessions (phone_number);
CREATE INDEX IF NOT EXISTS idx_ussd_sessions_expires ON ussd_sessions (expires_at);

CREATE TABLE IF NOT EXISTS ussd_callback_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  provider_session_id TEXT NOT NULL,
  input_seq INTEGER NOT NULL,
  raw_text TEXT NOT NULL,
  response_text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider, provider_session_id, input_seq, raw_text)
);

ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE organisations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organisation_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_hours ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_verification_photos ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_verification_photo_blobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE pharmacy_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE availability_enquiries ENABLE ROW LEVEL SECURITY;
ALTER TABLE enquiry_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE menu_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_partners ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE system_configurations ENABLE ROW LEVEL SECURITY;
ALTER TABLE background_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE analytics_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_handoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE ussd_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ussd_callback_events ENABLE ROW LEVEL SECURITY;
`;
    PAYMENT_INTEGRITY_MIGRATION_SQL = `
ALTER TABLE payment_webhook_events ADD COLUMN IF NOT EXISTS reference TEXT NOT NULL DEFAULT '';
ALTER TABLE payments ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS payment_mode TEXT NOT NULL DEFAULT 'LIVE'
    CHECK (payment_mode IN ('LIVE', 'SANDBOX')),
  ADD COLUMN IF NOT EXISTS reconciliation_status TEXT NOT NULL DEFAULT 'NONE'
    CHECK (reconciliation_status IN ('NONE', 'PENDING_RECONCILIATION', 'RECONCILED')),
  ADD COLUMN IF NOT EXISTS reconciliation_note TEXT,
  ADD COLUMN IF NOT EXISTS last_error_code TEXT,
  ADD COLUMN IF NOT EXISTS last_error_message TEXT,
  ADD COLUMN IF NOT EXISTS failed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_payment_webhook_events_ref
  ON payment_webhook_events (reference);

CREATE INDEX IF NOT EXISTS idx_payments_reconciliation
  ON payments (reconciliation_status, status)
  WHERE reconciliation_status <> 'NONE';
`;
    RIDER_DISPATCH_POSTGIS_MIGRATION_SQL = `
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users
  ADD CONSTRAINT users_role_check
  CHECK (role IN ('CUSTOMER', 'MERCHANT_OWNER', 'MERCHANT_STAFF', 'ADMIN', 'RIDER'));

ALTER TABLE user_sessions DROP CONSTRAINT IF EXISTS user_sessions_role_check;
ALTER TABLE user_sessions
  ADD CONSTRAINT user_sessions_role_check
  CHECK (role IN ('CUSTOMER', 'MERCHANT_OWNER', 'MERCHANT_STAFF', 'ADMIN', 'RIDER'));

CREATE TABLE IF NOT EXISTS rider_profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  residential_address TEXT NOT NULL DEFAULT '',
  operating_area TEXT NOT NULL DEFAULT 'Oke-Fia',
  vehicle_type TEXT NOT NULL DEFAULT 'MOTORCYCLE' CHECK (vehicle_type IN ('MOTORCYCLE')),
  plate_number TEXT NOT NULL DEFAULT '',
  vehicle_model TEXT NOT NULL DEFAULT 'Bajaj Boxer BM150',
  emergency_contact_name TEXT NOT NULL DEFAULT '',
  emergency_contact_phone TEXT NOT NULL DEFAULT '',
  verification_status TEXT NOT NULL DEFAULT 'NOT_SUBMITTED'
    CHECK (verification_status IN ('NOT_SUBMITTED', 'PENDING_REVIEW', 'APPROVED', 'REJECTED', 'SUSPENDED')),
  availability_status TEXT NOT NULL DEFAULT 'OFFLINE'
    CHECK (availability_status IN ('OFFLINE', 'ONLINE', 'ON_DELIVERY')),
  operational_state TEXT NOT NULL DEFAULT 'OFFLINE'
    CHECK (operational_state IN (
      'OFFLINE',
      'ONLINE_AVAILABLE',
      'OFFER_RECEIVED',
      'DELIVERY_ACCEPTED',
      'TRAVELLING_TO_PICKUP',
      'AT_PICKUP',
      'TRAVELLING_TO_CUSTOMER',
      'DELIVERY_COMPLETED'
    )),
  location_permission_granted BOOLEAN NOT NULL DEFAULT FALSE,
  approved_at TIMESTAMPTZ,
  approved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  rejected_at TIMESTAMPTZ,
  rejection_reason TEXT,
  suspended_at TIMESTAMPTZ,
  suspension_reason TEXT,
  last_active_at TIMESTAMPTZ,
  idle_since_at TIMESTAMPTZ,
  completed_deliveries_count INTEGER NOT NULL DEFAULT 0,
  declined_offers_count INTEGER NOT NULL DEFAULT 0,
  expired_offers_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS full_name TEXT NOT NULL DEFAULT '';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS phone TEXT NOT NULL DEFAULT '';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS residential_address TEXT NOT NULL DEFAULT '';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS operating_area TEXT NOT NULL DEFAULT 'Oke-Fia';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS vehicle_type TEXT NOT NULL DEFAULT 'MOTORCYCLE';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS plate_number TEXT NOT NULL DEFAULT '';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS vehicle_model TEXT NOT NULL DEFAULT 'Bajaj Boxer BM150';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS emergency_contact_name TEXT NOT NULL DEFAULT '';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS emergency_contact_phone TEXT NOT NULL DEFAULT '';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'NOT_SUBMITTED';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS availability_status TEXT NOT NULL DEFAULT 'OFFLINE';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS operational_state TEXT NOT NULL DEFAULT 'OFFLINE';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS location_permission_granted BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS approved_by TEXT;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS rejection_reason TEXT;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS suspension_reason TEXT;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS idle_since_at TIMESTAMPTZ;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS completed_deliveries_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS declined_offers_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS expired_offers_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_rider_profiles_status
  ON rider_profiles (verification_status, availability_status, operating_area);

CREATE TABLE IF NOT EXISTS rider_verification_documents (
  id TEXT PRIMARY KEY,
  rider_id TEXT NOT NULL REFERENCES rider_profiles(id) ON DELETE CASCADE,
  document_type TEXT NOT NULL CHECK (document_type IN ('MOTORCYCLE_OWNERSHIP', 'PROFILE_PHOTO')),
  original_filename TEXT NOT NULL,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
  storage_path TEXT NOT NULL UNIQUE,
  verification_status TEXT NOT NULL DEFAULT 'PENDING_REVIEW'
    CHECK (verification_status IN ('NOT_SUBMITTED', 'PENDING_REVIEW', 'APPROVED', 'REJECTED', 'SUSPENDED')),
  reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  rejection_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS rider_id TEXT;
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS document_type TEXT NOT NULL DEFAULT 'MOTORCYCLE_OWNERSHIP';
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS original_filename TEXT NOT NULL DEFAULT '';
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS mime_type TEXT NOT NULL DEFAULT 'image/jpeg';
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS size_bytes INTEGER NOT NULL DEFAULT 1;
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS storage_path TEXT;
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'PENDING_REVIEW';
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS reviewed_by TEXT;
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS rejection_reason TEXT;
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_rider_verif_docs_rider
  ON rider_verification_documents (rider_id, created_at DESC);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
    WHERE n.nspname = current_schema()
      AND c.relname = 'rider_verification_documents'
      AND i.indisunique
      AND array_length(i.indkey, 1) = 1
      AND a.attname = 'storage_path'
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS idx_rider_verif_docs_storage_path
      ON rider_verification_documents (storage_path);
  END IF;
EXCEPTION
  WHEN unique_violation THEN
    NULL;
END $$;

CREATE TABLE IF NOT EXISTS rider_verification_photo_blobs (
  storage_path TEXT PRIMARY KEY,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'rider_verification_photo_blobs'::regclass
      AND contype = 'f'
  ) AND EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
    WHERE n.nspname = current_schema()
      AND c.relname = 'rider_verification_documents'
      AND i.indisunique
      AND array_length(i.indkey, 1) = 1
      AND a.attname = 'storage_path'
  ) THEN
    ALTER TABLE rider_verification_photo_blobs
      ADD CONSTRAINT fk_rider_verification_photo_blobs_doc
      FOREIGN KEY (storage_path)
      REFERENCES rider_verification_documents(storage_path)
      ON DELETE CASCADE;
  END IF;
END $$;

ALTER TABLE rider_verification_photo_blobs ADD COLUMN IF NOT EXISTS mime_type TEXT NOT NULL DEFAULT 'image/jpeg';
ALTER TABLE rider_verification_photo_blobs ADD COLUMN IF NOT EXISTS size_bytes INTEGER NOT NULL DEFAULT 1;
ALTER TABLE rider_verification_photo_blobs ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS rider_latest_location (
  rider_id TEXT PRIMARY KEY REFERENCES rider_profiles(id) ON DELETE CASCADE,
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  accuracy_meters DOUBLE PRECISION NOT NULL DEFAULT 15,
  heading_degrees DOUBLE PRECISION,
  speed_mps DOUBLE PRECISION,
  recorded_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  active_delivery_id TEXT
);

ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS accuracy_meters DOUBLE PRECISION NOT NULL DEFAULT 15;
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS heading_degrees DOUBLE PRECISION;
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS speed_mps DOUBLE PRECISION;
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS active_delivery_id TEXT;

CREATE INDEX IF NOT EXISTS idx_rider_latest_location_coords
  ON rider_latest_location (latitude, longitude, received_at DESC);

CREATE TABLE IF NOT EXISTS rider_location_history (
  id TEXT PRIMARY KEY,
  rider_id TEXT NOT NULL REFERENCES rider_profiles(id) ON DELETE CASCADE,
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  accuracy_meters DOUBLE PRECISION NOT NULL DEFAULT 15,
  heading_degrees DOUBLE PRECISION,
  speed_mps DOUBLE PRECISION,
  active_delivery_id TEXT,
  recorded_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS rider_id TEXT;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS accuracy_meters DOUBLE PRECISION NOT NULL DEFAULT 15;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS heading_degrees DOUBLE PRECISION;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS speed_mps DOUBLE PRECISION;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS active_delivery_id TEXT;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_rider_location_history_rider_time
  ON rider_location_history (rider_id, received_at DESC);

ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS partner_id TEXT;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'REQUESTED';
ALTER TABLE delivery_requests ALTER COLUMN partner_id DROP NOT NULL;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS rider_id TEXT REFERENCES rider_profiles(id) ON DELETE SET NULL;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS arrived_pickup_at TIMESTAMPTZ;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS picked_up_at TIMESTAMPTZ;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS arrived_dropoff_at TIMESTAMPTZ;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS emergency_status TEXT;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS estimated_earnings_kobo INTEGER NOT NULL DEFAULT 60000;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS estimated_minutes INTEGER NOT NULL DEFAULT 30;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS is_approaching_destination BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS proof_note TEXT;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS issue_report TEXT;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_delivery_requests_rider
  ON delivery_requests (rider_id, status);

CREATE TABLE IF NOT EXISTS dispatch_cycles (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  current_wave INTEGER NOT NULL DEFAULT 1,
  current_radius_meters INTEGER NOT NULL DEFAULT 2000,
  status TEXT NOT NULL DEFAULT 'SEARCHING'
    CHECK (status IN ('SEARCHING', 'ASSIGNED', 'ESCALATED_TO_OPS', 'CANCELLED', 'EMERGENCY_RESCUE')),
  is_emergency_rescue BOOLEAN NOT NULL DEFAULT FALSE,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  next_wave_at TIMESTAMPTZ,
  assigned_rider_id TEXT REFERENCES rider_profiles(id) ON DELETE SET NULL,
  assigned_at TIMESTAMPTZ,
  escalation_reason TEXT,
  candidates_snapshot_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS order_id TEXT;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS current_wave INTEGER NOT NULL DEFAULT 1;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS current_radius_meters INTEGER NOT NULL DEFAULT 2000;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'SEARCHING';
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS is_emergency_rescue BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS next_wave_at TIMESTAMPTZ;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS assigned_rider_id TEXT;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS escalation_reason TEXT;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS candidates_snapshot_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_dispatch_cycles_active
  ON dispatch_cycles (status, next_wave_at);

CREATE TABLE IF NOT EXISTS delivery_offers (
  id TEXT PRIMARY KEY,
  dispatch_cycle_id TEXT NOT NULL REFERENCES dispatch_cycles(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id TEXT NOT NULL REFERENCES rider_profiles(id) ON DELETE CASCADE,
  dispatch_wave INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED')),
  estimated_pickup_seconds INTEGER NOT NULL,
  estimated_pickup_distance_meters INTEGER NOT NULL,
  estimated_earnings_kobo INTEGER NOT NULL DEFAULT 60000,
  is_emergency_rescue BOOLEAN NOT NULL DEFAULT FALSE,
  ranking_summary TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ,
  declined_at TIMESTAMPTZ
);

ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS dispatch_cycle_id TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS order_id TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS rider_id TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS dispatch_wave INTEGER NOT NULL DEFAULT 1;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS estimated_pickup_seconds INTEGER NOT NULL DEFAULT 300;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS estimated_pickup_distance_meters INTEGER NOT NULL DEFAULT 1000;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS estimated_earnings_kobo INTEGER NOT NULL DEFAULT 60000;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS is_emergency_rescue BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS ranking_summary TEXT NOT NULL DEFAULT '';
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS responded_at TIMESTAMPTZ;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS declined_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_delivery_offers_rider_status
  ON delivery_offers (rider_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_delivery_offers_order_status
  ON delivery_offers (order_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_delivery_offers_unique_active_rider_order
  ON delivery_offers (order_id, rider_id)
  WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS dispatch_audit_events (
  id TEXT PRIMARY KEY,
  dispatch_cycle_id TEXT REFERENCES dispatch_cycles(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  dispatch_wave INTEGER,
  rider_id TEXT REFERENCES rider_profiles(id) ON DELETE SET NULL,
  details_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS dispatch_cycle_id TEXT;
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS order_id TEXT;
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS event_type TEXT NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS dispatch_wave INTEGER;
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS rider_id TEXT;
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS details_json JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_dispatch_audit_order
  ON dispatch_audit_events (order_id, created_at DESC);

CREATE TABLE IF NOT EXISTS emergency_incidents (
  id TEXT PRIMARY KEY,
  rider_id TEXT NOT NULL REFERENCES rider_profiles(id) ON DELETE CASCADE,
  delivery_id TEXT REFERENCES delivery_requests(id) ON DELETE SET NULL,
  order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  incident_type TEXT NOT NULL CHECK (
    incident_type IN ('ACCIDENT', 'MEDICAL', 'VEHICLE_BREAKDOWN', 'SECURITY_THREAT', 'PHARMACY_URGENT_ISSUE')
  ),
  severity TEXT NOT NULL DEFAULT 'CRITICAL' CHECK (severity IN ('HIGH', 'CRITICAL')),
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ACKNOWLEDGED', 'RESCUE_DISPATCHED', 'RESOLVED')),
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  description TEXT NOT NULL,
  rescue_dispatch_triggered BOOLEAN NOT NULL DEFAULT FALSE,
  rescue_offer_id TEXT,
  acknowledged_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  acknowledged_at TIMESTAMPTZ,
  resolved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ,
  resolution_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS rider_id TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS delivery_id TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS order_id TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS incident_type TEXT NOT NULL DEFAULT 'VEHICLE_BREAKDOWN';
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS severity TEXT NOT NULL DEFAULT 'CRITICAL';
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'OPEN';
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS rescue_dispatch_triggered BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS rescue_offer_id TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS acknowledged_by TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMPTZ;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS resolved_by TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS resolution_note TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_emergency_incidents_status
  ON emergency_incidents (status, created_at DESC);

ALTER TABLE rider_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE rider_verification_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE rider_verification_photo_blobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE rider_latest_location ENABLE ROW LEVEL SECURITY;
ALTER TABLE rider_location_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispatch_cycles ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispatch_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE emergency_incidents ENABLE ROW LEVEL SECURITY;
`;
    DEMO_ISOLATION_MIGRATION_SQL = `
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS slug TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'NOT_SUBMITTED';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS availability_status TEXT NOT NULL DEFAULT 'OFFLINE';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_number TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_reference TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS order_id TEXT;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS rider_id TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS order_id TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_users_is_demo ON users (is_demo);
CREATE INDEX IF NOT EXISTS idx_rider_profiles_demo_status
  ON rider_profiles (is_demo, verification_status, availability_status);
CREATE INDEX IF NOT EXISTS idx_orders_is_demo_created
  ON orders (is_demo, created_at DESC);

UPDATE businesses
SET is_demo = TRUE
WHERE slug IN (
  'oluyole-care-pharmacy-oke-fia',
  'alafia-communal-pharmacy-olaiya',
  'ibukun-oluwa-pharmacy-oja-oba',
  'ori-olokun-heritage-kitchen-dada-estate',
  'asawa-contemporary-bistro-lameco',
  'odua-botanical-home-goods-alekuwodo'
);

UPDATE users
SET is_demo = TRUE
WHERE LOWER(email) IN (
  'ada.customer@nitosi.ng',
  'pharmacist@oluyolecare.ng',
  'desk@alafiacommunal.ng',
  'kitchen@oriolokun.ng',
  'orders@asawabistro.ng',
  'rider.tunde@nitosi.ng',
  'rider.sadiq@nitosi.ng',
  'rider.kunle@nitosi.ng',
  'rider.damilola@nitosi.ng'
);

UPDATE rider_profiles
SET is_demo = TRUE
WHERE user_id IN (SELECT id FROM users WHERE is_demo = TRUE);

UPDATE orders
SET is_demo = TRUE
WHERE order_number IN ('ORD-OSG-2081', 'ORD-OSG-3014')
   OR payment_reference LIKE 'FLW-NIT-%-DEMO'
   OR payment_reference LIKE 'PSK-NIT-%-DEMO'
   OR payment_reference LIKE 'SIM-%'
   OR order_number LIKE 'ORD-OPS-%';

UPDATE dispatch_cycles
SET is_demo = TRUE
WHERE order_id IN (SELECT id FROM orders WHERE is_demo = TRUE);

UPDATE emergency_incidents
SET is_demo = TRUE
WHERE rider_id IN (SELECT id FROM rider_profiles WHERE is_demo = TRUE)
   OR order_id IN (SELECT id FROM orders WHERE is_demo = TRUE);
`;
    SCHEMA_COLUMN_RECONCILIATION_SQL = `
ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS full_name TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_normalized TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_ussd_guest BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'CUSTOMER';
ALTER TABLE users ADD COLUMN IF NOT EXISTS default_area TEXT NOT NULL DEFAULT 'Oke-Fia';
ALTER TABLE users ADD COLUMN IF NOT EXISTS saved_address TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_sms BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_email BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_suspended BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'CUSTOMER';
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE businesses ADD COLUMN IF NOT EXISTS is_featured BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS hours_verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS average_response_minutes INTEGER;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS pcn_license_ref TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS superintendent_pharmacist TEXT;
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS landmark TEXT NOT NULL DEFAULT '';

ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_category TEXT NOT NULL DEFAULT 'RESTAURANT';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_channel TEXT NOT NULL DEFAULT 'WEB';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ussd_session_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS outcome TEXT NOT NULL DEFAULT 'SUCCESS';
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS request_id TEXT;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS operational_state TEXT NOT NULL DEFAULT 'OFFLINE';
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS location_permission_granted BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS idle_since_at TIMESTAMPTZ;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS completed_deliveries_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS declined_offers_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS expired_offers_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rider_profiles ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
`;
    RIDER_SCHEMA_AND_REALTIME_RECONCILIATION_SQL = `
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS rider_id TEXT;
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS document_type TEXT NOT NULL DEFAULT 'MOTORCYCLE_OWNERSHIP';
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS original_filename TEXT NOT NULL DEFAULT '';
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS mime_type TEXT NOT NULL DEFAULT 'image/jpeg';
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS size_bytes INTEGER NOT NULL DEFAULT 1;
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS storage_path TEXT;
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'PENDING_REVIEW';
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS reviewed_by TEXT;
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS rejection_reason TEXT;
ALTER TABLE rider_verification_documents ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_rider_verif_docs_rider
  ON rider_verification_documents (rider_id, created_at DESC);

ALTER TABLE rider_verification_photo_blobs ADD COLUMN IF NOT EXISTS mime_type TEXT NOT NULL DEFAULT 'image/jpeg';
ALTER TABLE rider_verification_photo_blobs ADD COLUMN IF NOT EXISTS size_bytes INTEGER NOT NULL DEFAULT 1;
ALTER TABLE rider_verification_photo_blobs ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS accuracy_meters DOUBLE PRECISION NOT NULL DEFAULT 15;
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS heading_degrees DOUBLE PRECISION;
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS speed_mps DOUBLE PRECISION;
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE rider_latest_location ADD COLUMN IF NOT EXISTS active_delivery_id TEXT;

CREATE INDEX IF NOT EXISTS idx_rider_latest_location_coords
  ON rider_latest_location (latitude, longitude, received_at DESC);

ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS rider_id TEXT;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS accuracy_meters DOUBLE PRECISION NOT NULL DEFAULT 15;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS heading_degrees DOUBLE PRECISION;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS speed_mps DOUBLE PRECISION;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS active_delivery_id TEXT;
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE rider_location_history ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_rider_location_history_rider_time
  ON rider_location_history (rider_id, received_at DESC);

ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS estimated_minutes INTEGER NOT NULL DEFAULT 30;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS is_approaching_destination BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS proof_note TEXT;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS issue_report TEXT;
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE delivery_requests ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS current_wave INTEGER NOT NULL DEFAULT 1;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS current_radius_meters INTEGER NOT NULL DEFAULT 2000;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS assigned_rider_id TEXT;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS escalation_reason TEXT;

ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS dispatch_cycle_id TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS dispatch_wave INTEGER NOT NULL DEFAULT 1;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS estimated_pickup_seconds INTEGER NOT NULL DEFAULT 300;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS estimated_pickup_distance_meters INTEGER NOT NULL DEFAULT 1000;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS estimated_earnings_kobo INTEGER NOT NULL DEFAULT 60000;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS is_emergency_rescue BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS ranking_summary TEXT NOT NULL DEFAULT '';
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS responded_at TIMESTAMPTZ;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS declined_at TIMESTAMPTZ;

ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS dispatch_cycle_id TEXT;
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS event_type TEXT NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS dispatch_wave INTEGER;
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS rider_id TEXT;
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS details_json JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE dispatch_audit_events ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_dispatch_audit_order
  ON dispatch_audit_events (order_id, created_at DESC);

ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS delivery_id TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS incident_type TEXT NOT NULL DEFAULT 'VEHICLE_BREAKDOWN';
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS severity TEXT NOT NULL DEFAULT 'CRITICAL';
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS acknowledged_by TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMPTZ;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS resolved_by TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS resolution_note TEXT;
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE emergency_incidents ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_emergency_incidents_status
  ON emergency_incidents (status, created_at DESC);

ALTER TABLE order_status_history ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE INDEX IF NOT EXISTS idx_order_status_history_order
  ON order_status_history (order_id, created_at ASC);

ALTER TABLE business_verification_photos ADD COLUMN IF NOT EXISTS original_filename TEXT NOT NULL DEFAULT '';
ALTER TABLE business_verification_photos ADD COLUMN IF NOT EXISTS mime_type TEXT NOT NULL DEFAULT 'image/jpeg';
ALTER TABLE business_verification_photos ADD COLUMN IF NOT EXISTS size_bytes INTEGER NOT NULL DEFAULT 1;
ALTER TABLE business_verification_photos ADD COLUMN IF NOT EXISTS storage_key TEXT;
ALTER TABLE business_verification_photos ADD COLUMN IF NOT EXISTS uploaded_by TEXT;
ALTER TABLE business_verification_photos ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE payments ADD COLUMN IF NOT EXISTS gateway_transaction_id TEXT;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'NGN';
ALTER TABLE payments ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE payments ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'realtime'
      AND table_name = 'messages'
  ) THEN
    BEGIN
      ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;

      DROP POLICY IF EXISTS nitosi_rider_private_realtime_read ON realtime.messages;
      CREATE POLICY nitosi_rider_private_realtime_read
        ON realtime.messages
        FOR SELECT
        TO authenticated
        USING (
          realtime.topic() = ('rider:' || COALESCE(auth.jwt() ->> 'rider_id', ''))
        );
    EXCEPTION
      WHEN insufficient_privilege OR undefined_function OR undefined_object THEN
        NULL;
    END;
  END IF;
END $$;
`;
    REALTIME_RLS_AND_DIAGNOSTICS_SQL = `
DO $$
DECLARE
  v_rls_enabled BOOLEAN;
BEGIN
  SELECT c.relrowsecurity
    INTO v_rls_enabled
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'realtime'
     AND c.relname = 'messages'
   LIMIT 1;

  IF FOUND AND COALESCE(v_rls_enabled, FALSE) = FALSE THEN
    BEGIN
      ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
    EXCEPTION
      WHEN insufficient_privilege OR undefined_table OR undefined_object THEN
        RAISE NOTICE 'Skipped ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY due to role privileges.';
    END;
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'realtime'
      AND table_name = 'messages'
  ) THEN
    BEGIN
      DROP POLICY IF EXISTS nitosi_rider_private_realtime_read ON realtime.messages;
      CREATE POLICY nitosi_rider_private_realtime_read
        ON realtime.messages
        FOR SELECT
        TO authenticated
        USING (
          realtime.topic() = ('rider:' || COALESCE(auth.jwt() ->> 'rider_id', ''))
        );
    EXCEPTION
      WHEN insufficient_privilege OR undefined_function OR undefined_object THEN
        RAISE NOTICE 'Could not create realtime.messages SELECT policy from migration role; run CREATE POLICY in Supabase SQL Editor.';
    END;
  END IF;
END $$;
`;
    MIGRATIONS = [
      {
        id: "001_initial_nitosi_postgres",
        sql: INITIAL_POSTGRES_MIGRATION_SQL,
        transactional: true
      },
      {
        id: "002_payment_integrity_and_reconciliation",
        sql: PAYMENT_INTEGRITY_MIGRATION_SQL,
        transactional: true
      },
      {
        id: "003_rider_dispatch_postgis",
        sql: RIDER_DISPATCH_POSTGIS_MIGRATION_SQL,
        transactional: true
      },
      {
        id: "004_demo_record_isolation",
        sql: DEMO_ISOLATION_MIGRATION_SQL,
        transactional: true
      },
      {
        id: "005_schema_column_reconciliation",
        sql: SCHEMA_COLUMN_RECONCILIATION_SQL,
        transactional: true
      },
      {
        id: "006_rider_schema_and_realtime_reconciliation",
        sql: RIDER_SCHEMA_AND_REALTIME_RECONCILIATION_SQL,
        transactional: true
      },
      {
        id: "007_realtime_rls_and_diagnostics",
        sql: REALTIME_RLS_AND_DIAGNOSTICS_SQL,
        transactional: true
      },
      {
        id: "008_dispatch_source_and_audit",
        sql: `
ALTER TABLE delivery_offers
  ADD COLUMN IF NOT EXISTS dispatch_source TEXT NOT NULL DEFAULT 'AUTO_WAVE';

ALTER TABLE delivery_offers
  ADD COLUMN IF NOT EXISTS dispatched_by_admin_id TEXT;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_delivery_offers_dispatch_source'
  ) THEN
    ALTER TABLE delivery_offers
      ADD CONSTRAINT chk_delivery_offers_dispatch_source
      CHECK (dispatch_source IN ('AUTO_WAVE', 'MANUAL_ADMIN', 'EMERGENCY_RESCUE', 'RECOVERY_RETRY'));
  END IF;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_delivery_offers_dispatched_by_admin'
  ) THEN
    ALTER TABLE delivery_offers
      ADD CONSTRAINT fk_delivery_offers_dispatched_by_admin
      FOREIGN KEY (dispatched_by_admin_id) REFERENCES users(id) ON DELETE SET NULL;
  END IF;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

WITH ranked_pending AS (
  SELECT id,
         ROW_NUMBER() OVER (PARTITION BY order_id, rider_id ORDER BY created_at DESC, id DESC) AS rn
  FROM delivery_offers
  WHERE status = 'PENDING'
)
UPDATE delivery_offers
SET status = 'CANCELLED',
    responded_at = COALESCE(responded_at, NOW())
WHERE id IN (SELECT id FROM ranked_pending WHERE rn > 1);

CREATE UNIQUE INDEX IF NOT EXISTS idx_delivery_offers_one_pending_per_order_rider
  ON delivery_offers (order_id, rider_id)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_delivery_offers_dispatch_source
  ON delivery_offers (dispatch_source, status, created_at DESC);
`,
        transactional: true
      },
      {
        id: "009_reconcile_delivery_offers_legacy_columns",
        sql: `
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'delivery_offers'
      AND column_name = 'assignment_id'
      AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE delivery_offers ALTER COLUMN assignment_id DROP NOT NULL;
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'delivery_requests'
      AND column_name = 'partner_id'
      AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE delivery_requests ALTER COLUMN partner_id DROP NOT NULL;
  END IF;
END $$;

ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS dispatch_cycle_id TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS order_id TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS rider_id TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS dispatch_wave INTEGER NOT NULL DEFAULT 1;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS dispatch_source TEXT NOT NULL DEFAULT 'AUTO_WAVE';
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS dispatched_by_admin_id TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS estimated_pickup_seconds INTEGER NOT NULL DEFAULT 300;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS estimated_pickup_distance_meters INTEGER NOT NULL DEFAULT 1000;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS estimated_earnings_kobo INTEGER NOT NULL DEFAULT 60000;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS is_emergency_rescue BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS ranking_summary TEXT NOT NULL DEFAULT '';
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS responded_at TIMESTAMPTZ;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ;
ALTER TABLE delivery_offers ADD COLUMN IF NOT EXISTS declined_at TIMESTAMPTZ;

ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS next_wave_at TIMESTAMPTZ;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS candidates_snapshot_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE dispatch_cycles ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

DO $$
DECLARE
  col_rec RECORD;
  is_canonical BOOLEAN;
BEGIN
  FOR col_rec IN
    SELECT c.table_name, c.column_name
    FROM information_schema.columns c
    WHERE c.table_schema = current_schema()
      AND c.table_name IN ('delivery_offers', 'dispatch_cycles', 'delivery_requests', 'dispatch_audit_events')
      AND c.is_nullable = 'NO'
      AND c.column_default IS NULL
      AND COALESCE(c.is_identity, 'NO') = 'NO'
      AND COALESCE(c.is_generated, 'NEVER') = 'NEVER'
      AND c.column_name <> 'id'
      AND NOT EXISTS (
        SELECT 1
        FROM pg_constraint con
        JOIN pg_class tbl ON tbl.oid = con.conrelid
        JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
        JOIN pg_attribute att ON att.attrelid = tbl.oid AND att.attnum = ANY(con.conkey)
        WHERE ns.nspname = current_schema()
          AND tbl.relname = c.table_name
          AND con.contype = 'p'
          AND att.attname = c.column_name
      )
  LOOP
    is_canonical := (
      (col_rec.table_name = 'delivery_offers' AND col_rec.column_name IN (
        'dispatch_cycle_id', 'order_id', 'rider_id', 'dispatch_wave', 'status',
        'estimated_pickup_seconds', 'estimated_pickup_distance_meters', 'estimated_earnings_kobo',
        'is_emergency_rescue', 'ranking_summary', 'dispatch_source', 'created_at', 'expires_at'
      ))
      OR (col_rec.table_name = 'dispatch_cycles' AND col_rec.column_name IN (
        'order_id', 'current_wave', 'current_radius_meters', 'status',
        'is_emergency_rescue', 'is_demo', 'candidates_snapshot_json', 'started_at', 'updated_at'
      ))
      OR (col_rec.table_name = 'delivery_requests' AND col_rec.column_name IN (
        'order_id', 'status', 'estimated_minutes', 'is_approaching_destination',
        'estimated_earnings_kobo', 'created_at', 'updated_at'
      ))
      OR (col_rec.table_name = 'dispatch_audit_events' AND col_rec.column_name IN (
        'order_id', 'event_type', 'details_json', 'created_at'
      ))
    );

    IF NOT is_canonical THEN
      EXECUTE format(
        'ALTER TABLE %I ALTER COLUMN %I DROP NOT NULL',
        col_rec.table_name,
        col_rec.column_name
      );
    END IF;
  END LOOP;
END $$;

DO $$
DECLARE
  con_rec RECORD;
  def_lower TEXT;
BEGIN
  FOR con_rec IN
    SELECT tbl.relname AS table_name, con.conname AS constraint_name, pg_get_constraintdef(con.oid) AS def
    FROM pg_constraint con
    JOIN pg_class tbl ON tbl.oid = con.conrelid
    JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
    WHERE ns.nspname = current_schema()
      AND con.contype = 'c'
      AND tbl.relname IN ('delivery_offers', 'dispatch_cycles', 'delivery_requests')
  LOOP
    def_lower := lower(COALESCE(con_rec.def, ''));
    IF (con_rec.table_name = 'delivery_offers' AND (def_lower LIKE '%status%' OR def_lower LIKE '%dispatch_source%'))
       OR (con_rec.table_name = 'dispatch_cycles' AND def_lower LIKE '%status%')
       OR (con_rec.table_name = 'delivery_requests' AND def_lower LIKE '%status%') THEN
      EXECUTE format(
        'ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I',
        con_rec.table_name,
        con_rec.constraint_name
      );
    END IF;
  END LOOP;
END $$;

DO $$ BEGIN
  ALTER TABLE delivery_offers
    ADD CONSTRAINT delivery_offers_status_check
    CHECK (status IN ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE delivery_offers
    ADD CONSTRAINT chk_delivery_offers_dispatch_source
    CHECK (dispatch_source IN ('AUTO_WAVE', 'MANUAL_ADMIN', 'EMERGENCY_RESCUE', 'RECOVERY_RETRY'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE dispatch_cycles
    ADD CONSTRAINT dispatch_cycles_status_check
    CHECK (status IN ('SEARCHING', 'ASSIGNED', 'ESCALATED_TO_OPS', 'CANCELLED', 'EMERGENCY_RESCUE'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE delivery_requests
    ADD CONSTRAINT delivery_requests_status_check
    CHECK (status IN ('REQUESTED', 'ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'DELIVERED', 'ISSUE_REPORTED'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

UPDATE dispatch_cycles dc
SET status = 'ESCALATED_TO_OPS',
    escalation_reason = COALESCE(dc.escalation_reason, 'Recovered stranded dispatch cycle for retry.'),
    next_wave_at = COALESCE(dc.next_wave_at, NOW()),
    updated_at = NOW()
WHERE dc.status IN ('SEARCHING', 'EMERGENCY_RESCUE')
  AND dc.next_wave_at IS NULL
  AND dc.assigned_rider_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM delivery_offers df
    WHERE df.dispatch_cycle_id = dc.id AND df.status = 'PENDING'
  );
`,
        transactional: true
      },
      {
        id: "010_auth_otp_and_email_verification",
        sql: `
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS auth_otp_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('EMAIL_VERIFY', 'PASSWORD_RESET')),
  code_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  requested_ip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_auth_otp_lookup
  ON auth_otp_codes (LOWER(email), purpose, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_auth_otp_user
  ON auth_otp_codes (user_id, purpose, created_at DESC);

ALTER TABLE auth_otp_codes ENABLE ROW LEVEL SECURITY;
`,
        transactional: true
      }
    ];
    postGisSupportChecked = false;
    postGisEnabled = false;
    MIGRATION_ADVISORY_LOCK_KEY = 72839104;
    SCHEMA_MIGRATIONS_BOOTSTRAP_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'APPLIED',
  checksum TEXT,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  execution_ms INTEGER,
  last_error_code TEXT,
  last_error_message TEXT,
  failing_statement TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'APPLIED';
ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT;
ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS execution_ms INTEGER;
ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS last_error_code TEXT;
ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS last_error_message TEXT;
ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS failing_statement TEXT;
ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
`;
    REQUIRED_SCHEMA_COLUMNS = {
      users: ["id", "email", "password_hash", "role", "phone_normalized", "is_ussd_guest", "is_suspended", "is_demo", "created_at"],
      user_sessions: ["id", "user_id", "role", "expires_at", "revoked_at", "created_at"],
      businesses: ["id", "verification_status", "is_demo", "created_at"],
      orders: ["id", "order_number", "payment_reference", "is_demo", "created_at"],
      rider_profiles: ["id", "user_id", "verification_status", "availability_status", "operational_state", "is_demo", "created_at"],
      rider_verification_documents: ["id", "rider_id", "storage_path", "created_at"],
      rider_latest_location: ["rider_id", "latitude", "longitude", "received_at"],
      rider_location_history: ["id", "rider_id", "received_at"],
      delivery_requests: ["id", "order_id", "rider_id", "status", "created_at"],
      dispatch_cycles: ["id", "order_id", "status", "is_demo"],
      delivery_offers: ["id", "order_id", "rider_id", "status", "dispatch_source", "dispatched_by_admin_id", "created_at", "expires_at"],
      dispatch_audit_events: ["id", "order_id", "event_type", "created_at"],
      emergency_incidents: ["id", "rider_id", "status", "is_demo", "created_at"],
      audit_logs: ["id", "event_id", "request_id", "outcome", "created_at"]
    };
  }
});

// src/server/db/reconcileRiderConstraints.ts
function isCanonicalRequiredColumn(table, column) {
  if (!table || !column) return false;
  const cols = CANONICAL_REQUIRED_COLUMNS[table];
  return cols ? cols.has(column) : false;
}
function registerRiderSchemaCacheResetListener(listener) {
  resetListeners.push(listener);
}
function quoteIdent(ident) {
  return `"${ident.replace(/"/g, '""')}"`;
}
async function reconcileRiderTableConstraints() {
  if (reconciledOnce) return;
  if (reconcileInFlight) return reconcileInFlight;
  reconcileInFlight = (async () => {
    const db = process.env.DIRECT_DATABASE_URL?.trim() ? getDirectDb() : getDb();
    try {
      const tableListSql = TARGET_TABLES.map((t) => `'${t}'`).join(", ");
      const existingConstraints = await db.query(
        `SELECT c.relname AS table_name,
                con.conname AS constraint_name,
                pg_get_constraintdef(con.oid) AS definition
         FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = current_schema()
           AND con.contype = 'c'
           AND c.relname IN (${tableListSql})`
      );
      for (const row of existingConstraints.rows) {
        const defLower = (row.definition || "").toLowerCase();
        const isTargeted = RIDER_CONSTRAINT_KEYWORDS.some((kw) => defLower.includes(kw));
        if (!isTargeted) continue;
        await db.exec(
          `ALTER TABLE ${quoteIdent(row.table_name)} DROP CONSTRAINT IF EXISTS ${quoteIdent(row.constraint_name)}`
        ).catch(() => {
        });
      }
      const shortCols = await db.query(
        `SELECT table_name, column_name
         FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name IN (${tableListSql})
           AND character_maximum_length IS NOT NULL
           AND character_maximum_length < 255`
      );
      for (const col of shortCols.rows) {
        const shouldWiden = WIDEN_TEXT_COLUMNS.some(
          (target) => target.table === col.table_name && target.column === col.column_name
        );
        if (!shouldWiden) continue;
        await db.exec(
          `ALTER TABLE ${quoteIdent(col.table_name)} ALTER COLUMN ${quoteIdent(col.column_name)} TYPE TEXT`
        ).catch(() => {
        });
      }
      const requiredCols = await db.query(
        `SELECT table_name, column_name
         FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name IN (${tableListSql})
           AND is_nullable = 'NO'
           AND column_default IS NULL`
      );
      let relaxedNotNullCount = 0;
      for (const col of requiredCols.rows) {
        if (isCanonicalRequiredColumn(col.table_name, col.column_name)) continue;
        await db.exec(
          `ALTER TABLE ${quoteIdent(col.table_name)} ALTER COLUMN ${quoteIdent(col.column_name)} DROP NOT NULL`
        ).then(() => {
          relaxedNotNullCount += 1;
        }).catch(() => {
        });
      }
      for (const spec of CANONICAL_CONSTRAINTS) {
        await db.exec(
          `ALTER TABLE ${quoteIdent(spec.table)} ADD CONSTRAINT ${quoteIdent(spec.name)} ${spec.checkSql}`
        ).catch(() => {
        });
      }
      reconciledOnce = true;
      for (const listener of resetListeners) {
        listener();
      }
      emitStructuredLog("warn", "rider_constraints_reconciled", {
        droppedScanned: existingConstraints.rows.length,
        widenedColumns: shortCols.rows.length,
        relaxedNotNullCount
      });
    } finally {
      reconcileInFlight = null;
    }
  })();
  return reconcileInFlight;
}
var reconciledOnce, reconcileInFlight, TARGET_TABLES, RIDER_CONSTRAINT_KEYWORDS, WIDEN_TEXT_COLUMNS, CANONICAL_CONSTRAINTS, CANONICAL_REQUIRED_COLUMNS, resetListeners;
var init_reconcileRiderConstraints = __esm({
  "src/server/db/reconcileRiderConstraints.ts"() {
    init_client();
    init_requestLogger();
    reconciledOnce = false;
    reconcileInFlight = null;
    TARGET_TABLES = [
      "users",
      "user_sessions",
      "rider_profiles",
      "rider_verification_documents",
      "rider_verification_photo_blobs"
    ];
    RIDER_CONSTRAINT_KEYWORDS = [
      "role",
      "vehicle_type",
      "verification_status",
      "availability_status",
      "operational_state",
      "document_type",
      "mime_type",
      "size_bytes",
      "plate_number",
      "vehicle_model",
      "operating_area",
      "phone",
      "full_name",
      "email"
    ];
    WIDEN_TEXT_COLUMNS = [
      { table: "users", column: "email" },
      { table: "users", column: "full_name" },
      { table: "users", column: "phone" },
      { table: "users", column: "default_area" },
      { table: "users", column: "saved_address" },
      { table: "rider_profiles", column: "full_name" },
      { table: "rider_profiles", column: "phone" },
      { table: "rider_profiles", column: "residential_address" },
      { table: "rider_profiles", column: "operating_area" },
      { table: "rider_profiles", column: "plate_number" },
      { table: "rider_profiles", column: "vehicle_model" },
      { table: "rider_profiles", column: "emergency_contact_name" },
      { table: "rider_profiles", column: "emergency_contact_phone" },
      { table: "rider_verification_documents", column: "original_filename" },
      { table: "rider_verification_documents", column: "storage_path" },
      { table: "rider_verification_photo_blobs", column: "storage_path" }
    ];
    CANONICAL_CONSTRAINTS = [
      {
        table: "users",
        name: "users_role_check",
        checkSql: "CHECK (role IN ('CUSTOMER', 'MERCHANT_OWNER', 'MERCHANT_STAFF', 'ADMIN', 'RIDER'))"
      },
      {
        table: "user_sessions",
        name: "user_sessions_role_check",
        checkSql: "CHECK (role IN ('CUSTOMER', 'MERCHANT_OWNER', 'MERCHANT_STAFF', 'ADMIN', 'RIDER'))"
      },
      {
        table: "rider_profiles",
        name: "rider_profiles_vehicle_type_check",
        checkSql: "CHECK (vehicle_type IN ('MOTORCYCLE'))"
      },
      {
        table: "rider_profiles",
        name: "rider_profiles_verification_status_check",
        checkSql: "CHECK (verification_status IN ('NOT_SUBMITTED', 'PENDING_REVIEW', 'APPROVED', 'REJECTED', 'SUSPENDED'))"
      },
      {
        table: "rider_profiles",
        name: "rider_profiles_availability_status_check",
        checkSql: "CHECK (availability_status IN ('OFFLINE', 'ONLINE', 'ON_DELIVERY'))"
      },
      {
        table: "rider_profiles",
        name: "rider_profiles_operational_state_check",
        checkSql: "CHECK (operational_state IN ('OFFLINE', 'ONLINE_AVAILABLE', 'OFFER_RECEIVED', 'DELIVERY_ACCEPTED', 'TRAVELLING_TO_PICKUP', 'AT_PICKUP', 'TRAVELLING_TO_CUSTOMER', 'DELIVERY_COMPLETED'))"
      },
      {
        table: "rider_verification_documents",
        name: "rider_verification_documents_document_type_check",
        checkSql: "CHECK (document_type IN ('MOTORCYCLE_OWNERSHIP', 'PROFILE_PHOTO'))"
      },
      {
        table: "rider_verification_documents",
        name: "rider_verification_documents_mime_type_check",
        checkSql: "CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp'))"
      },
      {
        table: "rider_verification_documents",
        name: "rider_verification_documents_size_bytes_check",
        checkSql: "CHECK (size_bytes > 0 AND size_bytes <= 5242880)"
      },
      {
        table: "rider_verification_documents",
        name: "rider_verification_documents_verification_status_check",
        checkSql: "CHECK (verification_status IN ('NOT_SUBMITTED', 'PENDING_REVIEW', 'APPROVED', 'REJECTED', 'SUSPENDED'))"
      },
      {
        table: "rider_verification_photo_blobs",
        name: "rider_verification_photo_blobs_mime_type_check",
        checkSql: "CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp'))"
      },
      {
        table: "rider_verification_photo_blobs",
        name: "rider_verification_photo_blobs_size_bytes_check",
        checkSql: "CHECK (size_bytes > 0 AND size_bytes <= 5242880)"
      }
    ];
    CANONICAL_REQUIRED_COLUMNS = {
      users: /* @__PURE__ */ new Set(["id", "full_name", "phone", "role"]),
      user_sessions: /* @__PURE__ */ new Set(["id", "user_id", "role", "expires_at"]),
      rider_profiles: /* @__PURE__ */ new Set(["id", "user_id", "full_name", "phone"]),
      rider_verification_documents: /* @__PURE__ */ new Set([
        "id",
        "rider_id",
        "document_type",
        "original_filename",
        "mime_type",
        "size_bytes",
        "storage_path",
        "verification_status"
      ]),
      rider_verification_photo_blobs: /* @__PURE__ */ new Set(["storage_path", "mime_type", "size_bytes", "data"])
    };
    resetListeners = [];
  }
});

// src/server/middleware/auth.ts
import crypto4 from "node:crypto";
function hashPassword(password) {
  const salt = crypto4.randomBytes(16).toString("hex");
  const derived = crypto4.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}
function verifyPassword(password, storedHash) {
  const parts = storedHash.split(":");
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  try {
    const keyBuf = Buffer.from(keyHex, "hex");
    const derivedBuf = crypto4.scryptSync(password, salt, 64);
    if (keyBuf.length !== derivedBuf.length) return false;
    return crypto4.timingSafeEqual(keyBuf, derivedBuf);
  } catch {
    return false;
  }
}
async function signAuthToken(userId, role, executor) {
  const secret = getRequiredSessionSecret();
  const sid = crypto4.randomUUID();
  const nowMs = Date.now();
  const expMs = nowMs + SESSION_TTL_MS;
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(expMs).toISOString();
  const db = executor ?? getDb();
  await db.execute(
    `INSERT INTO user_sessions (id, user_id, role, expires_at, revoked_at, created_at)
     VALUES ($1, $2, $3, $4, NULL, $5)`,
    [sid, userId, role, expiresAt, createdAt]
  );
  const payload = {
    sub: userId,
    role,
    sid,
    iat: nowMs,
    exp: expMs
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto4.createHmac("sha256", secret).update(payloadB64).digest("base64url");
  return `${payloadB64}.${sig}`;
}
function verifyAuthTokenSignature(token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  if (!payloadB64 || !sig || !/^[A-Za-z0-9_-]+$/.test(payloadB64) || !/^[A-Za-z0-9_-]+$/.test(sig)) {
    return null;
  }
  const secret = getRequiredSessionSecret();
  const expectedSig = crypto4.createHmac("sha256", secret).update(payloadB64).digest("base64url");
  try {
    const sigBuf = Buffer.from(sig, "utf8");
    const expectedBuf = Buffer.from(expectedSig, "utf8");
    if (sigBuf.length !== expectedBuf.length || !crypto4.timingSafeEqual(sigBuf, expectedBuf)) {
      return null;
    }
    const decoded = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    const nowMs = Date.now();
    if (typeof decoded.sub !== "string" || !decoded.sub || typeof decoded.sid !== "string" || !decoded.sid || typeof decoded.role !== "string" || !ALLOWED_ROLES.has(decoded.role) || typeof decoded.exp !== "number" || !Number.isFinite(decoded.exp) || decoded.exp <= nowMs) {
      return null;
    }
    if (typeof decoded.iat === "number") {
      if (!Number.isFinite(decoded.iat) || decoded.iat > nowMs + CLOCK_SKEW_TOLERANCE_MS) {
        return null;
      }
    }
    return {
      sub: decoded.sub,
      role: decoded.role,
      sid: decoded.sid,
      iat: typeof decoded.iat === "number" ? decoded.iat : nowMs,
      exp: decoded.exp
    };
  } catch {
    return null;
  }
}
async function verifyAuthToken(token, requestId) {
  const decoded = verifyAuthTokenSignature(token);
  if (!decoded) return null;
  const db = getDb();
  const sessionRow = await db.queryOne(
    `SELECT id, user_id, revoked_at, expires_at
     FROM user_sessions
     WHERE id = $1 AND user_id = $2
     LIMIT 1`,
    [decoded.sid, decoded.sub]
  );
  if (!sessionRow) {
    return null;
  }
  if (sessionRow.revoked_at !== null) {
    return null;
  }
  if (new Date(sessionRow.expires_at).getTime() <= Date.now()) {
    await db.execute(
      `INSERT INTO audit_logs (id, event_id, actor_id, actor_email, actor_role, action, entity_type, entity_id, outcome, request_id, details, metadata_json, created_at)
         VALUES ($1, $2, $3, '', $4, 'SESSION_EXPIRED', 'SESSION', $5, 'FAILURE', $6, 'Session expired before request', '{}'::jsonb, NOW())
         ON CONFLICT (event_id) DO NOTHING`,
      [crypto4.randomUUID(), `session-expired-${decoded.sid}`, decoded.sub, decoded.role, decoded.sid, requestId || null]
    ).catch(() => {
    });
    return null;
  }
  return decoded;
}
async function revokeAuthSession(sessionId) {
  if (!sessionId) return;
  const db = getDb();
  await db.execute("UPDATE user_sessions SET revoked_at = COALESCE(revoked_at, NOW()) WHERE id = $1", [sessionId]);
}
async function revokeAllUserSessions(userId) {
  const db = getDb();
  await db.execute("UPDATE user_sessions SET revoked_at = COALESCE(revoked_at, NOW()) WHERE user_id = $1", [userId]);
}
function parseCookies(cookieHeader) {
  const result = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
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
function isHttpsRequest(req) {
  const proto = typeof req.headers["x-forwarded-proto"] === "string" ? req.headers["x-forwarded-proto"].split(",")[0]?.trim().toLowerCase() : "";
  return req.secure || proto === "https";
}
function shouldUseCrossSiteCookie(req) {
  if (!isHttpsRequest(req)) return false;
  const fetchDest = String(req.headers["sec-fetch-dest"] || "").toLowerCase();
  const fetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  const host = ((typeof req.headers["x-forwarded-host"] === "string" ? req.headers["x-forwarded-host"].split(",")[0]?.trim() : null) || req.get("host") || "").toLowerCase();
  return fetchDest === "iframe" || fetchSite === "cross-site" || host.endsWith(".run.app");
}
function setSessionCookie(req, res, token) {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1e3);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${maxAgeSec}`
  ];
  if (shouldUseCrossSiteCookie(req)) {
    parts.push("SameSite=None", "Secure", "Partitioned");
  } else if (isHttpsRequest(req)) {
    parts.push("SameSite=Lax", "Secure");
  } else {
    parts.push("SameSite=Lax");
  }
  res.append("Set-Cookie", parts.join("; "));
}
function clearSessionCookie(req, res) {
  if (shouldUseCrossSiteCookie(req)) {
    res.append("Set-Cookie", `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Max-Age=0; SameSite=None; Secure; Partitioned`);
    res.append("Set-Cookie", `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Max-Age=0; SameSite=None; Secure`);
    return;
  }
  const parts = [`${SESSION_COOKIE_NAME}=`, "Path=/", "HttpOnly", "Max-Age=0"];
  if (isHttpsRequest(req)) {
    parts.push("SameSite=Lax", "Secure");
  } else {
    parts.push("SameSite=Lax");
  }
  res.append("Set-Cookie", parts.join("; "));
}
function isSafeCookieMutationRequest(req) {
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return true;
  }
  const xRequestedWith = req.headers["x-requested-with"];
  const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : null;
  const hostHeader = (typeof req.headers["x-forwarded-host"] === "string" ? req.headers["x-forwarded-host"].split(",")[0]?.trim() : null) || req.get("host") || "";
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
  if (xRequestedWith === "fetch" || xRequestedWith === "XMLHttpRequest") {
    return true;
  }
  return Boolean(originHeader && hostHeader);
}
async function loadAuthUserById(userId, executor, options) {
  const db = executor ?? getDb();
  const row = await db.queryOne(
    `SELECT u.id, u.email, u.full_name, u.phone, u.role, u.default_area, u.saved_address,
            u.notify_sms, u.notify_email, u.email_verified, u.is_suspended, u.is_ussd_guest,
            m.organisation_id, o.name AS organisation_name
     FROM users u
     LEFT JOIN organisation_memberships m ON m.user_id = u.id
     LEFT JOIN organisations o ON o.id = m.organisation_id
     WHERE u.id = $1
     LIMIT 1`,
    [userId]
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
    email: row.email || "",
    fullName: row.full_name,
    phone: row.phone,
    role: row.role,
    organisationId: row.organisation_id,
    organisationName: row.organisation_name,
    defaultArea: row.default_area,
    savedAddress: row.saved_address,
    notifySms: toBool(row.notify_sms),
    notifyEmail: toBool(row.notify_email),
    emailVerified
  };
}
async function attachOptionalAuth(req, res, next) {
  try {
    const header = req.headers.authorization;
    let token = null;
    let viaCookie = false;
    if (header && header.startsWith("Bearer ")) {
      token = header.slice("Bearer ".length).trim();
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
      const cronSecret = process.env.CRON_SECRET?.trim() || "";
      const isCronRoute = `${req.baseUrl || ""}${req.path}` === "/api/cron/dispatch-tick";
      let isCronBearer = false;
      if (isCronRoute && !viaCookie && cronSecret && token) {
        const expected = Buffer.from(cronSecret, "utf8");
        const provided = Buffer.from(token, "utf8");
        isCronBearer = expected.length === provided.length && crypto4.timingSafeEqual(expected, provided);
      }
      if (viaCookie) {
        clearSessionCookie(req, res);
        emitStructuredLog("info", "stale_session_cookie_cleared", {
          requestId: req.requestId,
          route: `${req.baseUrl || ""}${req.path}`,
          reason: "stale_or_expired_cookie"
        });
      } else if (!isCronBearer) {
        emitStructuredLog("warn", "auth_token_rejected", {
          requestId: req.requestId,
          route: `${req.baseUrl || ""}${req.path}`,
          errorCategory: "INVALID_OR_EXPIRED_SESSION",
          viaCookie: false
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
    next(err);
  }
}
function rejectIfAuthenticated(req, actionLabel = "switch accounts") {
  if (!req.authUser) return;
  const roleLabel = req.authUser.role === "ADMIN" ? "an administrator" : req.authUser.role === "RIDER" ? "a delivery rider" : req.authUser.role === "MERCHANT_OWNER" || req.authUser.role === "MERCHANT_STAFF" ? "a business account" : "an individual customer";
  throw new ConflictError(
    `You are currently signed in as ${roleLabel} (${req.authUser.email || req.authUser.fullName}). Log out before trying to ${actionLabel}.`
  );
}
function requireAuth(req, _res, next) {
  if (!req.authUser) {
    next(new UnauthorizedError("Please sign in to access this workspace."));
    return;
  }
  next();
}
function requireRole(...roles) {
  return (req, _res, next) => {
    if (!req.authUser) {
      next(new UnauthorizedError("Authentication required."));
      return;
    }
    if (!roles.includes(req.authUser.role)) {
      next(new ForbiddenError("You do not have permission for this action."));
      return;
    }
    next();
  };
}
function requireMerchantTenant(req) {
  if (!req.authUser) {
    throw new UnauthorizedError("Merchant authentication required.");
  }
  if (req.authUser.role !== "MERCHANT_OWNER" && req.authUser.role !== "MERCHANT_STAFF") {
    throw new ForbiddenError("Merchant workspace access only.");
  }
  if (!req.authUser.organisationId) {
    throw new ForbiddenError("No organisation membership linked to this account.");
  }
  return { user: req.authUser, organisationId: req.authUser.organisationId };
}
async function requireRiderIdentity(req) {
  if (!req.authUser) {
    throw new UnauthorizedError("Rider authentication required.");
  }
  if (req.authUser.role !== "RIDER") {
    throw new ForbiddenError("This endpoint is restricted to registered N\xEDt\xF2s\xED delivery riders.");
  }
  const db = getDb();
  let rider = await db.queryOne(
    `SELECT id, verification_status, availability_status, operational_state, location_permission_granted
     FROM rider_profiles
     WHERE user_id = $1
     LIMIT 1`,
    [req.authUser.id]
  );
  if (!rider) {
    const insertRecoveredProfile = async () => {
      const nowIso = (/* @__PURE__ */ new Date()).toISOString();
      await db.execute(
        `INSERT INTO rider_profiles (
           id, user_id, full_name, phone, residential_address, operating_area,
           vehicle_type, plate_number, vehicle_model, emergency_contact_name, emergency_contact_phone,
           verification_status, availability_status, operational_state, location_permission_granted,
           created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 'MOTORCYCLE', '', 'Motorcycle', '', '', 'NOT_SUBMITTED', 'OFFLINE', 'OFFLINE', FALSE, $7, $8)
         ON CONFLICT (user_id) DO NOTHING`,
        [
          crypto4.randomUUID(),
          req.authUser.id,
          req.authUser.fullName || "N\xEDt\xF2s\xED Rider",
          req.authUser.phone || "",
          req.authUser.savedAddress || "",
          req.authUser.defaultArea || "Oke-Fia",
          nowIso,
          nowIso
        ]
      );
    };
    try {
      await insertRecoveredProfile();
    } catch (recoverErr) {
      const pgCode = extractPgErrorDetails(recoverErr).code;
      if (pgCode === "23514" || pgCode === "22001" || pgCode === "23502") {
        await reconcileRiderTableConstraints();
        await insertRecoveredProfile();
      } else {
        throw recoverErr;
      }
    }
    rider = await db.queryOne(
      `SELECT id, verification_status, availability_status, operational_state, location_permission_granted
       FROM rider_profiles
       WHERE user_id = $1
       LIMIT 1`,
      [req.authUser.id]
    );
    if (!rider) {
      throw new ForbiddenError("Rider registration profile not found for this account.");
    }
    emitStructuredLog("warn", "rider_profile_recovered", {
      requestId: req.requestId,
      userId: req.authUser.id,
      riderId: rider.id
    });
  }
  return {
    user: req.authUser,
    riderId: rider.id,
    verificationStatus: rider.verification_status,
    availabilityStatus: rider.availability_status,
    operationalState: rider.operational_state,
    locationPermissionGranted: toBool(rider.location_permission_granted)
  };
}
async function requireApprovedRider(req) {
  const ctx = await requireRiderIdentity(req);
  if (ctx.verificationStatus === "SUSPENDED") {
    throw new ForbiddenError("Your rider account is suspended. Contact N\xEDt\xF2s\xED operations.");
  }
  if (ctx.verificationStatus !== "APPROVED") {
    throw new ForbiddenError(
      `Rider account verification is ${ctx.verificationStatus}. Only approved riders can access operational features.`
    );
  }
  return ctx;
}
var SESSION_COOKIE_NAME, SESSION_TTL_MS, CLOCK_SKEW_TOLERANCE_MS, ALLOWED_ROLES;
var init_auth = __esm({
  "src/server/middleware/auth.ts"() {
    init_env();
    init_client();
    init_reconcileRiderConstraints();
    init_errorHandler();
    init_requestLogger();
    SESSION_COOKIE_NAME = "nitosi_session";
    SESSION_TTL_MS = 1e3 * 60 * 60 * 24 * 7;
    CLOCK_SKEW_TOLERANCE_MS = 3e4;
    ALLOWED_ROLES = /* @__PURE__ */ new Set(["CUSTOMER", "MERCHANT_OWNER", "MERCHANT_STAFF", "ADMIN", "RIDER"]);
  }
});

// src/server/db/reconcileDispatchConstraints.ts
function quoteIdent2(ident) {
  return `"${ident.replace(/"/g, '""')}"`;
}
function isDispatchTargetTable(table) {
  if (!table) return false;
  return TARGET_DISPATCH_TABLES.includes(table);
}
function isCanonicalDispatchRequiredColumn(table, column) {
  if (!table || !column) return false;
  const cols = CANONICAL_DISPATCH_REQUIRED_COLUMNS[table];
  return cols ? cols.has(column) : false;
}
async function reconcileDispatchTableConstraints() {
  if (dispatchReconciledOnce) return;
  if (dispatchReconcileInFlight) return dispatchReconcileInFlight;
  dispatchReconcileInFlight = (async () => {
    const db = process.env.DIRECT_DATABASE_URL?.trim() ? getDirectDb() : getDb();
    try {
      const tableListSql = TARGET_DISPATCH_TABLES.map((t) => `'${t}'`).join(", ");
      const requiredCols = await db.query(
        `SELECT table_name, column_name
         FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name IN (${tableListSql})
           AND is_nullable = 'NO'
           AND column_default IS NULL`
      );
      let relaxedNotNullCount = 0;
      const relaxedColumns = [];
      for (const col of requiredCols.rows) {
        if (isCanonicalDispatchRequiredColumn(col.table_name, col.column_name)) continue;
        await db.exec(
          `ALTER TABLE ${quoteIdent2(col.table_name)} ALTER COLUMN ${quoteIdent2(col.column_name)} DROP NOT NULL`
        ).then(() => {
          relaxedNotNullCount += 1;
          relaxedColumns.push(`${col.table_name}.${col.column_name}`);
        }).catch(() => {
        });
      }
      const existingConstraints = await db.query(
        `SELECT c.relname AS table_name,
                con.conname AS constraint_name,
                pg_get_constraintdef(con.oid) AS definition
         FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = current_schema()
           AND con.contype = 'c'
           AND c.relname IN (${tableListSql})`
      );
      for (const row of existingConstraints.rows) {
        const defLower = (row.definition || "").toLowerCase();
        const isTargeted = DISPATCH_CONSTRAINT_KEYWORDS.some((kw) => defLower.includes(kw));
        if (!isTargeted) continue;
        await db.exec(
          `ALTER TABLE ${quoteIdent2(row.table_name)} DROP CONSTRAINT IF EXISTS ${quoteIdent2(row.constraint_name)}`
        ).catch(() => {
        });
      }
      for (const spec of CANONICAL_DISPATCH_CONSTRAINTS) {
        await db.exec(
          `ALTER TABLE ${quoteIdent2(spec.table)} ADD CONSTRAINT ${quoteIdent2(spec.name)} ${spec.checkSql}`
        ).catch(() => {
        });
      }
      dispatchReconciledOnce = true;
      emitStructuredLog("warn", "dispatch_constraints_reconciled", {
        tag: "[DISPATCH]",
        message: `[DISPATCH] Reconciled legacy dispatch table constraints (${relaxedColumns.join(", ") || "check constraints"})`,
        relaxedNotNullCount,
        relaxedColumns,
        droppedChecksScanned: existingConstraints.rows.length
      });
    } finally {
      dispatchReconcileInFlight = null;
    }
  })();
  return dispatchReconcileInFlight;
}
var dispatchReconciledOnce, dispatchReconcileInFlight, TARGET_DISPATCH_TABLES, DISPATCH_CONSTRAINT_KEYWORDS, CANONICAL_DISPATCH_REQUIRED_COLUMNS, CANONICAL_DISPATCH_CONSTRAINTS;
var init_reconcileDispatchConstraints = __esm({
  "src/server/db/reconcileDispatchConstraints.ts"() {
    init_client();
    init_requestLogger();
    dispatchReconciledOnce = false;
    dispatchReconcileInFlight = null;
    TARGET_DISPATCH_TABLES = [
      "delivery_offers",
      "dispatch_cycles",
      "delivery_requests",
      "dispatch_audit_events"
    ];
    DISPATCH_CONSTRAINT_KEYWORDS = ["status", "dispatch_source"];
    CANONICAL_DISPATCH_REQUIRED_COLUMNS = {
      delivery_offers: /* @__PURE__ */ new Set([
        "id",
        "dispatch_cycle_id",
        "order_id",
        "rider_id",
        "dispatch_wave",
        "status",
        "estimated_pickup_seconds",
        "estimated_pickup_distance_meters",
        "estimated_earnings_kobo",
        "is_emergency_rescue",
        "ranking_summary",
        "dispatch_source",
        "created_at",
        "expires_at"
      ]),
      dispatch_cycles: /* @__PURE__ */ new Set([
        "id",
        "order_id",
        "current_wave",
        "current_radius_meters",
        "status",
        "is_emergency_rescue",
        "is_demo",
        "candidates_snapshot_json",
        "started_at",
        "updated_at"
      ]),
      delivery_requests: /* @__PURE__ */ new Set([
        "id",
        "order_id",
        "status",
        "estimated_minutes",
        "is_approaching_destination",
        "estimated_earnings_kobo",
        "created_at",
        "updated_at"
      ]),
      dispatch_audit_events: /* @__PURE__ */ new Set(["id", "order_id", "event_type", "details_json", "created_at"])
    };
    CANONICAL_DISPATCH_CONSTRAINTS = [
      {
        table: "delivery_offers",
        name: "delivery_offers_status_check",
        checkSql: "CHECK (status IN ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED'))"
      },
      {
        table: "delivery_offers",
        name: "chk_delivery_offers_dispatch_source",
        checkSql: "CHECK (dispatch_source IN ('AUTO_WAVE', 'MANUAL_ADMIN', 'EMERGENCY_RESCUE', 'RECOVERY_RETRY'))"
      },
      {
        table: "dispatch_cycles",
        name: "dispatch_cycles_status_check",
        checkSql: "CHECK (status IN ('SEARCHING', 'ASSIGNED', 'ESCALATED_TO_OPS', 'CANCELLED', 'EMERGENCY_RESCUE'))"
      },
      {
        table: "delivery_requests",
        name: "delivery_requests_status_check",
        checkSql: "CHECK (status IN ('REQUESTED', 'ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'DELIVERED', 'ISSUE_REPORTED'))"
      }
    ];
  }
});

// src/server/services/realtimeService.ts
import crypto5 from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
function getRealtimeServerDiagnostics() {
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY?.trim();
  const supabaseJwtSecret = process.env.SUPABASE_JWT_SECRET?.trim();
  const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  const missingClientTokenVars = [];
  if (!supabaseUrl) missingClientTokenVars.push("SUPABASE_URL");
  if (!supabaseAnonKey) missingClientTokenVars.push("SUPABASE_ANON_KEY");
  if (!supabaseJwtSecret) missingClientTokenVars.push("SUPABASE_JWT_SECRET");
  const missingBroadcastVars = [];
  if (!supabaseUrl) missingBroadcastVars.push("SUPABASE_URL");
  if (!supabaseServiceRoleKey) missingBroadcastVars.push("SUPABASE_SERVICE_ROLE_KEY");
  return {
    supabaseBroadcastConfigured: missingBroadcastVars.length === 0,
    supabaseClientTokenConfigured: missingClientTokenVars.length === 0,
    missingBroadcastVars,
    missingClientTokenVars
  };
}
async function inspectSupabaseRealtimeRls(executor) {
  try {
    const db = executor ?? getDb();
    const tbl = await db.queryOne(
      `SELECT c.relrowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'realtime'
         AND c.relname = 'messages'
       LIMIT 1`
    );
    if (!tbl) {
      return {
        realtimeMessagesTableExists: false,
        realtimeMessagesRlsEnabled: null,
        realtimeSelectPolicyPresent: false,
        realtimePolicyNames: [],
        rlsStatus: "NOT_APPLICABLE",
        remediationSql: null
      };
    }
    const rlsEnabled = Boolean(tbl.relrowsecurity);
    const policiesRes = await db.query(
      `SELECT policyname, cmd, roles
       FROM pg_policies
       WHERE schemaname = 'realtime'
         AND tablename = 'messages'`
    );
    const matchingPolicies = policiesRes.rows.filter((p) => {
      const cmd = String(p.cmd || "").toUpperCase();
      if (cmd !== "SELECT" && cmd !== "ALL") return false;
      const rolesList = Array.isArray(p.roles) ? p.roles.map((r) => String(r).toLowerCase()) : String(p.roles || "").replace(/^\{|\}$/g, "").split(",").map((r) => r.trim().toLowerCase()).filter(Boolean);
      return rolesList.includes("authenticated") || rolesList.includes("public");
    });
    const policyNames = matchingPolicies.map((p) => String(p.policyname));
    const selectPolicyPresent = policyNames.length > 0;
    if (!rlsEnabled) {
      return {
        realtimeMessagesTableExists: true,
        realtimeMessagesRlsEnabled: false,
        realtimeSelectPolicyPresent: selectPolicyPresent,
        realtimePolicyNames: policyNames,
        rlsStatus: "RLS_DISABLED",
        remediationSql: `ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
${REALTIME_RLS_REMEDIATION_SQL}`
      };
    }
    if (!selectPolicyPresent) {
      return {
        realtimeMessagesTableExists: true,
        realtimeMessagesRlsEnabled: true,
        realtimeSelectPolicyPresent: false,
        realtimePolicyNames: [],
        rlsStatus: "POLICY_MISSING",
        remediationSql: REALTIME_RLS_REMEDIATION_SQL
      };
    }
    return {
      realtimeMessagesTableExists: true,
      realtimeMessagesRlsEnabled: true,
      realtimeSelectPolicyPresent: true,
      realtimePolicyNames: policyNames,
      rlsStatus: "READY",
      remediationSql: null
    };
  } catch {
    return {
      realtimeMessagesTableExists: false,
      realtimeMessagesRlsEnabled: null,
      realtimeSelectPolicyPresent: false,
      realtimePolicyNames: [],
      rlsStatus: "UNVERIFIED",
      remediationSql: null
    };
  }
}
async function getRealtimeServerDiagnosticsWithRls(executor) {
  const base = getRealtimeServerDiagnostics();
  const rls = await inspectSupabaseRealtimeRls(executor);
  return {
    ...base,
    ...rls
  };
}
function issueRiderSupabaseRealtimeToken(userId, riderId) {
  const channel = `rider:${riderId}`;
  const expiresInSeconds = 3600;
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY?.trim();
  const supabaseJwtSecret = process.env.SUPABASE_JWT_SECRET?.trim();
  if (!supabaseUrl || !supabaseAnonKey || !supabaseJwtSecret) {
    return {
      mode: "ws",
      channel,
      expiresInSeconds
    };
  }
  const nowSec = Math.floor(Date.now() / 1e3);
  const headerB64 = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }), "utf8").toString("base64url");
  const payloadB64 = Buffer.from(
    JSON.stringify({
      sub: userId,
      role: "authenticated",
      aud: "authenticated",
      rider_id: riderId,
      nitosi_role: "RIDER",
      iat: nowSec,
      exp: nowSec + expiresInSeconds
    }),
    "utf8"
  ).toString("base64url");
  const sig = crypto5.createHmac("sha256", supabaseJwtSecret).update(`${headerB64}.${payloadB64}`).digest("base64url");
  return {
    mode: "supabase",
    channel,
    expiresInSeconds,
    supabaseUrl: supabaseUrl.replace(/\/+$/, ""),
    supabaseAnonKey,
    accessToken: `${headerB64}.${payloadB64}.${sig}`
  };
}
async function canSubscribeToChannel(user, channel) {
  if (channel === "ops:dispatch") {
    return user.role === "ADMIN";
  }
  if (channel.startsWith("rider:")) {
    if (user.role === "ADMIN") return true;
    if (user.role !== "RIDER") return false;
    const targetRiderId = channel.slice("rider:".length);
    const db = getDb();
    const row = await db.queryOne(
      "SELECT id FROM rider_profiles WHERE id = $1 AND user_id = $2 LIMIT 1",
      [targetRiderId, user.id]
    );
    return Boolean(row);
  }
  if (channel.startsWith("order:")) {
    if (user.role === "ADMIN") return true;
    const orderId = channel.slice("order:".length);
    const db = getDb();
    const row = await db.queryOne(
      `SELECT o.customer_id, b.organisation_id, rp.user_id AS rider_user_id
       FROM orders o
       JOIN businesses b ON b.id = o.business_id
       LEFT JOIN delivery_requests dr ON dr.order_id = o.id
       LEFT JOIN rider_profiles rp ON rp.id = dr.rider_id
       WHERE o.id = $1
       LIMIT 1`,
      [orderId]
    );
    if (!row) return false;
    if (user.role === "CUSTOMER") return row.customer_id === user.id;
    if (user.role === "MERCHANT_OWNER" || user.role === "MERCHANT_STAFF") {
      return Boolean(user.organisationId && row.organisation_id === user.organisationId);
    }
    if (user.role === "RIDER") {
      return row.rider_user_id === user.id;
    }
    return false;
  }
  return false;
}
function registerSseClient(client) {
  sseClients.add(client);
  return () => {
    sseClients.delete(client);
  };
}
async function flushRealtimeBroadcasts(timeoutMs = 2500) {
  if (inFlightBroadcasts.size === 0) return;
  const pending = Array.from(inFlightBroadcasts);
  await Promise.race([
    Promise.allSettled(pending),
    new Promise((resolve) => setTimeout(resolve, timeoutMs))
  ]);
}
function publishRealtimeEvent(channel, event, data) {
  const payload = {
    channel,
    event,
    data,
    timestamp: (/* @__PURE__ */ new Date()).toISOString()
  };
  const serialized = JSON.stringify(payload);
  let localSubscribersReached = 0;
  for (const client of sseClients) {
    if (client.channels.has(channel)) {
      try {
        client.res.write(`event: ${event}
data: ${serialized}

`);
        localSubscribersReached += 1;
      } catch {
        sseClients.delete(client);
      }
    }
  }
  for (const client of wsClients) {
    if (client.channels.has(channel) && client.ws.readyState === WebSocket.OPEN) {
      try {
        client.ws.send(serialized);
        localSubscribersReached += 1;
      } catch {
        wsClients.delete(client);
      }
    }
  }
  const isDispatchEvent = event.startsWith("offer:") || event.startsWith("dispatch:") || event.startsWith("delivery:");
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (supabaseUrl && serviceRoleKey) {
    const reqPromise = (async () => {
      try {
        const res = await fetch(`${supabaseUrl.replace(/\/$/, "")}/realtime/v1/api/broadcast`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            apikey: serviceRoleKey,
            Authorization: `Bearer ${serviceRoleKey}`
          },
          body: JSON.stringify({
            messages: [
              {
                topic: channel,
                event,
                payload,
                private: true
              }
            ]
          })
        });
        if (!res.ok) {
          const responseSnippet = (await res.text().catch(() => "")).slice(0, 200);
          emitStructuredLog("warn", "dispatch_realtime_broadcast_http_error", {
            tag: "[DISPATCH]",
            message: `[DISPATCH] Realtime event publish failed for ${channel} (${event})`,
            channel,
            event,
            httpStatus: res.status,
            responseSnippet,
            localSubscribersReached
          });
          return localSubscribersReached > 0;
        }
        if (isDispatchEvent) {
          emitStructuredLog("info", "dispatch_realtime_event_published", {
            tag: "[DISPATCH]",
            message: `[DISPATCH] Realtime event published to ${channel} (${event})`,
            channel,
            event,
            transport: "supabase_broadcast",
            localSubscribersReached,
            orderId: typeof data.orderId === "string" ? data.orderId : data.offer?.orderId,
            offerId: typeof data.offerId === "string" ? data.offerId : data.offer?.id
          });
        }
        return true;
      } catch (err) {
        emitStructuredLog("warn", "supabase_realtime_broadcast_failed", {
          tag: "[DISPATCH]",
          message: `[DISPATCH] Realtime event publish error for ${channel} (${event})`,
          channel,
          event,
          errorMessage: err instanceof Error ? err.message : String(err),
          localSubscribersReached
        });
        return localSubscribersReached > 0;
      }
    })();
    inFlightBroadcasts.add(reqPromise);
    reqPromise.finally(() => {
      inFlightBroadcasts.delete(reqPromise);
    });
    return reqPromise;
  }
  if (isDispatchEvent) {
    emitStructuredLog("info", "dispatch_realtime_event_published", {
      tag: "[DISPATCH]",
      message: `[DISPATCH] Realtime event published locally on ${channel} (${event})`,
      channel,
      event,
      transport: localSubscribersReached > 0 ? "local_ws_sse" : "no_active_local_socket_api_poll_fallback",
      localSubscribersReached,
      orderId: typeof data.orderId === "string" ? data.orderId : data.offer?.orderId,
      offerId: typeof data.offerId === "string" ? data.offerId : data.offer?.id
    });
  }
  return Promise.resolve(true);
}
var REALTIME_RLS_REMEDIATION_SQL, sseClients, wsClients, inFlightBroadcasts;
var init_realtimeService = __esm({
  "src/server/services/realtimeService.ts"() {
    init_env();
    init_client();
    init_auth();
    init_requestLogger();
    REALTIME_RLS_REMEDIATION_SQL = `-- Run in Supabase Dashboard -> SQL Editor (as postgres / project owner)
DROP POLICY IF EXISTS "nitosi_rider_private_realtime_read" ON realtime.messages;
CREATE POLICY "nitosi_rider_private_realtime_read"
  ON realtime.messages
  FOR SELECT
  TO authenticated
  USING (
    realtime.topic() = ('rider:' || COALESCE(auth.jwt() ->> 'rider_id', ''))
  );`;
    sseClients = /* @__PURE__ */ new Set();
    wsClients = /* @__PURE__ */ new Set();
    inFlightBroadcasts = /* @__PURE__ */ new Set();
  }
});

// src/server/services/routingService.ts
function haversineDistanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6371e3;
  const toRad = (deg) => deg * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
function buildCacheKey(fromLat, fromLng, toLat, toLng) {
  const r = (n) => n.toFixed(4);
  return `${r(fromLat)},${r(fromLng)}->${r(toLat)},${r(toLng)}`;
}
function decodePolyline(encoded, precision = 6) {
  const factor = Math.pow(10, precision);
  const coords = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let byte = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 31) << shift;
      shift += 5;
    } while (byte >= 32 && index < encoded.length);
    const dLat = result & 1 ? ~(result >> 1) : result >> 1;
    lat += dLat;
    shift = 0;
    result = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 31) << shift;
      shift += 5;
    } while (byte >= 32 && index < encoded.length);
    const dLng = result & 1 ? ~(result >> 1) : result >> 1;
    lng += dLng;
    coords.push([lng / factor, lat / factor]);
  }
  return coords;
}
function computeOsogboRoadFallbackEstimate(fromLat, fromLng, toLat, toLng, reason) {
  const straightMeters = Math.max(40, Math.round(haversineDistanceMeters(fromLat, fromLng, toLat, toLng)));
  const crossesCentralMarket = (fromLat < 7.772 && toLat > 7.772 || fromLat > 7.772 && toLat < 7.772) && Math.abs((fromLng + toLng) / 2 - 4.554) < 0.012;
  const usesRingRoadCorridor = fromLng < 4.542 && toLng < 4.542 || fromLat > 7.782 && toLat > 7.782;
  const roadCircuity = crossesCentralMarket ? 1.52 : usesRingRoadCorridor ? 1.18 : 1.32;
  const roadDistanceMeters = Math.round(straightMeters * roadCircuity);
  const speedMps = crossesCentralMarket ? 4.72 : usesRingRoadCorridor ? 10 : 7.78;
  const durationSeconds = Math.max(45, Math.round(roadDistanceMeters / speedMps));
  const midLng = (fromLng + toLng) / 2 + (crossesCentralMarket ? 22e-4 : 9e-4);
  const midLat = (fromLat + toLat) / 2 + (usesRingRoadCorridor ? 12e-4 : -6e-4);
  const maneuvers = [
    {
      instruction: usesRingRoadCorridor ? "Proceed along Ring Road / Gbongan motorcycle corridor" : "Head toward nearest paved Osogbo arterial road",
      streetName: usesRingRoadCorridor ? "Osogbo Ring Road" : "Local Access Street",
      distanceMeters: Math.round(roadDistanceMeters * 0.48),
      durationSeconds: Math.round(durationSeconds * 0.45),
      latitude: fromLat,
      longitude: fromLng
    },
    {
      instruction: crossesCentralMarket ? "Navigate around Olaiya / Oja Oba junction toward destination" : "Continue on main road toward destination pin",
      streetName: crossesCentralMarket ? "Olaiya \u2013 Oja Oba Road" : "Station / Oke-Fia Corridor",
      distanceMeters: Math.round(roadDistanceMeters * 0.52),
      durationSeconds: Math.round(durationSeconds * 0.55),
      latitude: midLat,
      longitude: midLng
    }
  ];
  return {
    provider: "OSOGBO_FALLBACK",
    usedFallback: true,
    fallbackReason: reason,
    durationSeconds,
    distanceMeters: roadDistanceMeters,
    geometry: [
      [fromLng, fromLat],
      [midLng, midLat],
      [toLng, toLat]
    ],
    maneuvers
  };
}
async function queryValhallaRoute(valhallaUrl, fromLat, fromLng, toLat, toLng) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3500);
  try {
    const res = await fetch(`${valhallaUrl.replace(/\/$/, "")}/route`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        locations: [
          { lat: fromLat, lon: fromLng },
          { lat: toLat, lon: toLng }
        ],
        costing: "motor_scooter",
        costing_options: {
          motor_scooter: {
            use_primary: 0.75,
            use_hills: 0.6,
            top_speed: 65
          }
        },
        directions_options: { units: "kilometers" }
      })
    });
    if (!res.ok) return null;
    const data = await res.json();
    const leg = data.trip?.legs?.[0];
    const summary = data.trip?.summary;
    if (!leg || !summary || !leg.shape) return null;
    const geometry = decodePolyline(leg.shape, 6);
    const maneuvers = (leg.maneuvers || []).map((m, idx) => {
      const point = geometry[Math.min(idx, Math.max(0, geometry.length - 1))] || [fromLng, fromLat];
      return {
        instruction: m.instruction || "Continue",
        streetName: m.street_names?.[0] || "Unnamed Road",
        distanceMeters: Math.round((m.length || 0) * 1e3),
        durationSeconds: Math.round(m.time || 0),
        latitude: point[1],
        longitude: point[0]
      };
    });
    return {
      provider: "VALHALLA",
      usedFallback: false,
      durationSeconds: Math.max(30, Math.round(summary.time || 60)),
      distanceMeters: Math.max(30, Math.round((summary.length || 0.2) * 1e3)),
      geometry,
      maneuvers
    };
  } catch (err) {
    emitStructuredLog("warn", "valhalla_route_failed", {
      message: err instanceof Error ? err.message : String(err)
    });
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
async function queryOsrmRoute(osrmUrl, fromLat, fromLng, toLat, toLng) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3500);
  try {
    const url = `${osrmUrl.replace(/\/$/, "")}/route/v1/driving/${fromLng},${fromLat};${toLng},${toLat}?overview=full&geometries=geojson&steps=true`;
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    const data = await res.json();
    const route = data.routes?.[0];
    if (!route || !route.geometry?.coordinates?.length) return null;
    const maneuvers = (route.legs?.[0]?.steps || []).map((s) => ({
      instruction: s.maneuver?.instruction || `${s.maneuver?.type || "Proceed"} ${s.maneuver?.modifier || ""} ${s.name ? `onto ${s.name}` : ""}`.trim(),
      streetName: s.name || "Unnamed Street",
      distanceMeters: Math.round(s.distance),
      durationSeconds: Math.round(s.duration),
      latitude: s.maneuver?.location?.[1] ?? fromLat,
      longitude: s.maneuver?.location?.[0] ?? fromLng
    }));
    return {
      provider: "OSRM",
      usedFallback: false,
      durationSeconds: Math.max(30, Math.round(route.duration)),
      distanceMeters: Math.max(30, Math.round(route.distance)),
      geometry: route.geometry.coordinates,
      maneuvers
    };
  } catch (err) {
    emitStructuredLog("warn", "osrm_route_failed", {
      message: err instanceof Error ? err.message : String(err)
    });
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
async function estimateMotorcycleRoute(fromLat, fromLng, toLat, toLng) {
  const key = buildCacheKey(fromLat, fromLng, toLat, toLng);
  const cached = routeCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.estimate;
  }
  let estimate = null;
  const valhallaUrl = process.env.VALHALLA_URL?.trim();
  const osrmUrl = process.env.OSRM_URL?.trim();
  if (valhallaUrl) {
    estimate = await queryValhallaRoute(valhallaUrl, fromLat, fromLng, toLat, toLng);
  }
  if (!estimate && osrmUrl) {
    estimate = await queryOsrmRoute(osrmUrl, fromLat, fromLng, toLat, toLng);
  }
  if (!estimate) {
    const reason = valhallaUrl || osrmUrl ? "External routing provider unavailable or timed out" : "VALHALLA_URL/OSRM_URL not configured; using Osogbo motorcycle arterial fallback";
    estimate = computeOsogboRoadFallbackEstimate(fromLat, fromLng, toLat, toLng, reason);
  }
  routeCache.set(key, {
    estimate,
    expiresAt: Date.now() + ROUTE_CACHE_TTL_MS
  });
  return estimate;
}
async function estimatePickupEtaMatrix(candidates, pickupLat, pickupLng) {
  const results = /* @__PURE__ */ new Map();
  if (candidates.length === 0) return results;
  const valhallaUrl = process.env.VALHALLA_URL?.trim();
  if (valhallaUrl) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3500);
    try {
      const res = await fetch(`${valhallaUrl.replace(/\/$/, "")}/sources_to_targets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          sources: candidates.map((c) => ({ lat: c.latitude, lon: c.longitude })),
          targets: [{ lat: pickupLat, lon: pickupLng }],
          costing: "motor_scooter"
        })
      });
      if (res.ok) {
        const data = await res.json();
        const matrix = data.sources_to_targets;
        if (matrix && matrix.length === candidates.length) {
          let allValid = true;
          candidates.forEach((c, idx) => {
            const cell = matrix[idx]?.[0];
            if (!cell || cell.time === null || cell.distance === null) {
              allValid = false;
              return;
            }
            results.set(c.riderId, {
              provider: "VALHALLA",
              usedFallback: false,
              durationSeconds: Math.max(30, Math.round(cell.time)),
              distanceMeters: Math.max(30, Math.round(cell.distance * 1e3)),
              geometry: [
                [c.longitude, c.latitude],
                [pickupLng, pickupLat]
              ],
              maneuvers: []
            });
          });
          if (allValid) return results;
        }
      }
    } catch {
    } finally {
      clearTimeout(timeout);
    }
  }
  await Promise.all(
    candidates.map(async (c) => {
      const est = await estimateMotorcycleRoute(c.latitude, c.longitude, pickupLat, pickupLng);
      results.set(c.riderId, est);
    })
  );
  return results;
}
var routeCache, ROUTE_CACHE_TTL_MS;
var init_routingService = __esm({
  "src/server/services/routingService.ts"() {
    init_requestLogger();
    routeCache = /* @__PURE__ */ new Map();
    ROUTE_CACHE_TTL_MS = 45e3;
  }
});

// src/shared/stateMachines.ts
function canTransitionEnquiry(from, to) {
  return ENQUIRY_TRANSITIONS[from]?.includes(to) ?? false;
}
function canTransitionOrder(from, to) {
  return ORDER_TRANSITIONS[from]?.includes(to) ?? false;
}
function canTransitionRiderVerification(from, to) {
  return RIDER_VERIFICATION_TRANSITIONS[from]?.includes(to) ?? false;
}
function resolveOsogboAreaCoordinates(area) {
  const exact = OSOGBO_AREA_COORDINATES[area];
  if (exact) return exact;
  const normalized = area.trim().toLowerCase();
  for (const [k, coords] of Object.entries(OSOGBO_AREA_COORDINATES)) {
    if (normalized.includes(k.toLowerCase()) || k.toLowerCase().includes(normalized)) {
      return coords;
    }
  }
  return OSOGBO_AREA_COORDINATES["Oke-Fia"];
}
function calculateOrderTotalsKobo(params) {
  const subtotalKobo = params.lineItems.reduce(
    (sum, item) => sum + item.unitPriceKobo * item.quantity,
    0
  );
  const deliveryFeeKobo = params.fulfilmentMethod === "DELIVERY" ? AREA_DELIVERY_FEE_KOBO[params.deliveryArea] ?? 9e4 : 0;
  const serviceFeeKobo = Math.min(45e3, Math.round(subtotalKobo * 0.025));
  const totalKobo = subtotalKobo + deliveryFeeKobo + serviceFeeKobo;
  return {
    subtotalKobo,
    deliveryFeeKobo,
    serviceFeeKobo,
    totalKobo
  };
}
var ENQUIRY_TRANSITIONS, ORDER_TRANSITIONS, RIDER_VERIFICATION_TRANSITIONS, AREA_DELIVERY_FEE_KOBO, OSOGBO_AREA_COORDINATES;
var init_stateMachines = __esm({
  "src/shared/stateMachines.ts"() {
    ENQUIRY_TRANSITIONS = {
      PENDING: ["RESPONDED", "CONFIRMED_AVAILABLE", "UNAVAILABLE", "EXPIRED", "CANCELLED"],
      RESPONDED: ["CONFIRMED_AVAILABLE", "UNAVAILABLE", "EXPIRED", "CANCELLED"],
      CONFIRMED_AVAILABLE: ["CANCELLED"],
      UNAVAILABLE: [],
      EXPIRED: [],
      CANCELLED: []
    };
    ORDER_TRANSITIONS = {
      PENDING: [
        "AWAITING_PHARMACY_CONFIRMATION",
        "AWAITING_PRESCRIPTION_VERIFICATION",
        "ACCEPTED",
        "REJECTED",
        "CANCELLED",
        "PAYMENT_FAILED"
      ],
      AWAITING_PHARMACY_CONFIRMATION: [
        "AWAITING_PRESCRIPTION_VERIFICATION",
        "ACCEPTED",
        "REJECTED",
        "CANCELLED",
        "REFUND_PENDING"
      ],
      AWAITING_PRESCRIPTION_VERIFICATION: [
        "ACCEPTED",
        "REJECTED",
        "CANCELLED",
        "REFUND_PENDING"
      ],
      PAYMENT_FAILED: [
        "PENDING",
        "AWAITING_PHARMACY_CONFIRMATION",
        "AWAITING_PRESCRIPTION_VERIFICATION",
        "CANCELLED"
      ],
      ACCEPTED: ["PREPARING", "CANCELLED", "REFUND_PENDING"],
      PREPARING: ["READY", "READY_FOR_COLLECTION", "READY_FOR_DISPATCH", "CANCELLED", "REFUND_PENDING"],
      READY: ["OUT_FOR_DELIVERY", "DELIVERED", "REFUND_PENDING"],
      READY_FOR_COLLECTION: ["DELIVERED", "CANCELLED", "REFUND_PENDING"],
      READY_FOR_DISPATCH: ["OUT_FOR_DELIVERY", "DELIVERED", "REFUND_PENDING"],
      OUT_FOR_DELIVERY: ["DELIVERED", "REFUND_PENDING"],
      DELIVERED: ["REFUND_PENDING"],
      REJECTED: ["REFUND_PENDING", "REFUNDED"],
      CANCELLED: ["REFUND_PENDING", "REFUNDED"],
      REFUND_PENDING: ["REFUNDED"],
      REFUNDED: []
    };
    RIDER_VERIFICATION_TRANSITIONS = {
      NOT_SUBMITTED: ["PENDING_REVIEW"],
      PENDING_REVIEW: ["APPROVED", "REJECTED", "SUSPENDED"],
      APPROVED: ["SUSPENDED", "PENDING_REVIEW"],
      REJECTED: ["PENDING_REVIEW"],
      SUSPENDED: ["APPROVED", "REJECTED"]
    };
    AREA_DELIVERY_FEE_KOBO = {
      "Oke-Fia": 7e4,
      Olaiya: 7e4,
      "Oja Oba": 8e4,
      Alekuwodo: 75e3,
      "Dada Estate": 85e3,
      "Ring Road / Lameco": 95e3,
      Osunjela: 11e4
    };
    OSOGBO_AREA_COORDINATES = {
      "Oke-Fia": { lat: 7.7714, lng: 4.5446 },
      Olaiya: { lat: 7.7768, lng: 4.5529 },
      "Oja Oba": { lat: 7.7689, lng: 4.5588 },
      Alekuwodo: { lat: 7.7798, lng: 4.5398 },
      "Dada Estate": { lat: 7.7912, lng: 4.5605 },
      "Ring Road / Lameco": { lat: 7.7862, lng: 4.5305 },
      Osunjela: { lat: 7.7524, lng: 4.5738 }
    };
  }
});

// src/server/services/storageService.ts
import crypto6 from "node:crypto";
function detectImageMimeFromMagicBytes(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 255 && buf[1] === 216 && buf[2] === 255) {
    return "image/jpeg";
  }
  if (buf[0] === 137 && buf[1] === 80 && buf[2] === 78 && buf[3] === 71 && buf[4] === 13 && buf[5] === 10 && buf[6] === 26 && buf[7] === 10) {
    return "image/png";
  }
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  return null;
}
function validateVerificationImageBuffer(params) {
  if (!Buffer.isBuffer(params.buffer) || params.buffer.length === 0) {
    throw new AppError(400, "EMPTY_FILE", "Uploaded photograph file is empty.");
  }
  if (params.buffer.length > MAX_VERIFICATION_IMAGE_BYTES) {
    throw new AppError(
      413,
      "FILE_TOO_LARGE",
      "Photograph exceeds the 5 MB maximum upload limit. Please compress or choose a smaller image."
    );
  }
  const detectedMime = detectImageMimeFromMagicBytes(params.buffer);
  if (!detectedMime) {
    throw new AppError(
      400,
      "UNSUPPORTED_IMAGE_FORMAT",
      "Unsupported file format. Please upload a valid JPEG, PNG, or WebP photograph."
    );
  }
  const normalizedDeclared = params.declaredMimeType?.split(";")[0]?.trim().toLowerCase();
  if (normalizedDeclared && normalizedDeclared !== "application/octet-stream" && (!ALLOWED_MIME_TYPES.has(normalizedDeclared) || normalizedDeclared !== detectedMime)) {
    throw new AppError(
      400,
      "MIME_MISMATCH",
      "Image content does not match declared file format. Upload a genuine JPEG, PNG, or WebP photo."
    );
  }
  const ext = EXT_BY_MIME[detectedMime];
  const storageKey = `${crypto6.randomUUID()}.${ext}`;
  return {
    storageKey,
    mimeType: detectedMime,
    sizeBytes: params.buffer.length
  };
}
async function saveVerificationImageBlob(params, executor) {
  const db = executor ?? getDb();
  await db.execute(
    `INSERT INTO business_verification_photo_blobs (storage_key, mime_type, size_bytes, data, created_at)
     VALUES ($1, $2, $3, $4, NOW())`,
    [params.storageKey, params.mimeType, params.buffer.length, params.buffer]
  );
}
async function readVerificationImage(storageKey, executor) {
  if (!/^[a-zA-Z0-9._-]+$/.test(storageKey)) {
    return null;
  }
  const db = executor ?? getDb();
  const row = await db.queryOne(
    "SELECT data FROM business_verification_photo_blobs WHERE storage_key = $1",
    [storageKey]
  );
  if (!row || !row.data) return null;
  return Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data);
}
async function deleteVerificationImage(storageKey, executor) {
  try {
    const db = executor ?? getDb();
    await db.execute("DELETE FROM business_verification_photo_blobs WHERE storage_key = $1", [storageKey]);
  } catch {
  }
}
var MAX_VERIFICATION_IMAGE_BYTES, ALLOWED_MIME_TYPES, EXT_BY_MIME;
var init_storageService = __esm({
  "src/server/services/storageService.ts"() {
    init_client();
    init_errorHandler();
    MAX_VERIFICATION_IMAGE_BYTES = 5 * 1024 * 1024;
    ALLOWED_MIME_TYPES = /* @__PURE__ */ new Set(["image/jpeg", "image/png", "image/webp"]);
    EXT_BY_MIME = {
      "image/jpeg": "jpg",
      "image/png": "png",
      "image/webp": "webp"
    };
  }
});

// src/server/services/analyticsService.ts
import crypto7 from "node:crypto";
async function trackAnalyticsEvent(eventName, actorRole, metadata = {}) {
  try {
    const sanitized = {};
    for (const [key, val] of Object.entries(metadata)) {
      if (!FORBIDDEN_HEALTH_KEYS.has(key)) {
        sanitized[key] = val;
      }
    }
    const db = getDb();
    await db.execute(
      "INSERT INTO analytics_events (id, event_name, actor_role, metadata_json, created_at) VALUES ($1, $2, $3, $4::jsonb, $5)",
      [crypto7.randomUUID(), eventName, actorRole, JSON.stringify(sanitized), (/* @__PURE__ */ new Date()).toISOString()]
    );
  } catch {
  }
}
async function getAnalyticsSummary() {
  const db = getDb();
  const searches = await db.queryOne(
    "SELECT COUNT(*)::int AS c FROM analytics_events WHERE event_name = 'universal_search'"
  );
  const enquiries = await db.queryOne(
    `SELECT COUNT(*)::int AS c
     FROM availability_enquiries e
     JOIN businesses b ON b.id = e.business_id
     JOIN users u ON u.id = e.customer_id
     WHERE b.is_demo = FALSE AND u.is_demo = FALSE`
  );
  const confirmed = await db.queryOne(
    `SELECT COUNT(*)::int AS c
     FROM availability_enquiries e
     JOIN businesses b ON b.id = e.business_id
     JOIN users u ON u.id = e.customer_id
     WHERE e.status = 'CONFIRMED_AVAILABLE' AND b.is_demo = FALSE AND u.is_demo = FALSE`
  );
  const orders = await db.queryOne(
    "SELECT COUNT(*)::int AS c FROM orders WHERE is_demo = FALSE"
  );
  const paid = await db.queryOne(
    "SELECT COUNT(*)::int AS c FROM orders WHERE payment_status = 'PAID' AND is_demo = FALSE"
  );
  return {
    totalSearches: Number(searches?.c ?? 0),
    enquiriesSubmitted: Number(enquiries?.c ?? 0),
    enquiriesConfirmed: Number(confirmed?.c ?? 0),
    ordersPlaced: Number(orders?.c ?? 0),
    ordersPaid: Number(paid?.c ?? 0)
  };
}
var FORBIDDEN_HEALTH_KEYS;
var init_analyticsService = __esm({
  "src/server/services/analyticsService.ts"() {
    init_client();
    FORBIDDEN_HEALTH_KEYS = /* @__PURE__ */ new Set([
      "requestedQuery",
      "medicineName",
      "diagnosis",
      "prescription",
      "pharmacistNote",
      "customerNote",
      "productName"
    ]);
  }
});

// src/server/services/searchService.ts
function getLagosNowParts() {
  const lagosNow = new Date(Date.now() + 60 * 60 * 1e3);
  const dayOfWeek = lagosNow.getUTCDay();
  const hh = String(lagosNow.getUTCHours()).padStart(2, "0");
  const mm = String(lagosNow.getUTCMinutes()).padStart(2, "0");
  return { dayOfWeek, currentHHMM: `${hh}:${mm}` };
}
function computeIsOpenNow(hours, hoursVerified) {
  if (!hoursVerified || hours.length === 0) return false;
  const { dayOfWeek, currentHHMM } = getLagosNowParts();
  const today = hours.find((h) => h.dayOfWeek === dayOfWeek);
  if (!today || today.isClosed) return false;
  return currentHHMM >= today.openTime && currentHHMM <= today.closeTime;
}
async function loadHoursForBusinessIds(businessIds) {
  const result = /* @__PURE__ */ new Map();
  if (businessIds.length === 0) return result;
  const db = getDb();
  const rowsRes = await db.query(
    `SELECT business_id, day_of_week, open_time, close_time, is_closed
     FROM business_hours
     WHERE business_id = ANY($1::text[])
     ORDER BY day_of_week ASC`,
    [businessIds]
  );
  for (const r of rowsRes.rows) {
    const list = result.get(r.business_id) || [];
    list.push({
      dayOfWeek: toInt(r.day_of_week),
      openTime: r.open_time,
      closeTime: r.close_time,
      isClosed: toBool(r.is_closed)
    });
    result.set(r.business_id, list);
  }
  return result;
}
function mapBusinessRow(row, hoursMap) {
  const id = String(row.id);
  const hoursVerified = toBool(row.hours_verified);
  const hours = hoursMap.get(id) || [];
  return {
    id,
    organisationId: String(row.organisation_id),
    slug: String(row.slug),
    name: String(row.name),
    type: row.type,
    categoryLabel: String(row.category_label),
    tagline: String(row.tagline),
    description: String(row.description),
    verificationStatus: row.verification_status,
    pcnLicenseRef: row.pcn_license_ref ? String(row.pcn_license_ref) : null,
    superintendentPharmacist: row.superintendent_pharmacist ? String(row.superintendent_pharmacist) : null,
    area: String(row.area),
    address: String(row.address),
    landmark: String(row.landmark || ""),
    latitude: toNum(row.latitude),
    longitude: toNum(row.longitude),
    phone: String(row.phone),
    email: String(row.email),
    heroImageUrl: String(row.hero_image_url),
    isFeatured: toBool(row.is_featured),
    isDemo: toBool(row.is_demo),
    hoursVerified,
    isOpenNow: computeIsOpenNow(hours, hoursVerified),
    hours,
    averageResponseMinutes: row.average_response_minutes !== null && row.average_response_minutes !== void 0 ? toInt(row.average_response_minutes) : null,
    createdAt: toIso(row.created_at)
  };
}
function isDemoDiscoveryVisible() {
  return isDemoDataEnabled();
}
function mapPharmacyProductRow(p, biz) {
  return {
    id: String(p.id),
    businessId: biz.id,
    businessName: biz.name,
    businessSlug: biz.slug,
    businessArea: biz.area,
    businessVerificationStatus: biz.verificationStatus,
    name: String(p.name),
    brand: String(p.brand || ""),
    genericName: String(p.generic_name || ""),
    description: String(p.description || ""),
    imageUrl: p.image_url ? String(p.image_url) : null,
    strengthOrPack: String(p.strength_or_pack),
    category: String(p.category),
    requiresPharmacistReview: toBool(p.requires_pharmacist_review),
    requiresPrescription: toBool(p.requires_prescription),
    regulatoryClassification: p.regulatory_classification || "NOT_APPROVED",
    listingStatus: p.listing_status || "PENDING_ADMIN_APPROVAL",
    availabilityConfidence: p.availability_confidence,
    indicativePriceKobo: p.indicative_price_kobo !== null && p.indicative_price_kobo !== void 0 ? toInt(p.indicative_price_kobo) : null,
    stockQuantity: toInt(p.stock_quantity, 0),
    lastConfirmedAt: toIsoOrNull(p.last_confirmed_at),
    notes: p.notes ? String(p.notes) : null
  };
}
async function isPharmacyCheckoutEnabled() {
  const db = getDb();
  const row = await db.queryOne(
    "SELECT value FROM system_configurations WHERE key = 'pharmacy_online_checkout_enabled' LIMIT 1"
  );
  return row?.value === "true";
}
function encodeCursor(cursor) {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}
function decodeCursor(raw) {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (parsed.d !== 0 && parsed.d !== 1 || typeof parsed.c !== "string" || !parsed.c || typeof parsed.i !== "string" || !parsed.i) {
      throw new Error("Malformed cursor fields");
    }
    return { d: parsed.d, c: parsed.c, i: parsed.i };
  } catch {
    throw new AppError(400, "INVALID_CURSOR", "Invalid pagination cursor.");
  }
}
async function listBusinessesPaginated(filters) {
  const db = getDb();
  const rawLimit = typeof filters?.limit === "number" && Number.isFinite(filters.limit) ? Math.trunc(filters.limit) : DEFAULT_DISCOVERY_LIMIT;
  const limit = Math.min(MAX_DISCOVERY_LIMIT, Math.max(1, rawLimit));
  const clauses = ["b.verification_status = 'VERIFIED'"];
  const params = [];
  const pushParam = (val) => {
    params.push(val);
    return `$${params.length}`;
  };
  if (!isDemoDiscoveryVisible()) {
    clauses.push("b.is_demo = FALSE");
  }
  if (filters?.type) {
    clauses.push(`b.type = ${pushParam(filters.type)}`);
  }
  if (filters?.area && filters.area !== "All Osogbo") {
    clauses.push(`b.area = ${pushParam(filters.area)}`);
  }
  if (filters?.openNowOnly) {
    const { dayOfWeek, currentHHMM } = getLagosNowParts();
    const pDay = pushParam(dayOfWeek);
    const pOpen = pushParam(currentHHMM);
    const pClose = pushParam(currentHHMM);
    clauses.push(
      `b.hours_verified = TRUE AND EXISTS (
        SELECT 1 FROM business_hours bh
        WHERE bh.business_id = b.id
          AND bh.day_of_week = ${pDay}
          AND bh.is_closed = FALSE
          AND bh.open_time <= ${pOpen}
          AND bh.close_time >= ${pClose}
      )`
    );
  }
  if (filters?.cursor) {
    const cur = decodeCursor(filters.cursor);
    const curDemoBool = cur.d === 1;
    const pDemo = pushParam(curDemoBool);
    const pCreated = pushParam(cur.c);
    const pId = pushParam(cur.i);
    clauses.push(
      `(b.is_demo > ${pDemo} OR (b.is_demo = ${pDemo} AND (b.created_at < ${pCreated}::timestamptz OR (b.created_at = ${pCreated}::timestamptz AND b.id < ${pId}))))`
    );
  }
  const pLimit = pushParam(limit + 1);
  const whereSql = `WHERE ${clauses.join(" AND ")}`;
  const rowsRes = await db.query(
    `SELECT b.id, b.organisation_id, b.slug, b.name, b.type, b.category_label, b.tagline, b.description,
            b.verification_status, b.pcn_license_ref, b.superintendent_pharmacist,
            b.area, b.address, b.landmark, b.latitude, b.longitude, b.phone, b.email, b.hero_image_url,
            b.is_featured, b.is_demo, b.hours_verified, b.average_response_minutes, b.created_at
     FROM businesses b
     ${whereSql}
     ORDER BY b.is_demo ASC, b.created_at DESC, b.id DESC
     LIMIT ${pLimit}`,
    params
  );
  const hasMore = rowsRes.rows.length > limit;
  const pageRows = hasMore ? rowsRes.rows.slice(0, limit) : rowsRes.rows;
  const hoursMap = await loadHoursForBusinessIds(pageRows.map((r) => String(r.id)));
  const businesses = pageRows.map((r) => mapBusinessRow(r, hoursMap));
  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && lastRow ? encodeCursor({
    d: toBool(lastRow.is_demo) ? 1 : 0,
    c: toIso(lastRow.created_at),
    i: String(lastRow.id)
  }) : null;
  return {
    businesses,
    nextCursor,
    hasMore
  };
}
async function listBusinesses(filters) {
  const db = getDb();
  const clauses = [];
  const params = [];
  const pushParam = (val) => {
    params.push(val);
    return `$${params.length}`;
  };
  if (!filters?.includeUnverified) {
    clauses.push("verification_status = 'VERIFIED'");
  } else if (!filters?.includeSuspended) {
    clauses.push("verification_status != 'SUSPENDED'");
  }
  if (!isDemoDataEnabled() || filters?.includeDemo === false) {
    clauses.push("is_demo = FALSE");
  }
  if (filters?.type) {
    clauses.push(`type = ${pushParam(filters.type)}`);
  }
  if (filters?.area && filters.area !== "All Osogbo") {
    clauses.push(`area = ${pushParam(filters.area)}`);
  }
  if (filters?.verifiedOnly) {
    clauses.push("verification_status = 'VERIFIED'");
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rowsRes = await db.query(
    `SELECT * FROM businesses ${whereSql}
     ORDER BY is_demo ASC,
              CASE WHEN verification_status = 'VERIFIED' THEN 0 ELSE 1 END,
              created_at DESC,
              id DESC`,
    params
  );
  const hoursMap = await loadHoursForBusinessIds(rowsRes.rows.map((r) => String(r.id)));
  const mapped = rowsRes.rows.map((r) => mapBusinessRow(r, hoursMap));
  if (filters?.openNowOnly) {
    return mapped.filter((b) => b.hoursVerified && b.isOpenNow);
  }
  return mapped;
}
async function getBusinessBySlugOrId(slugOrId, options) {
  const db = getDb();
  const extraClauses = [];
  if (!options?.includeUnverified) {
    extraClauses.push("verification_status = 'VERIFIED'");
    if (!isDemoDiscoveryVisible()) {
      extraClauses.push("is_demo = FALSE");
    }
  }
  const extraSql = extraClauses.length > 0 ? `AND ${extraClauses.join(" AND ")}` : "";
  const row = await db.queryOne(
    `SELECT * FROM businesses WHERE (slug = $1 OR id = $2) ${extraSql} LIMIT 1`,
    [slugOrId, slugOrId]
  );
  if (!row) return null;
  const hoursMap = await loadHoursForBusinessIds([String(row.id)]);
  const business = mapBusinessRow(row, hoursMap);
  const productRes = await db.query(
    "SELECT * FROM pharmacy_products WHERE business_id = $1 ORDER BY availability_confidence ASC, name ASC",
    [business.id]
  );
  const pharmacyProducts = productRes.rows.map((p) => mapPharmacyProductRow(p, business));
  const menuRes = await db.query(
    "SELECT * FROM menu_items WHERE business_id = $1 ORDER BY menu_category ASC, name ASC",
    [business.id]
  );
  const menuItems = menuRes.rows.map((m) => ({
    id: String(m.id),
    businessId: business.id,
    menuCategory: String(m.menu_category),
    name: String(m.name),
    description: String(m.description),
    priceKobo: toInt(m.price_kobo),
    prepTimeMinutes: toInt(m.prep_time_minutes),
    isAvailable: toBool(m.is_available),
    dietaryNote: m.dietary_note ? String(m.dietary_note) : null,
    imageUrl: m.image_url ? String(m.image_url) : null
  }));
  return {
    business,
    pharmacyProducts,
    menuItems,
    pharmacyCheckoutEnabled: await isPharmacyCheckoutEnabled()
  };
}
async function universalSearch(params) {
  const db = getDb();
  const q = params.query.trim();
  await trackAnalyticsEvent("universal_search", params.actorRole ?? null, {
    hasQuery: q.length > 0,
    area: params.area || "All Osogbo",
    category: params.category || "ALL"
  });
  const allBusinesses = await listBusinesses({
    area: params.area,
    verifiedOnly: true,
    openNowOnly: params.openNowOnly
  });
  const allowedBizIds = allBusinesses.map((b) => b.id);
  const bizById = new Map(allBusinesses.map((b) => [b.id, b]));
  let matchedBizIds = /* @__PURE__ */ new Set();
  let pharmacyProducts = [];
  let menuItems = [];
  if (allowedBizIds.length === 0) {
    return {
      query: q,
      pharmacyCheckoutEnabled: await isPharmacyCheckoutEnabled(),
      pharmacies: [],
      pharmacyProducts: [],
      restaurants: [],
      menuItems: [],
      localBusinesses: []
    };
  }
  if (!q) {
    for (const b of allBusinesses) matchedBizIds.add(b.id);
  } else {
    const likePattern = `%${q}%`;
    const bizMatchRes = await db.query(
      `SELECT id FROM businesses
       WHERE id = ANY($1::text[])
         AND (
           to_tsvector('simple', coalesce(name, '') || ' ' || coalesce(category_label, '') || ' ' || coalesce(tagline, '') || ' ' || coalesce(area, ''))
             @@ websearch_to_tsquery('simple', $2)
           OR name ILIKE $3
           OR category_label ILIKE $3
           OR tagline ILIKE $3
           OR area ILIKE $3
           OR similarity(name, $2) >= 0.25
           OR similarity(category_label, $2) >= 0.28
         )
       ORDER BY similarity(name, $2) DESC`,
      [allowedBizIds, q, likePattern]
    );
    matchedBizIds = new Set(bizMatchRes.rows.map((r) => r.id));
  }
  const pharmacies = params.category && params.category !== "ALL" && params.category !== "PHARMACY" ? [] : allBusinesses.filter((b) => b.type === "PHARMACY" && matchedBizIds.has(b.id));
  const restaurants = params.category && params.category !== "ALL" && params.category !== "RESTAURANT" ? [] : allBusinesses.filter((b) => b.type === "RESTAURANT" && matchedBizIds.has(b.id));
  const localBusinesses = params.category && params.category !== "ALL" && params.category !== "LOCAL_BUSINESS" ? [] : allBusinesses.filter((b) => b.type === "LOCAL_BUSINESS" && matchedBizIds.has(b.id));
  if (!params.category || params.category === "ALL" || params.category === "PHARMACY") {
    const prodRes = q ? await db.query(
      `SELECT * FROM pharmacy_products
           WHERE business_id = ANY($1::text[])
             AND (
               to_tsvector('simple', coalesce(name, '') || ' ' || coalesce(brand, '') || ' ' || coalesce(generic_name, '') || ' ' || coalesce(category, ''))
                 @@ websearch_to_tsquery('simple', $2)
               OR name ILIKE $3
               OR brand ILIKE $3
               OR generic_name ILIKE $3
               OR category ILIKE $3
               OR similarity(name, $2) >= 0.25
               OR similarity(generic_name, $2) >= 0.25
             )
           ORDER BY GREATEST(similarity(name, $2), similarity(generic_name, $2)) DESC, name ASC`,
      [allowedBizIds, q, `%${q}%`]
    ) : await db.query(
      "SELECT * FROM pharmacy_products WHERE business_id = ANY($1::text[]) ORDER BY name ASC",
      [allowedBizIds]
    );
    pharmacyProducts = prodRes.rows.filter((p) => bizById.has(String(p.business_id))).map((p) => {
      const b = bizById.get(String(p.business_id));
      return mapPharmacyProductRow(p, b);
    }).sort((a, b) => {
      const bizA = bizById.get(a.businessId);
      const bizB = bizById.get(b.businessId);
      if (bizA && bizB && bizA.isDemo !== bizB.isDemo) return bizA.isDemo ? 1 : -1;
      return a.name.localeCompare(b.name);
    });
  }
  if (!params.category || params.category === "ALL" || params.category === "RESTAURANT") {
    const menuRes = q ? await db.query(
      `SELECT * FROM menu_items
           WHERE business_id = ANY($1::text[])
             AND (
               to_tsvector('simple', coalesce(name, '') || ' ' || coalesce(menu_category, '') || ' ' || coalesce(description, ''))
                 @@ websearch_to_tsquery('simple', $2)
               OR name ILIKE $3
               OR menu_category ILIKE $3
               OR description ILIKE $3
               OR similarity(name, $2) >= 0.25
             )
           ORDER BY similarity(name, $2) DESC, name ASC`,
      [allowedBizIds, q, `%${q}%`]
    ) : await db.query(
      "SELECT * FROM menu_items WHERE business_id = ANY($1::text[]) ORDER BY name ASC",
      [allowedBizIds]
    );
    menuItems = menuRes.rows.filter((m) => bizById.has(String(m.business_id))).map((m) => {
      const b = bizById.get(String(m.business_id));
      return {
        id: String(m.id),
        businessId: b.id,
        businessName: b.name,
        businessSlug: b.slug,
        businessArea: b.area,
        businessVerificationStatus: b.verificationStatus,
        menuCategory: String(m.menu_category),
        name: String(m.name),
        description: String(m.description),
        priceKobo: toInt(m.price_kobo),
        prepTimeMinutes: toInt(m.prep_time_minutes),
        isAvailable: toBool(m.is_available),
        dietaryNote: m.dietary_note ? String(m.dietary_note) : null,
        imageUrl: m.image_url ? String(m.image_url) : null
      };
    }).sort((a, b) => {
      const bizA = bizById.get(a.businessId);
      const bizB = bizById.get(b.businessId);
      if (bizA && bizB && bizA.isDemo !== bizB.isDemo) return bizA.isDemo ? 1 : -1;
      return a.name.localeCompare(b.name);
    });
  }
  return {
    query: q,
    pharmacyCheckoutEnabled: await isPharmacyCheckoutEnabled(),
    pharmacies,
    pharmacyProducts,
    restaurants,
    menuItems,
    localBusinesses
  };
}
var DEFAULT_DISCOVERY_LIMIT, MAX_DISCOVERY_LIMIT;
var init_searchService = __esm({
  "src/server/services/searchService.ts"() {
    init_demoConfig();
    init_client();
    init_errorHandler();
    init_analyticsService();
    DEFAULT_DISCOVERY_LIMIT = 5;
    MAX_DISCOVERY_LIMIT = 20;
  }
});

// src/server/services/paymentService.ts
import crypto8 from "node:crypto";
async function withOrderPaymentLock(orderId, fn) {
  const previous = orderPaymentLocks.get(orderId) || Promise.resolve();
  let releaseCurrent;
  const currentDone = new Promise((resolve) => {
    releaseCurrent = resolve;
  });
  const chained = previous.catch(() => void 0).then(() => currentDone);
  orderPaymentLocks.set(orderId, chained);
  await previous.catch(() => void 0);
  try {
    return await fn();
  } finally {
    releaseCurrent();
    if (orderPaymentLocks.get(orderId) === chained) {
      orderPaymentLocks.delete(orderId);
    }
  }
}
async function fetchWithTimeout(fetchImpl, url, init, timeoutMs = DEFAULT_GATEWAY_TIMEOUT_MS) {
  const controller = new AbortController();
  let timedOut = false;
  const externalSignal = init.signal;
  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new GatewayTimeoutError(`Gateway request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (timedOut || err instanceof GatewayTimeoutError || err instanceof Error && err.name === "AbortError" && timedOut) {
      throw new GatewayTimeoutError(`Gateway request timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}
async function parseGatewayJsonResponse(resp, provider, requestId) {
  const rawText = await resp.text().catch(() => "");
  if (!rawText || !rawText.trim()) {
    emitStructuredLog("error", "payment_gateway_empty_response", {
      requestId,
      provider,
      httpStatus: resp.status
    });
    return { ok: false, rawSnippet: "" };
  }
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      emitStructuredLog("error", "payment_gateway_malformed_response", {
        requestId,
        provider,
        httpStatus: resp.status
      });
      return { ok: false, rawSnippet: rawText.slice(0, 120) };
    }
    return { ok: true, data: parsed };
  } catch {
    emitStructuredLog("error", "payment_gateway_invalid_json", {
      requestId,
      provider,
      httpStatus: resp.status
    });
    return { ok: false, rawSnippet: rawText.slice(0, 120) };
  }
}
function isGatewayAuthFailure(httpStatus, message) {
  if (httpStatus === 401 || httpStatus === 403) return true;
  return /invalid\s+(authorization\s+)?key|invalid\s+secret|unauthorized|authentication\s+failed|bearer/i.test(
    message
  );
}
function generatePaymentReference(provider) {
  const prefix = provider === "FLUTTERWAVE" ? "FLW" : "PSK";
  const timePart = Date.now().toString(36).toUpperCase().slice(-5);
  const randPart = crypto8.randomBytes(3).toString("hex").toUpperCase();
  return `${prefix}-NIT-${timePart}${randPart}`;
}
function canUseSandboxPaymentFallback() {
  if (getAppEnvironment() === "test") {
    return true;
  }
  if (!isProductionLikeRuntime() && process.env.NITOSI_PAYMENT_MODE?.trim().toUpperCase() === "SANDBOX") {
    return true;
  }
  return false;
}
function resolveCheckoutOrigin(requestOrigin) {
  if (requestOrigin) {
    try {
      const parsed = new URL(requestOrigin);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.origin;
      }
    } catch {
    }
  }
  return getAppBaseUrl() || "http://localhost:3000";
}
function resolveGatewayCustomerEmail(customer) {
  const raw = customer.email?.trim() || "";
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
    return raw;
  }
  const cleanId = customer.id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12) || "guest";
  return `customer-${cleanId}@nitosi.ng`;
}
function sanitizeHttpsCheckoutUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}
function timingSafeHexOrStringEqual(actual, expected) {
  if (!actual || !expected) return false;
  const aBuf = Buffer.from(actual, "utf8");
  const bBuf = Buffer.from(expected, "utf8");
  if (aBuf.length !== bBuf.length) return false;
  return crypto8.timingSafeEqual(aBuf, bBuf);
}
function getDeterministicSandboxWebhookSecret() {
  return crypto8.createHmac("sha256", getRequiredSessionSecret()).update("nitosi-sandbox-webhook-v1").digest("hex");
}
function getSandboxWebhookSecret() {
  if (!canUseSandboxPaymentFallback()) {
    throw new ForbiddenError("Sandbox payment verification is disabled in this environment.");
  }
  return getDeterministicSandboxWebhookSecret();
}
function signSandboxWebhookPayload(_provider, reference, amountKobo) {
  return crypto8.createHmac("sha256", getSandboxWebhookSecret()).update(`${reference}:${amountKobo}`).digest("hex");
}
async function recordPaymentErrorDiagnosticBestEffort(params) {
  try {
    const db = getDb();
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    if (params.pendingReconciliationNote) {
      await db.execute(
        `UPDATE payments
         SET reconciliation_status = 'PENDING_RECONCILIATION',
             reconciliation_note = $1,
             last_error_code = $2,
             last_error_message = $3,
             updated_at = $4
         WHERE order_id = $5`,
        [
          params.pendingReconciliationNote.slice(0, 400),
          params.errorCode.slice(0, 80),
          params.errorMessage.slice(0, 300),
          nowIso,
          params.orderId
        ]
      );
    } else {
      await db.execute(
        `UPDATE payments
         SET last_error_code = $1,
             last_error_message = $2,
             updated_at = $3
         WHERE order_id = $4`,
        [params.errorCode.slice(0, 80), params.errorMessage.slice(0, 300), nowIso, params.orderId]
      );
    }
  } catch (err) {
    emitStructuredLog("error", "payment_diagnostic_update_failed", {
      orderId: params.orderId,
      errorCode: params.errorCode,
      message: err instanceof Error ? err.message : String(err)
    });
  }
}
function getInvalidCredentialUserMessage(provider, issue) {
  const label = provider === "PAYSTACK" ? "Paystack" : "Flutterwave";
  const expectedPrefix = provider === "PAYSTACK" ? "sk_live_... or sk_test_..." : "FLWSECK-... or FLWSECK_TEST-...";
  if (issue === "PUBLIC_KEY_USED") {
    return `${label} secret key is misconfigured (a public key was provided instead of a secret key).`;
  }
  if (issue === "WRONG_PROVIDER_KEY") {
    const other = provider === "PAYSTACK" ? "Flutterwave" : "Paystack";
    return `${label} secret key is misconfigured (a ${other} key was provided instead of a ${label} secret key).`;
  }
  if (issue === "INVALID_PREFIX") {
    return `${label} secret key has an invalid format (expected a ${label} secret key starting with ${expectedPrefix}).`;
  }
  if (issue === "CONTAINS_WHITESPACE") {
    return `${label} secret key contains invalid whitespace or formatting.`;
  }
  if (issue === "PLACEHOLDER") {
    return `${label} secret key uses a placeholder value and is not ready for checkout.`;
  }
  return `${label} credentials are invalid on the server.`;
}
async function initializeOrderPayment(customer, orderId, overrideProvider, requestId, options) {
  const cleanOrderId = orderId.trim();
  return withOrderPaymentLock(cleanOrderId, async () => {
    const db = getDb();
    const order = await db.queryOne(
      `SELECT o.id, o.customer_id, o.order_number, o.total_kobo, o.status, o.payment_status,
              o.payment_provider, o.payment_reference,
              o.requires_pharmacist_confirmation, o.requires_prescription_validation, o.is_demo,
              p.reconciliation_status
       FROM orders o
       LEFT JOIN payments p ON p.order_id = o.id
       WHERE o.id = $1
       LIMIT 1`,
      [cleanOrderId]
    );
    if (!order) throw new NotFoundError("Order not found.");
    if (toBool(order.is_demo) && (!isDemoDataEnabled() || isProductionLikeRuntime())) {
      throw new ForbiddenError("Demo orders cannot initiate live payment transactions.");
    }
    if (order.customer_id !== customer.id) throw new ForbiddenError("Cannot initialize payment for another customer.");
    if (order.payment_status === "PAID") throw new ConflictError("Order is already paid.");
    if (order.payment_status === "REFUNDED" || order.status === "CANCELLED" || order.status === "REJECTED") {
      throw new ConflictError("This order can no longer be paid.");
    }
    const totalKobo = toInt(order.total_kobo);
    if (totalKobo <= 0) {
      throw new ConflictError("Order total must be greater than zero to initialize payment.");
    }
    const provider = overrideProvider || order.payment_provider;
    const cred = inspectGatewayCredential(provider);
    const providerLabel = provider === "PAYSTACK" ? "Paystack" : "Flutterwave";
    const envVarName = provider === "PAYSTACK" ? "PAYSTACK_SECRET_KEY" : "FLW_SECRET_KEY";
    if (!cred.configured) {
      if (!canUseSandboxPaymentFallback()) {
        emitStructuredLog("error", "payment_gateway_not_configured", {
          requestId,
          orderId: cleanOrderId,
          provider,
          keyConfigured: false,
          prefixClassification: cred.prefixClassification
        });
        await recordPaymentErrorDiagnosticBestEffort({
          orderId: cleanOrderId,
          errorCode: "PAYMENT_GATEWAY_NOT_CONFIGURED",
          errorMessage: `${envVarName} is missing in ${getAppEnvironment()} environment.`
        });
        throw new ServiceUnavailableError(
          "PAYMENT_GATEWAY_NOT_CONFIGURED",
          `${providerLabel} checkout is not configured on the server. Set ${envVarName} in environment variables.`
        );
      }
    } else if (!cred.validFormat || !cred.key) {
      emitStructuredLog("error", "payment_gateway_invalid_credential", {
        requestId,
        orderId: cleanOrderId,
        provider,
        keyConfigured: true,
        issue: cred.issue,
        prefixClassification: cred.prefixClassification
      });
      const safeMessage = getInvalidCredentialUserMessage(provider, cred.issue);
      await recordPaymentErrorDiagnosticBestEffort({
        orderId: cleanOrderId,
        errorCode: "PAYMENT_GATEWAY_AUTH_ERROR",
        errorMessage: `${cred.issue} (${cred.prefixClassification})`
      });
      throw new AppError(502, "PAYMENT_GATEWAY_AUTH_ERROR", safeMessage);
    }
    const shouldRotateReference = order.payment_status !== "PENDING" || order.status === "PAYMENT_FAILED" || provider !== order.payment_provider || order.reconciliation_status === "PENDING_RECONCILIATION";
    const paymentReference = shouldRotateReference ? generatePaymentReference(provider) : order.payment_reference;
    const restoredStatus = order.status === "PAYMENT_FAILED" ? toBool(order.requires_prescription_validation) ? "AWAITING_PRESCRIPTION_VERIFICATION" : toBool(order.requires_pharmacist_confirmation) ? "AWAITING_PHARMACY_CONFIRMATION" : "PENDING" : order.status;
    const fetchImpl = options?.fetchFn || fetch;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_GATEWAY_TIMEOUT_MS;
    const appOrigin = resolveCheckoutOrigin(options?.requestOrigin);
    const customerEmail = resolveGatewayCustomerEmail(customer);
    const callbackUrl = `${appOrigin}/?payment_provider=${provider}&payment_ref=${encodeURIComponent(paymentReference)}&order_id=${encodeURIComponent(cleanOrderId)}`;
    let liveCheckoutUrl = null;
    if (cred.validFormat && cred.key) {
      try {
        const endpointUrl = provider === "FLUTTERWAVE" ? "https://api.flutterwave.com/v3/payments" : "https://api.paystack.co/transaction/initialize";
        const payload = provider === "FLUTTERWAVE" ? {
          tx_ref: paymentReference,
          amount: Number((totalKobo / 100).toFixed(2)),
          currency: "NGN",
          redirect_url: callbackUrl,
          customer: {
            email: customerEmail,
            name: customer.fullName,
            phonenumber: customer.phone || ""
          },
          meta: {
            orderId: cleanOrderId,
            orderNumber: order.order_number,
            customerId: customer.id
          },
          customizations: {
            title: "N\xEDt\xF2s\xED Osogbo Order",
            description: `Order ${order.order_number}`
          }
        } : {
          reference: paymentReference,
          amount: totalKobo,
          currency: "NGN",
          email: customerEmail,
          callback_url: callbackUrl,
          metadata: {
            orderId: cleanOrderId,
            orderNumber: order.order_number,
            customerId: customer.id
          }
        };
        const resp = await fetchWithTimeout(
          fetchImpl,
          endpointUrl,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${cred.key}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify(payload)
          },
          timeoutMs
        );
        const parsed = await parseGatewayJsonResponse(resp, provider, requestId);
        if (!parsed.ok) {
          await recordPaymentErrorDiagnosticBestEffort({
            orderId: cleanOrderId,
            errorCode: "PAYMENT_GATEWAY_INVALID_RESPONSE",
            errorMessage: `${providerLabel} returned an unreadable response (HTTP ${resp.status}).`
          });
          throw new AppError(
            502,
            "PAYMENT_GATEWAY_INVALID_RESPONSE",
            `${providerLabel} returned a malformed response while starting checkout. Please try again.`
          );
        }
        const json = parsed.data;
        const rawGatewayMessage = typeof json.message === "string" ? json.message.trim() : "";
        const gatewayAccepted = provider === "FLUTTERWAVE" ? resp.ok && json.status === "success" : resp.ok && json.status === true;
        if (!gatewayAccepted) {
          const authFailed = isGatewayAuthFailure(resp.status, rawGatewayMessage);
          const errorCode = authFailed ? "PAYMENT_GATEWAY_AUTH_ERROR" : "PAYMENT_GATEWAY_ERROR";
          emitStructuredLog("error", "payment_gateway_init_rejected", {
            requestId,
            orderId: cleanOrderId,
            provider,
            keyConfigured: true,
            prefixClassification: cred.prefixClassification,
            keyLength: cred.keyLength,
            httpStatus: resp.status,
            errorCategory: errorCode,
            gatewayMessage: rawGatewayMessage || null
          });
          await recordPaymentErrorDiagnosticBestEffort({
            orderId: cleanOrderId,
            errorCode,
            errorMessage: rawGatewayMessage || `${providerLabel} HTTP ${resp.status}`
          });
          throw new AppError(
            502,
            errorCode,
            authFailed ? `${providerLabel} gateway rejected authentication${rawGatewayMessage ? ` ("${rawGatewayMessage}")` : ""}. Please verify your ${providerLabel} secret key configuration or try another payment method.` : rawGatewayMessage || `${providerLabel} could not initialize this payment session. Please try again.`
          );
        }
        const rawCheckoutUrl = provider === "FLUTTERWAVE" ? json.data?.link : json.data?.authorization_url;
        const checkoutUrl = sanitizeHttpsCheckoutUrl(rawCheckoutUrl);
        if (!checkoutUrl) {
          emitStructuredLog("error", "payment_gateway_missing_checkout_url", {
            requestId,
            orderId: cleanOrderId,
            provider,
            httpStatus: resp.status
          });
          await recordPaymentErrorDiagnosticBestEffort({
            orderId: cleanOrderId,
            errorCode: "PAYMENT_GATEWAY_INVALID_RESPONSE",
            errorMessage: `${providerLabel} accepted initialization without a valid HTTPS checkout URL.`
          });
          throw new AppError(
            502,
            "PAYMENT_GATEWAY_INVALID_RESPONSE",
            `${providerLabel} did not return a valid secure checkout URL. Please try again.`
          );
        }
        liveCheckoutUrl = checkoutUrl;
      } catch (err) {
        if (err instanceof AppError) throw err;
        if (err instanceof GatewayTimeoutError) {
          emitStructuredLog("error", "payment_gateway_timeout", {
            requestId,
            orderId: cleanOrderId,
            provider,
            reference: paymentReference,
            prefixClassification: cred.prefixClassification
          });
          await recordPaymentErrorDiagnosticBestEffort({
            orderId: cleanOrderId,
            errorCode: "PAYMENT_GATEWAY_TIMEOUT",
            errorMessage: err.message,
            pendingReconciliationNote: `Attempted ${provider} checkout (${paymentReference}) timed out awaiting gateway response.`
          });
          throw new AppError(
            504,
            "PAYMENT_GATEWAY_TIMEOUT",
            `${providerLabel} took too long to respond. Your order is saved safely \u2014 please retry payment.`
          );
        }
        emitStructuredLog("error", "payment_gateway_network_error", {
          requestId,
          orderId: cleanOrderId,
          provider,
          prefixClassification: cred.prefixClassification,
          message: err instanceof Error ? err.message : String(err)
        });
        await recordPaymentErrorDiagnosticBestEffort({
          orderId: cleanOrderId,
          errorCode: "PAYMENT_GATEWAY_NETWORK_ERROR",
          errorMessage: err instanceof Error ? err.message : "Network error"
        });
        throw new AppError(
          502,
          "PAYMENT_GATEWAY_NETWORK_ERROR",
          `Unable to reach ${providerLabel} payment gateway right now. Please try again.`
        );
      }
    }
    const paymentMode = liveCheckoutUrl ? "LIVE" : "SANDBOX";
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    try {
      await withTransaction(async (tx) => {
        const lockedOrder = await tx.queryOne(
          "SELECT payment_status FROM orders WHERE id = $1 LIMIT 1 FOR UPDATE",
          [cleanOrderId]
        );
        if (!lockedOrder) throw new NotFoundError("Order not found.");
        if (lockedOrder.payment_status === "PAID") {
          throw new ConflictError("Order is already paid.");
        }
        await tx.execute(
          `UPDATE orders
           SET payment_status = 'INITIALIZED',
               payment_provider = $1,
               payment_reference = $2,
               status = $3,
               updated_at = $4
           WHERE id = $5`,
          [provider, paymentReference, restoredStatus, nowIso, cleanOrderId]
        );
        await tx.execute(
          `UPDATE payments
           SET status = 'INITIALIZED',
               provider = $1,
               reference = $2,
               payment_mode = $3,
               reconciliation_status = 'NONE',
               reconciliation_note = NULL,
               last_error_code = NULL,
               last_error_message = NULL,
               updated_at = $4
           WHERE order_id = $5`,
          [provider, paymentReference, paymentMode, nowIso, cleanOrderId]
        );
      });
    } catch (err) {
      if (err instanceof AppError) throw err;
      emitStructuredLog("error", "payment_state_persistence_failed", {
        requestId,
        orderId: cleanOrderId,
        provider,
        reference: paymentReference,
        mode: paymentMode,
        message: err instanceof Error ? err.message : String(err)
      });
      if (liveCheckoutUrl) {
        await recordPaymentErrorDiagnosticBestEffort({
          orderId: cleanOrderId,
          errorCode: "PAYMENT_STATE_PERSISTENCE_ERROR",
          errorMessage: err instanceof Error ? err.message : "Failed to persist initialized payment state.",
          pendingReconciliationNote: `${provider} checkout session (${paymentReference}) was created by the gateway, but persisting INITIALIZED state failed.`
        });
      }
      throw new AppError(
        500,
        "PAYMENT_STATE_PERSISTENCE_ERROR",
        "Checkout session could not be recorded safely. Please check your order status or retry payment."
      );
    }
    await recordAuditLogSafe({
      actor: customer,
      action: "PAYMENT_INITIALIZED",
      entityType: "ORDER",
      entityId: cleanOrderId,
      requestId,
      details: `Payment initialized via ${provider} (${paymentMode}) for ${order.order_number}`,
      metadata: { provider, reference: paymentReference, amountKobo: totalKobo, mode: paymentMode }
    });
    if (liveCheckoutUrl) {
      return {
        provider,
        reference: paymentReference,
        amountKobo: totalKobo,
        currency: "NGN",
        mode: "LIVE",
        checkoutUrl: liveCheckoutUrl
      };
    }
    const sandboxSig = signSandboxWebhookPayload(provider, paymentReference, totalKobo);
    return {
      provider,
      reference: paymentReference,
      amountKobo: totalKobo,
      currency: "NGN",
      mode: "SANDBOX",
      checkoutUrl: null,
      sandboxVerificationToken: sandboxSig
    };
  });
}
async function initializeUssdBankCharge(params) {
  const bank = NIGERIAN_USSD_BANKS.find((b) => b.code === params.bankCode);
  if (!bank) {
    throw new ConflictError("Unsupported Nigerian bank USSD code.");
  }
  return withOrderPaymentLock(params.orderId.trim(), async () => {
    const db = getDb();
    const order = await db.queryOne(
      `SELECT o.id, o.customer_id, o.order_number, o.total_kobo, o.status, o.payment_status,
              o.payment_provider, o.payment_reference, p.reconciliation_status
       FROM orders o
       LEFT JOIN payments p ON p.order_id = o.id
       WHERE o.id = $1 LIMIT 1`,
      [params.orderId.trim()]
    );
    if (!order) throw new NotFoundError("Order not found.");
    if (order.customer_id !== params.customerId) {
      throw new ForbiddenError("Cannot initialize USSD payment for another customer.");
    }
    if (order.payment_status === "PAID") {
      throw new ConflictError("Order is already paid.");
    }
    const totalKobo = toInt(order.total_kobo);
    if (totalKobo <= 0) {
      throw new ConflictError("Order total must be greater than zero to initialize payment.");
    }
    const cred = inspectGatewayCredential("FLUTTERWAVE");
    if (!cred.configured) {
      if (!canUseSandboxPaymentFallback()) {
        emitStructuredLog("error", "ussd_gateway_not_configured", {
          requestId: params.requestId,
          orderId: order.id,
          provider: "FLUTTERWAVE",
          keyConfigured: false
        });
        await recordPaymentErrorDiagnosticBestEffort({
          orderId: order.id,
          errorCode: "PAYMENT_GATEWAY_NOT_CONFIGURED",
          errorMessage: "FLW_SECRET_KEY is missing in environment variables."
        });
        throw new ServiceUnavailableError(
          "PAYMENT_GATEWAY_NOT_CONFIGURED",
          "Flutterwave USSD checkout is not configured on the server. Set FLW_SECRET_KEY in environment variables."
        );
      }
    } else if (!cred.validFormat || !cred.key) {
      emitStructuredLog("error", "ussd_gateway_invalid_credential", {
        requestId: params.requestId,
        orderId: order.id,
        provider: "FLUTTERWAVE",
        issue: cred.issue,
        prefixClassification: cred.prefixClassification
      });
      const safeMsg = getInvalidCredentialUserMessage("FLUTTERWAVE", cred.issue);
      await recordPaymentErrorDiagnosticBestEffort({
        orderId: order.id,
        errorCode: "PAYMENT_GATEWAY_AUTH_ERROR",
        errorMessage: `${cred.issue} (${cred.prefixClassification})`
      });
      throw new AppError(502, "PAYMENT_GATEWAY_AUTH_ERROR", safeMsg);
    }
    const shouldRotateReference = order.payment_provider !== "FLUTTERWAVE" || order.payment_status !== "PENDING" || order.status === "PAYMENT_FAILED" || order.reconciliation_status === "PENDING_RECONCILIATION";
    const paymentReference = shouldRotateReference ? generatePaymentReference("FLUTTERWAVE") : order.payment_reference;
    const email = resolveGatewayCustomerEmail({
      id: order.customer_id,
      email: params.customerEmail || ""
    });
    const fetchImpl = params.fetchFn || fetch;
    const timeoutMs = params.timeoutMs ?? DEFAULT_GATEWAY_TIMEOUT_MS;
    const markUssdFailure = async (errorCode, errorMessage) => {
      const failIso = (/* @__PURE__ */ new Date()).toISOString();
      await withTransaction(async (tx) => {
        await tx.execute(
          `UPDATE orders
           SET payment_status = 'FAILED',
               payment_provider = 'FLUTTERWAVE',
               payment_reference = $1,
               updated_at = $2
           WHERE id = $3`,
          [paymentReference, failIso, order.id]
        );
        await tx.execute(
          `UPDATE payments
           SET status = 'FAILED',
               provider = 'FLUTTERWAVE',
               reference = $1,
               payment_mode = 'LIVE',
               reconciliation_status = 'NONE',
               last_error_code = $2,
               last_error_message = $3,
               failed_at = $4,
               updated_at = $4
           WHERE order_id = $5`,
          [paymentReference, errorCode.slice(0, 80), errorMessage.slice(0, 300), failIso, order.id]
        );
      });
    };
    if (cred.validFormat && cred.key) {
      try {
        const resp = await fetchWithTimeout(
          fetchImpl,
          "https://api.flutterwave.com/v3/charges?type=ussd",
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${cred.key}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              tx_ref: paymentReference,
              account_bank: bank.code,
              amount: Number((totalKobo / 100).toFixed(2)),
              currency: "NGN",
              email,
              phone_number: params.customerPhone,
              fullname: params.customerName || "Nitosi Customer"
            })
          },
          timeoutMs
        );
        const parsed = await parseGatewayJsonResponse(resp, "FLUTTERWAVE", params.requestId);
        if (!parsed.ok) {
          await markUssdFailure(
            "PAYMENT_GATEWAY_INVALID_RESPONSE",
            `Flutterwave USSD returned unreadable JSON (HTTP ${resp.status})`
          );
          return {
            provider: "FLUTTERWAVE",
            reference: paymentReference,
            orderNumber: order.order_number,
            amountKobo: totalKobo,
            bankCode: bank.code,
            bankLabel: bank.label,
            mode: "LIVE",
            failed: true,
            errorCode: "PAYMENT_GATEWAY_INVALID_RESPONSE",
            bankInstruction: "Bank USSD service returned an unreadable response. Please retry or choose another bank."
          };
        }
        const json = parsed.data;
        const note = json.meta?.authorization?.note || json.data?.meta?.authorization?.note || json.data?.payment_code || null;
        if (resp.ok && json.status === "success" && typeof note === "string" && note.trim().length > 0) {
          const cleanNote = note.trim();
          const nowIso2 = (/* @__PURE__ */ new Date()).toISOString();
          try {
            await withTransaction(async (tx) => {
              const lockedOrder = await tx.queryOne(
                "SELECT payment_status FROM orders WHERE id = $1 LIMIT 1 FOR UPDATE",
                [order.id]
              );
              if (lockedOrder?.payment_status === "PAID") {
                throw new ConflictError("Order is already paid.");
              }
              await tx.execute(
                `UPDATE orders
                 SET payment_status = 'INITIALIZED',
                     payment_provider = 'FLUTTERWAVE',
                     payment_reference = $1,
                     updated_at = $2
                 WHERE id = $3`,
                [paymentReference, nowIso2, order.id]
              );
              await tx.execute(
                `UPDATE payments
                 SET status = 'INITIALIZED',
                     provider = 'FLUTTERWAVE',
                     reference = $1,
                     payment_mode = 'LIVE',
                     reconciliation_status = 'NONE',
                     reconciliation_note = NULL,
                     last_error_code = NULL,
                     last_error_message = NULL,
                     updated_at = $2
                 WHERE order_id = $3`,
                [paymentReference, nowIso2, order.id]
              );
            });
          } catch (err) {
            if (err instanceof AppError) throw err;
            await recordPaymentErrorDiagnosticBestEffort({
              orderId: order.id,
              errorCode: "PAYMENT_STATE_PERSISTENCE_ERROR",
              errorMessage: err instanceof Error ? err.message : "Failed to persist USSD initialization state.",
              pendingReconciliationNote: `Flutterwave USSD prompt (${paymentReference}) succeeded but persisting INITIALIZED state failed.`
            });
            throw new AppError(
              500,
              "PAYMENT_STATE_PERSISTENCE_ERROR",
              "USSD prompt could not be saved safely. Please check your order status before retrying."
            );
          }
          return {
            provider: "FLUTTERWAVE",
            reference: paymentReference,
            orderNumber: order.order_number,
            amountKobo: totalKobo,
            bankCode: bank.code,
            bankLabel: bank.label,
            mode: "LIVE",
            failed: false,
            bankInstruction: cleanNote
          };
        }
        const rawMsg = typeof json.message === "string" ? json.message.trim() : "";
        const authFailed = isGatewayAuthFailure(resp.status, rawMsg);
        const errorCode = !resp.ok || json.status !== "success" ? authFailed ? "PAYMENT_GATEWAY_AUTH_ERROR" : "PAYMENT_GATEWAY_ERROR" : "PAYMENT_GATEWAY_INVALID_RESPONSE";
        emitStructuredLog("error", "ussd_gateway_init_rejected", {
          requestId: params.requestId,
          orderId: order.id,
          provider: "FLUTTERWAVE",
          prefixClassification: cred.prefixClassification,
          httpStatus: resp.status,
          errorCategory: errorCode,
          gatewayMessage: rawMsg || null
        });
        await markUssdFailure(errorCode, rawMsg || `Flutterwave USSD HTTP ${resp.status}`);
        return {
          provider: "FLUTTERWAVE",
          reference: paymentReference,
          orderNumber: order.order_number,
          amountKobo: totalKobo,
          bankCode: bank.code,
          bankLabel: bank.label,
          mode: "LIVE",
          failed: true,
          errorCode,
          bankInstruction: rawMsg || "Bank USSD prompt failed. Please try another bank."
        };
      } catch (err) {
        if (err instanceof AppError) throw err;
        if (err instanceof GatewayTimeoutError) {
          emitStructuredLog("error", "ussd_gateway_timeout", {
            requestId: params.requestId,
            orderId: order.id,
            provider: "FLUTTERWAVE",
            reference: paymentReference
          });
          await recordPaymentErrorDiagnosticBestEffort({
            orderId: order.id,
            errorCode: "PAYMENT_GATEWAY_TIMEOUT",
            errorMessage: err.message,
            pendingReconciliationNote: `Attempted Flutterwave USSD charge (${paymentReference}) timed out.`
          });
          return {
            provider: "FLUTTERWAVE",
            reference: paymentReference,
            orderNumber: order.order_number,
            amountKobo: totalKobo,
            bankCode: bank.code,
            bankLabel: bank.label,
            mode: "LIVE",
            failed: true,
            errorCode: "PAYMENT_GATEWAY_TIMEOUT",
            bankInstruction: "Bank USSD request timed out. Your order is saved; retry anytime via Check an order."
          };
        }
        emitStructuredLog("error", "ussd_gateway_network_error", {
          requestId: params.requestId,
          orderId: order.id,
          provider: "FLUTTERWAVE",
          message: err instanceof Error ? err.message : String(err)
        });
        await markUssdFailure(
          "PAYMENT_GATEWAY_NETWORK_ERROR",
          err instanceof Error ? err.message : "Network error"
        );
        return {
          provider: "FLUTTERWAVE",
          reference: paymentReference,
          orderNumber: order.order_number,
          amountKobo: totalKobo,
          bankCode: bank.code,
          bankLabel: bank.label,
          mode: "LIVE",
          failed: true,
          errorCode: "PAYMENT_GATEWAY_NETWORK_ERROR",
          bankInstruction: "Bank USSD service unreachable. Your order is saved; retry anytime via Check an order."
        };
      }
    }
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    await withTransaction(async (tx) => {
      await tx.execute(
        `UPDATE orders
         SET payment_status = 'INITIALIZED',
             payment_provider = 'FLUTTERWAVE',
             payment_reference = $1,
             updated_at = $2
         WHERE id = $3`,
        [paymentReference, nowIso, order.id]
      );
      await tx.execute(
        `UPDATE payments
         SET status = 'INITIALIZED',
             provider = 'FLUTTERWAVE',
             reference = $1,
             payment_mode = 'SANDBOX',
             reconciliation_status = 'NONE',
             reconciliation_note = NULL,
             last_error_code = NULL,
             last_error_message = NULL,
             updated_at = $2
         WHERE order_id = $3`,
        [paymentReference, nowIso, order.id]
      );
    });
    const sandboxSig = signSandboxWebhookPayload("FLUTTERWAVE", paymentReference, totalKobo);
    const nairaTotal = `N${Math.round(totalKobo / 100).toLocaleString("en-NG")}`;
    return {
      provider: "FLUTTERWAVE",
      reference: paymentReference,
      orderNumber: order.order_number,
      amountKobo: totalKobo,
      bankCode: bank.code,
      bankLabel: bank.label,
      mode: "SANDBOX",
      failed: false,
      bankInstruction: `SANDBOX TEST: Dial ${bank.dialHint} or confirm ${paymentReference} (${nairaTotal})`,
      sandboxVerificationToken: sandboxSig
    };
  });
}
async function recordVerifiedPaymentOutcome(params) {
  if (params.currency && params.currency.trim().toUpperCase() !== "NGN") {
    throw new ConflictError(`Unsupported payment currency (${params.currency.trim()}). Expected NGN.`);
  }
  if (!params.gatewayTransactionId || params.gatewayTransactionId.trim().length < 2) {
    throw new ConflictError("Missing valid gateway transaction identifier.");
  }
  const outcome = await withTransaction(async (tx) => {
    const duplicate = await tx.queryOne(
      "SELECT id FROM payment_webhook_events WHERE event_id = $1 LIMIT 1",
      [params.eventId]
    );
    const order = await tx.queryOne(
      `SELECT o.id, o.order_number, o.customer_id, o.total_kobo, o.status, o.payment_status,
              o.payment_provider, o.payment_reference, b.organisation_id, b.name AS business_name
       FROM orders o
       JOIN businesses b ON b.id = o.business_id
       WHERE o.payment_reference = $1
       LIMIT 1
       FOR UPDATE OF o`,
      [params.reference]
    );
    if (!order) throw new NotFoundError("Referenced order not found.");
    if (params.expectedCustomerId && order.customer_id !== params.expectedCustomerId) {
      throw new ForbiddenError("Cannot verify or complete payment for another customer.");
    }
    const paymentRow = await tx.queryOne(
      `SELECT id, provider, reference, amount_kobo, currency, status, payment_mode
       FROM payments
       WHERE order_id = $1
       LIMIT 1
       FOR UPDATE`,
      [order.id]
    );
    if (!paymentRow) {
      throw new ConflictError("Payment record missing for order.");
    }
    if (order.payment_provider !== paymentRow.provider || order.payment_reference !== paymentRow.reference || toInt(paymentRow.amount_kobo) !== toInt(order.total_kobo)) {
      throw new ConflictError("Order and payment records are out of sync. Manual reconciliation required.");
    }
    if (params.provider !== order.payment_provider || params.provider !== paymentRow.provider) {
      throw new ConflictError(
        `Payment provider mismatch: expected ${order.payment_provider}, received ${params.provider}.`
      );
    }
    if (params.expectedMode && paymentRow.payment_mode !== params.expectedMode) {
      throw new ForbiddenError(
        `Payment mode mismatch: ${paymentRow.payment_mode} payments cannot be settled via ${params.expectedMode} path.`
      );
    }
    if (duplicate || order.payment_status === "PAID" || order.payment_status === "REFUNDED" || paymentRow.status === "PAID" || paymentRow.status === "REFUNDED") {
      return {
        idempotentDuplicate: true,
        orderStatus: order.status,
        paymentStatus: order.payment_status,
        staffIds: [],
        order
      };
    }
    const totalKobo = toInt(order.total_kobo);
    if (params.status === "successful" && params.amountKobo !== totalKobo) {
      throw new ConflictError("Payment amount does not match server-calculated order total.");
    }
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    await tx.execute(
      `INSERT INTO payment_webhook_events (id, provider, event_id, reference, payload_json, verified, processed_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, TRUE, $6)`,
      [
        crypto8.randomUUID(),
        params.provider,
        params.eventId,
        params.reference,
        JSON.stringify({
          reference: params.reference,
          amountKobo: params.amountKobo,
          currency: (params.currency || "NGN").toUpperCase(),
          status: params.status,
          source: params.verificationSource
        }),
        nowIso
      ]
    );
    if (params.status === "successful") {
      await tx.execute(
        `UPDATE payments
         SET status = 'PAID',
             gateway_transaction_id = $1,
             paid_at = $2,
             reconciliation_status = 'RECONCILED',
             last_error_code = NULL,
             last_error_message = NULL,
             updated_at = $2
         WHERE order_id = $3`,
        [params.gatewayTransactionId.trim(), nowIso, order.id]
      );
      await tx.execute("UPDATE orders SET payment_status = 'PAID', updated_at = $1 WHERE id = $2", [
        nowIso,
        order.id
      ]);
      await tx.execute(
        "INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
        [
          crypto8.randomUUID(),
          order.id,
          order.status,
          `Payment verified via ${params.provider} (${params.gatewayTransactionId.trim()}).`,
          params.verificationSource === "SANDBOX_COMPLETE" ? "Sandbox Payment Gateway" : "Payment Gateway",
          nowIso
        ]
      );
      const staffRes = await tx.query(
        "SELECT user_id FROM organisation_memberships WHERE organisation_id = $1",
        [order.organisation_id]
      );
      return {
        idempotentDuplicate: false,
        orderStatus: order.status,
        paymentStatus: "PAID",
        staffIds: staffRes.rows.map((s) => s.user_id),
        order
      };
    }
    await tx.execute(
      `UPDATE payments
       SET status = 'FAILED',
           gateway_transaction_id = COALESCE(NULLIF($1, ''), gateway_transaction_id),
           failed_at = $2,
           last_error_code = 'PAYMENT_FAILED',
           last_error_message = 'Gateway reported payment failed.',
           updated_at = $2
       WHERE order_id = $3`,
      [params.gatewayTransactionId.trim(), nowIso, order.id]
    );
    await tx.execute(
      "UPDATE orders SET payment_status = 'FAILED', status = 'PAYMENT_FAILED', updated_at = $1 WHERE id = $2",
      [nowIso, order.id]
    );
    return {
      idempotentDuplicate: false,
      orderStatus: "PAYMENT_FAILED",
      paymentStatus: "FAILED",
      staffIds: [],
      order
    };
  });
  if (!outcome.idempotentDuplicate && outcome.paymentStatus === "PAID") {
    for (const userId of outcome.staffIds) {
      await createNotificationSafe({
        userId,
        title: `Paid order ${outcome.order.order_number}`,
        message: "Verified payment received. Ready for team review and acceptance.",
        category: "ORDER"
      });
    }
    await createNotificationSafe({
      userId: outcome.order.customer_id,
      title: `Payment confirmed for ${outcome.order.order_number}`,
      message: `Lovely! Your order is in \u2014 ${outcome.order.business_name} has received it.`,
      category: "ORDER"
    });
    await trackAnalyticsEvent("payment_verified", "CUSTOMER", {
      provider: params.provider,
      mode: params.expectedMode || "LIVE",
      amountKobo: toInt(outcome.order.total_kobo)
    });
    await recordAuditLogSafe({
      actorId: outcome.order.customer_id,
      actorRole: "SYSTEM",
      action: "PAYMENT_CONFIRMED",
      entityType: "ORDER",
      entityId: outcome.order.id,
      requestId: params.requestId,
      details: `Payment confirmed via ${params.provider} (${params.verificationSource}) for ${outcome.order.order_number}`,
      metadata: { provider: params.provider, reference: params.reference, source: params.verificationSource }
    });
  }
  return {
    idempotentDuplicate: outcome.idempotentDuplicate,
    orderId: outcome.order.id,
    orderNumber: outcome.order.order_number,
    orderStatus: outcome.orderStatus,
    paymentStatus: outcome.paymentStatus
  };
}
async function verifyAndProcessPaymentWebhook(params) {
  const sig = params.signatureHeader?.trim() || "";
  if (params.provider === "FLUTTERWAVE") {
    const flwWebhookSecret = sanitizeGatewaySecret(process.env.FLW_WEBHOOK_HASH);
    if (!flwWebhookSecret) {
      emitStructuredLog("error", "webhook_secret_missing", {
        requestId: params.requestId,
        provider: "FLUTTERWAVE"
      });
      throw new ServiceUnavailableError(
        "PAYMENT_GATEWAY_NOT_CONFIGURED",
        "Flutterwave webhook verification is not configured on the server."
      );
    }
    if (!sig || !timingSafeHexOrStringEqual(sig, flwWebhookSecret)) {
      throw new UnauthorizedError("Invalid payment webhook signature.");
    }
  } else {
    const paystackCred = inspectGatewayCredential("PAYSTACK");
    if (!paystackCred.configured) {
      emitStructuredLog("error", "webhook_secret_missing", {
        requestId: params.requestId,
        provider: "PAYSTACK"
      });
      throw new ServiceUnavailableError(
        "PAYMENT_GATEWAY_NOT_CONFIGURED",
        "Paystack webhook verification is not configured on the server."
      );
    }
    if (!paystackCred.validFormat || !paystackCred.key) {
      emitStructuredLog("error", "webhook_secret_invalid", {
        requestId: params.requestId,
        provider: "PAYSTACK",
        issue: paystackCred.issue,
        prefixClassification: paystackCred.prefixClassification
      });
      throw new UnauthorizedError("Invalid payment webhook signature.");
    }
    if (!params.rawBody || params.rawBody.length === 0) {
      throw new UnauthorizedError("Missing raw webhook request body for signature verification.");
    }
    const expectedHmac = crypto8.createHmac("sha512", paystackCred.key).update(params.rawBody).digest("hex");
    if (!sig || !timingSafeHexOrStringEqual(sig.toLowerCase(), expectedHmac.toLowerCase())) {
      throw new UnauthorizedError("Invalid payment webhook signature.");
    }
  }
  const outcome = await recordVerifiedPaymentOutcome({
    provider: params.provider,
    eventId: params.eventId,
    reference: params.reference,
    amountKobo: params.amountKobo,
    currency: params.currency,
    gatewayTransactionId: params.gatewayTransactionId,
    status: params.status,
    verificationSource: "WEBHOOK",
    expectedMode: "LIVE",
    requestId: params.requestId
  });
  return {
    idempotentDuplicate: outcome.idempotentDuplicate,
    orderStatus: outcome.orderStatus,
    paymentStatus: outcome.paymentStatus
  };
}
async function completeSandboxPayment(params) {
  if (!canUseSandboxPaymentFallback()) {
    throw new ForbiddenError("Sandbox payment completion is disabled in this environment.");
  }
  const sig = params.sandboxSignatureHeader?.trim() || "";
  const expectedSig = signSandboxWebhookPayload(params.provider, params.reference, params.amountKobo);
  if (!sig || !timingSafeHexOrStringEqual(sig, expectedSig)) {
    throw new UnauthorizedError("Invalid sandbox payment signature.");
  }
  const outcome = await recordVerifiedPaymentOutcome({
    provider: params.provider,
    eventId: params.eventId,
    reference: params.reference,
    amountKobo: params.amountKobo,
    currency: "NGN",
    gatewayTransactionId: params.gatewayTransactionId,
    status: params.status,
    verificationSource: "SANDBOX_COMPLETE",
    expectedMode: "SANDBOX",
    expectedCustomerId: params.actor && params.actor.role !== "ADMIN" ? params.actor.id : void 0,
    requestId: params.requestId
  });
  return {
    idempotentDuplicate: outcome.idempotentDuplicate,
    orderStatus: outcome.orderStatus,
    paymentStatus: outcome.paymentStatus
  };
}
async function verifyOrderPaymentWithGateway(actor, input, requestId, options) {
  const cleanRef = input.reference.trim();
  const db = getDb();
  const order = await db.queryOne(
    `SELECT id, customer_id, order_number, total_kobo, status, payment_status, payment_provider, payment_reference
     FROM orders
     WHERE payment_reference = $1
     LIMIT 1`,
    [cleanRef]
  );
  if (!order) {
    throw new NotFoundError("Payment reference not found.");
  }
  if (input.orderId && input.orderId.trim() !== order.id) {
    throw new ConflictError("Payment reference does not match the specified order.");
  }
  if (actor.role !== "ADMIN" && order.customer_id !== actor.id) {
    throw new ForbiddenError("Cannot verify payment for another customer\u2019s order.");
  }
  const provider = input.provider || order.payment_provider;
  if (provider !== order.payment_provider) {
    throw new ConflictError(
      `Payment verification provider mismatch: order uses ${order.payment_provider}, requested ${provider}.`
    );
  }
  if (order.payment_status === "PAID") {
    return {
      idempotentDuplicate: true,
      orderId: order.id,
      orderNumber: order.order_number,
      provider,
      reference: order.payment_reference,
      orderStatus: order.status,
      paymentStatus: "PAID"
    };
  }
  const fetchImpl = options?.fetchFn || fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_GATEWAY_TIMEOUT_MS;
  if (provider === "PAYSTACK") {
    const paystackCred = inspectGatewayCredential("PAYSTACK");
    if (!paystackCred.configured) {
      throw new ServiceUnavailableError(
        "PAYMENT_GATEWAY_NOT_CONFIGURED",
        "Paystack verification is not configured on the server. Set PAYSTACK_SECRET_KEY."
      );
    }
    if (!paystackCred.validFormat || !paystackCred.key) {
      throw new AppError(
        502,
        "PAYMENT_GATEWAY_AUTH_ERROR",
        getInvalidCredentialUserMessage("PAYSTACK", paystackCred.issue)
      );
    }
    let json;
    try {
      const resp = await fetchWithTimeout(
        fetchImpl,
        `https://api.paystack.co/transaction/verify/${encodeURIComponent(order.payment_reference)}`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${paystackCred.key}` }
        },
        timeoutMs
      );
      const parsed = await parseGatewayJsonResponse(resp, "PAYSTACK", requestId);
      if (!parsed.ok) {
        throw new AppError(
          502,
          "PAYMENT_GATEWAY_INVALID_RESPONSE",
          "Paystack returned a malformed response during verification."
        );
      }
      json = parsed.data;
      if (!resp.ok || !json.status || !json.data) {
        const msg = json.message || "";
        const authErr = isGatewayAuthFailure(resp.status, msg);
        throw new AppError(
          502,
          authErr ? "PAYMENT_GATEWAY_AUTH_ERROR" : "PAYMENT_GATEWAY_ERROR",
          authErr ? `Paystack gateway rejected authentication${msg ? ` ("${msg}")` : ""}.` : msg || "Could not verify transaction with Paystack."
        );
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err instanceof GatewayTimeoutError) {
        throw new AppError(504, "PAYMENT_GATEWAY_TIMEOUT", "Paystack verification timed out. Please try again.");
      }
      throw new AppError(502, "PAYMENT_GATEWAY_NETWORK_ERROR", "Unable to reach Paystack verification endpoint.");
    }
    if (json.data.reference && json.data.reference !== order.payment_reference) {
      throw new ConflictError("Gateway verification reference mismatch.");
    }
    if (json.data.currency && json.data.currency.toUpperCase() !== "NGN") {
      throw new ConflictError("Unsupported payment currency returned by Paystack.");
    }
    const txStatus2 = String(json.data.status || "").toLowerCase();
    if (txStatus2 === "success") {
      const result = await recordVerifiedPaymentOutcome({
        provider: "PAYSTACK",
        eventId: `verify:PAYSTACK:${order.payment_reference}:${json.data.id ?? "ok"}`,
        reference: order.payment_reference,
        amountKobo: toInt(json.data.amount),
        currency: json.data.currency,
        gatewayTransactionId: String(json.data.id || order.payment_reference),
        status: "successful",
        verificationSource: "GATEWAY_VERIFY",
        expectedMode: "LIVE",
        requestId
      });
      return {
        idempotentDuplicate: result.idempotentDuplicate,
        orderId: result.orderId,
        orderNumber: result.orderNumber,
        provider: "PAYSTACK",
        reference: order.payment_reference,
        orderStatus: result.orderStatus,
        paymentStatus: result.paymentStatus
      };
    }
    if (txStatus2 === "failed" || txStatus2 === "reversed") {
      const result = await recordVerifiedPaymentOutcome({
        provider: "PAYSTACK",
        eventId: `verify:PAYSTACK:${order.payment_reference}:failed:${json.data.id ?? "0"}`,
        reference: order.payment_reference,
        amountKobo: toInt(json.data.amount),
        currency: json.data.currency,
        gatewayTransactionId: String(json.data.id || order.payment_reference),
        status: "failed",
        verificationSource: "GATEWAY_VERIFY",
        expectedMode: "LIVE",
        requestId
      });
      return {
        idempotentDuplicate: result.idempotentDuplicate,
        orderId: result.orderId,
        orderNumber: result.orderNumber,
        provider: "PAYSTACK",
        reference: order.payment_reference,
        orderStatus: result.orderStatus,
        paymentStatus: result.paymentStatus,
        message: "Paystack reported that this payment attempt failed."
      };
    }
    return {
      idempotentDuplicate: false,
      orderId: order.id,
      orderNumber: order.order_number,
      provider: "PAYSTACK",
      reference: order.payment_reference,
      orderStatus: order.status,
      paymentStatus: order.payment_status,
      message: "Payment has not been completed at Paystack yet. You can complete or retry payment anytime."
    };
  }
  const flwCred = inspectGatewayCredential("FLUTTERWAVE");
  if (!flwCred.configured) {
    throw new ServiceUnavailableError(
      "PAYMENT_GATEWAY_NOT_CONFIGURED",
      "Flutterwave verification is not configured on the server. Set FLW_SECRET_KEY."
    );
  }
  if (!flwCred.validFormat || !flwCred.key) {
    throw new AppError(
      502,
      "PAYMENT_GATEWAY_AUTH_ERROR",
      getInvalidCredentialUserMessage("FLUTTERWAVE", flwCred.issue)
    );
  }
  if (input.gatewayStatus?.toLowerCase() === "cancelled") {
    return {
      idempotentDuplicate: false,
      orderId: order.id,
      orderNumber: order.order_number,
      provider: "FLUTTERWAVE",
      reference: order.payment_reference,
      orderStatus: order.status,
      paymentStatus: order.payment_status,
      message: "Checkout was cancelled before payment completed. Your order stays saved so you can retry anytime."
    };
  }
  const cleanTxId = input.transactionId?.trim();
  const verifyUrl = cleanTxId && /^[A-Za-z0-9_-]+$/.test(cleanTxId) ? `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(cleanTxId)}/verify` : `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(order.payment_reference)}`;
  let flwJson;
  try {
    const resp = await fetchWithTimeout(
      fetchImpl,
      verifyUrl,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${flwCred.key}` }
      },
      timeoutMs
    );
    const parsed = await parseGatewayJsonResponse(resp, "FLUTTERWAVE", requestId);
    if (!parsed.ok) {
      throw new AppError(
        502,
        "PAYMENT_GATEWAY_INVALID_RESPONSE",
        "Flutterwave returned a malformed response during verification."
      );
    }
    flwJson = parsed.data;
    if (!resp.ok || flwJson.status !== "success" || !flwJson.data) {
      const msg = flwJson.message || "";
      const authErr = isGatewayAuthFailure(resp.status, msg);
      throw new AppError(
        502,
        authErr ? "PAYMENT_GATEWAY_AUTH_ERROR" : "PAYMENT_GATEWAY_ERROR",
        authErr ? `Flutterwave gateway rejected authentication${msg ? ` ("${msg}")` : ""}.` : msg || "Could not verify transaction with Flutterwave."
      );
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (err instanceof GatewayTimeoutError) {
      throw new AppError(504, "PAYMENT_GATEWAY_TIMEOUT", "Flutterwave verification timed out. Please try again.");
    }
    throw new AppError(502, "PAYMENT_GATEWAY_NETWORK_ERROR", "Unable to reach Flutterwave verification endpoint.");
  }
  if (flwJson.data.tx_ref && flwJson.data.tx_ref !== order.payment_reference) {
    throw new ConflictError("Gateway verification reference mismatch.");
  }
  if (flwJson.data.currency && flwJson.data.currency.toUpperCase() !== "NGN") {
    throw new ConflictError("Unsupported payment currency returned by Flutterwave.");
  }
  const paidMajor = Number(flwJson.data.charged_amount ?? flwJson.data.amount ?? 0);
  const paidKobo = Number.isFinite(paidMajor) ? Math.round(paidMajor * 100) : 0;
  const txStatus = String(flwJson.data.status || "").toLowerCase();
  if (txStatus === "successful") {
    const result = await recordVerifiedPaymentOutcome({
      provider: "FLUTTERWAVE",
      eventId: `verify:FLUTTERWAVE:${order.payment_reference}:${flwJson.data.id ?? "ok"}`,
      reference: order.payment_reference,
      amountKobo: paidKobo,
      currency: flwJson.data.currency,
      gatewayTransactionId: String(flwJson.data.id || order.payment_reference),
      status: "successful",
      verificationSource: "GATEWAY_VERIFY",
      expectedMode: "LIVE",
      requestId
    });
    return {
      idempotentDuplicate: result.idempotentDuplicate,
      orderId: result.orderId,
      orderNumber: result.orderNumber,
      provider: "FLUTTERWAVE",
      reference: order.payment_reference,
      orderStatus: result.orderStatus,
      paymentStatus: result.paymentStatus
    };
  }
  if (txStatus === "failed") {
    const result = await recordVerifiedPaymentOutcome({
      provider: "FLUTTERWAVE",
      eventId: `verify:FLUTTERWAVE:${order.payment_reference}:failed:${flwJson.data.id ?? "0"}`,
      reference: order.payment_reference,
      amountKobo: paidKobo,
      currency: flwJson.data.currency,
      gatewayTransactionId: String(flwJson.data.id || order.payment_reference),
      status: "failed",
      verificationSource: "GATEWAY_VERIFY",
      expectedMode: "LIVE",
      requestId
    });
    return {
      idempotentDuplicate: result.idempotentDuplicate,
      orderId: result.orderId,
      orderNumber: result.orderNumber,
      provider: "FLUTTERWAVE",
      reference: order.payment_reference,
      orderStatus: result.orderStatus,
      paymentStatus: result.paymentStatus,
      message: "Flutterwave reported that this payment attempt failed."
    };
  }
  return {
    idempotentDuplicate: false,
    orderId: order.id,
    orderNumber: order.order_number,
    provider: "FLUTTERWAVE",
    reference: order.payment_reference,
    orderStatus: order.status,
    paymentStatus: order.payment_status,
    message: "Payment has not been completed at Flutterwave yet. You can complete or retry payment anytime."
  };
}
async function findInconsistentPaymentRecords() {
  const db = getDb();
  const [
    initMismatchRes,
    pendingReconcileRes,
    providerRefRes,
    amountRes,
    paidAuditRes,
    paidParityRes,
    dupWebhookRes
  ] = await Promise.all([
    db.query(
      `SELECT o.id AS order_id, o.order_number, o.payment_status AS order_payment_status,
              p.status AS payment_status, o.payment_provider AS provider, o.payment_reference AS reference
       FROM orders o
       LEFT JOIN payments p ON p.order_id = o.id
       WHERE (o.payment_status = 'INITIALIZED' AND (p.id IS NULL OR p.status <> 'INITIALIZED'))
          OR (p.status = 'INITIALIZED' AND o.payment_status <> 'INITIALIZED')`
    ),
    db.query(
      `SELECT o.id AS order_id, o.order_number, p.provider, p.reference,
              p.reconciliation_note, p.last_error_code
       FROM payments p
       JOIN orders o ON o.id = p.order_id
       WHERE p.reconciliation_status = 'PENDING_RECONCILIATION'
       ORDER BY p.updated_at DESC`
    ),
    db.query(
      `SELECT o.id AS order_id, o.order_number, o.payment_provider AS order_provider,
              p.provider AS payment_provider, o.payment_reference AS order_reference,
              p.reference AS payment_reference
       FROM orders o
       LEFT JOIN payments p ON p.order_id = o.id
       WHERE p.id IS NULL
          OR o.payment_provider <> p.provider
          OR o.payment_reference <> p.reference`
    ),
    db.query(
      `SELECT o.id AS order_id, o.order_number, o.total_kobo AS order_total_kobo,
              p.amount_kobo AS payment_amount_kobo
       FROM orders o
       LEFT JOIN payments p ON p.order_id = o.id
       WHERE p.id IS NULL OR o.total_kobo <> p.amount_kobo`
    ),
    db.query(
      `SELECT o.id AS order_id, o.order_number, o.payment_status AS order_payment_status,
              p.status AS payment_status, p.payment_mode, p.gateway_transaction_id,
              COALESCE(ev.verified_count, 0)::int AS verified_events
       FROM orders o
       LEFT JOIN payments p ON p.order_id = o.id
       LEFT JOIN (
         SELECT reference, COUNT(*) AS verified_count
         FROM payment_webhook_events
         WHERE verified = TRUE
         GROUP BY reference
       ) ev ON ev.reference = o.payment_reference
       WHERE (o.payment_status = 'PAID' OR p.status = 'PAID')
         AND (p.gateway_transaction_id IS NULL OR p.gateway_transaction_id = '' OR COALESCE(ev.verified_count, 0) = 0)`
    ),
    db.query(
      `SELECT o.id AS order_id, o.order_number, o.payment_status AS order_payment_status,
              p.status AS payment_status
       FROM orders o
       LEFT JOIN payments p ON p.order_id = o.id
       WHERE (o.payment_status = 'PAID' AND (p.status IS NULL OR p.status <> 'PAID'))
          OR (p.status = 'PAID' AND o.payment_status <> 'PAID')`
    ),
    db.query(
      `SELECT reference, COUNT(*)::int AS event_count
       FROM payment_webhook_events
       GROUP BY reference
       HAVING COUNT(*) > 1`
    )
  ]);
  return {
    checkedAt: (/* @__PURE__ */ new Date()).toISOString(),
    initializedOrdersWithoutInitializedPayment: initMismatchRes.rows.map((r) => ({
      orderId: String(r.order_id),
      orderNumber: String(r.order_number),
      orderPaymentStatus: String(r.order_payment_status),
      paymentStatus: r.payment_status ? String(r.payment_status) : null,
      provider: String(r.provider),
      reference: String(r.reference)
    })),
    pendingReconciliationPayments: pendingReconcileRes.rows.map((r) => ({
      orderId: String(r.order_id),
      orderNumber: String(r.order_number),
      provider: String(r.provider),
      reference: String(r.reference),
      reconciliationNote: r.reconciliation_note ? String(r.reconciliation_note) : null,
      lastErrorCode: r.last_error_code ? String(r.last_error_code) : null
    })),
    providerOrReferenceMismatches: providerRefRes.rows.map((r) => ({
      orderId: String(r.order_id),
      orderNumber: String(r.order_number),
      orderProvider: String(r.order_provider),
      paymentProvider: r.payment_provider ? String(r.payment_provider) : null,
      orderReference: String(r.order_reference),
      paymentReference: r.payment_reference ? String(r.payment_reference) : null
    })),
    amountMismatches: amountRes.rows.map((r) => ({
      orderId: String(r.order_id),
      orderNumber: String(r.order_number),
      orderTotalKobo: toInt(r.order_total_kobo),
      paymentAmountKobo: r.payment_amount_kobo !== null && r.payment_amount_kobo !== void 0 ? toInt(r.payment_amount_kobo) : null
    })),
    paidWithoutVerifiedGatewayRecord: paidAuditRes.rows.map((r) => ({
      orderId: String(r.order_id),
      orderNumber: String(r.order_number),
      orderPaymentStatus: String(r.order_payment_status),
      paymentStatus: r.payment_status ? String(r.payment_status) : null,
      paymentMode: r.payment_mode ? String(r.payment_mode) : null,
      gatewayTransactionId: r.gateway_transaction_id ? String(r.gateway_transaction_id) : null,
      verifiedWebhookEventsCount: toInt(r.verified_events)
    })),
    paidParityMismatches: paidParityRes.rows.map((r) => ({
      orderId: String(r.order_id),
      orderNumber: String(r.order_number),
      orderPaymentStatus: String(r.order_payment_status),
      paymentStatus: r.payment_status ? String(r.payment_status) : null
    })),
    duplicateReferenceWebhookEvents: dupWebhookRes.rows.map((r) => ({
      reference: String(r.reference),
      eventCount: toInt(r.event_count)
    }))
  };
}
async function reconcilePendingPayments(actor, options) {
  const db = getDb();
  const limit = Math.max(1, Math.min(options?.limit ?? 20, 100));
  const candidatesRes = await db.query(
    `SELECT o.id AS order_id, o.order_number, o.payment_provider AS provider,
            o.payment_reference AS reference, p.reconciliation_status
     FROM orders o
     JOIN payments p ON p.order_id = o.id
     WHERE p.payment_mode = 'LIVE'
       AND o.payment_status IN ('PENDING', 'INITIALIZED')
       AND (p.reconciliation_status = 'PENDING_RECONCILIATION' OR o.payment_status = 'INITIALIZED')
     ORDER BY o.updated_at ASC
     LIMIT $1`,
    [limit]
  );
  const results = [];
  let settledCount = 0;
  let failedCount = 0;
  let unresolvedCount = 0;
  for (const candidate of candidatesRes.rows) {
    try {
      const verified = await verifyOrderPaymentWithGateway(
        actor,
        {
          reference: candidate.reference,
          orderId: candidate.order_id,
          provider: candidate.provider
        },
        options?.requestId,
        { fetchFn: options?.fetchFn, timeoutMs: options?.timeoutMs }
      );
      if (verified.paymentStatus === "PAID") {
        settledCount++;
        results.push({
          orderId: candidate.order_id,
          orderNumber: candidate.order_number,
          provider: candidate.provider,
          reference: candidate.reference,
          outcome: "SETTLED",
          detail: "Gateway confirmed successful settlement; order marked PAID."
        });
      } else if (verified.paymentStatus === "FAILED") {
        failedCount++;
        await db.execute(
          "UPDATE payments SET reconciliation_status = 'RECONCILED', reconciliation_note = 'Gateway confirmed payment failed.', updated_at = $1 WHERE order_id = $2",
          [(/* @__PURE__ */ new Date()).toISOString(), candidate.order_id]
        );
        results.push({
          orderId: candidate.order_id,
          orderNumber: candidate.order_number,
          provider: candidate.provider,
          reference: candidate.reference,
          outcome: "MARKED_FAILED",
          detail: "Gateway confirmed transaction failed."
        });
      } else {
        unresolvedCount++;
        results.push({
          orderId: candidate.order_id,
          orderNumber: candidate.order_number,
          provider: candidate.provider,
          reference: candidate.reference,
          outcome: "STILL_PENDING",
          detail: verified.message || "Gateway shows payment is not completed yet."
        });
      }
    } catch (err) {
      unresolvedCount++;
      const message = err instanceof Error ? err.message : "Unable to confirm gateway outcome.";
      await recordPaymentErrorDiagnosticBestEffort({
        orderId: candidate.order_id,
        errorCode: err instanceof AppError ? err.code : "RECONCILIATION_UNRESOLVED",
        errorMessage: message,
        pendingReconciliationNote: `Reconciliation check could not establish outcome for ${candidate.provider} (${candidate.reference}): ${message}`
      });
      results.push({
        orderId: candidate.order_id,
        orderNumber: candidate.order_number,
        provider: candidate.provider,
        reference: candidate.reference,
        outcome: "UNRESOLVED",
        detail: message
      });
    }
  }
  return {
    checkedCount: candidatesRes.rows.length,
    settledCount,
    failedCount,
    unresolvedCount,
    results
  };
}
async function refundOrderPayment(actor, orderId, reason, requestId) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const order = await withTransaction(async (tx) => {
    const found = await tx.queryOne("SELECT id, order_number, customer_id, payment_status FROM orders WHERE id = $1 LIMIT 1 FOR UPDATE", [
      orderId
    ]);
    if (!found) throw new NotFoundError("Order not found.");
    if (found.payment_status !== "PAID") {
      throw new ConflictError("Only paid orders can be refunded.");
    }
    await tx.execute("UPDATE payments SET status = 'REFUNDED', updated_at = $1 WHERE order_id = $2", [
      nowIso,
      orderId
    ]);
    await tx.execute("UPDATE orders SET payment_status = 'REFUNDED', status = 'CANCELLED', updated_at = $1 WHERE id = $2", [
      nowIso,
      orderId
    ]);
    await recordAuditLogSafe(
      {
        actor,
        action: "PAYMENT_REFUNDED",
        entityType: "ORDER",
        entityId: orderId,
        requestId,
        details: reason
      },
      tx
    );
    return found;
  });
  await createNotificationSafe({
    userId: order.customer_id,
    title: `Refund processed for ${order.order_number}`,
    message: reason,
    category: "ORDER"
  });
  return { status: "REFUNDED" };
}
async function getGatewayDiagnostics(options) {
  const paystackCred = inspectGatewayCredential("PAYSTACK");
  const flwCred = inspectGatewayCredential("FLUTTERWAVE");
  const flwWebhookConfigured = Boolean(sanitizeGatewaySecret(process.env.FLW_WEBHOOK_HASH));
  const paystackDiag = {
    envVar: "PAYSTACK_SECRET_KEY",
    configured: paystackCred.configured,
    validFormat: paystackCred.validFormat,
    issue: paystackCred.issue,
    prefixClassification: paystackCred.prefixClassification,
    keyLength: paystackCred.keyLength,
    webhookSecretConfigured: Boolean(paystackCred.key)
  };
  const flwDiag = {
    envVar: "FLW_SECRET_KEY",
    configured: flwCred.configured,
    validFormat: flwCred.validFormat,
    issue: flwCred.issue,
    prefixClassification: flwCred.prefixClassification,
    keyLength: flwCred.keyLength,
    webhookSecretConfigured: flwWebhookConfigured
  };
  if (options?.probe) {
    const fetchImpl = options.fetchFn || fetch;
    const timeoutMs = options.timeoutMs ?? 8e3;
    if (paystackCred.validFormat && paystackCred.key) {
      try {
        const resp = await fetchWithTimeout(
          fetchImpl,
          "https://api.paystack.co/transaction?perPage=1",
          {
            method: "GET",
            headers: { Authorization: `Bearer ${paystackCred.key}` }
          },
          timeoutMs
        );
        const parsed = await parseGatewayJsonResponse(resp, "PAYSTACK");
        const msg = parsed.ok && typeof parsed.data.message === "string" ? parsed.data.message : null;
        paystackDiag.liveProbe = {
          attempted: true,
          ok: Boolean(resp.ok && parsed.ok && parsed.data.status === true),
          httpStatus: resp.status,
          gatewayMessage: msg
        };
      } catch (err) {
        paystackDiag.liveProbe = {
          attempted: true,
          ok: false,
          httpStatus: null,
          gatewayMessage: err instanceof Error ? err.message : "Probe request failed"
        };
      }
    } else {
      paystackDiag.liveProbe = {
        attempted: false,
        ok: false,
        httpStatus: null,
        gatewayMessage: paystackCred.configured ? `Skipped due to ${paystackCred.issue}` : "PAYSTACK_SECRET_KEY missing"
      };
    }
    if (flwCred.validFormat && flwCred.key) {
      try {
        const resp = await fetchWithTimeout(
          fetchImpl,
          "https://api.flutterwave.com/v3/banks/NG",
          {
            method: "GET",
            headers: { Authorization: `Bearer ${flwCred.key}` }
          },
          timeoutMs
        );
        const parsed = await parseGatewayJsonResponse(resp, "FLUTTERWAVE");
        const msg = parsed.ok && typeof parsed.data.message === "string" ? parsed.data.message : null;
        flwDiag.liveProbe = {
          attempted: true,
          ok: Boolean(resp.ok && parsed.ok && parsed.data.status === "success"),
          httpStatus: resp.status,
          gatewayMessage: msg
        };
      } catch (err) {
        flwDiag.liveProbe = {
          attempted: true,
          ok: false,
          httpStatus: null,
          gatewayMessage: err instanceof Error ? err.message : "Probe request failed"
        };
      }
    } else {
      flwDiag.liveProbe = {
        attempted: false,
        ok: false,
        httpStatus: null,
        gatewayMessage: flwCred.configured ? `Skipped due to ${flwCred.issue}` : "FLW_SECRET_KEY missing"
      };
    }
  }
  return {
    environment: getAppEnvironment(),
    vercelEnv: process.env.VERCEL_ENV?.trim() || null,
    nodeEnv: process.env.NODE_ENV?.trim() || null,
    sandboxFallbackEnabled: canUseSandboxPaymentFallback(),
    paystack: paystackDiag,
    flutterwave: flwDiag
  };
}
var DEFAULT_GATEWAY_TIMEOUT_MS, GatewayTimeoutError, orderPaymentLocks, NIGERIAN_USSD_BANKS;
var init_paymentService = __esm({
  "src/server/services/paymentService.ts"() {
    init_demoConfig();
    init_env();
    init_client();
    init_errorHandler();
    init_requestLogger();
    init_jobScheduler();
    init_analyticsService();
    init_adminService();
    DEFAULT_GATEWAY_TIMEOUT_MS = 12e3;
    GatewayTimeoutError = class extends Error {
      constructor(message = "Gateway request timed out.") {
        super(message);
        this.name = "GatewayTimeoutError";
      }
    };
    orderPaymentLocks = /* @__PURE__ */ new Map();
    NIGERIAN_USSD_BANKS = [
      { code: "058", label: "GTBank", dialHint: "*737#" },
      { code: "044", label: "Access Bank", dialHint: "*901#" },
      { code: "011", label: "First Bank", dialHint: "*894#" },
      { code: "033", label: "UBA", dialHint: "*919#" },
      { code: "057", label: "Zenith Bank", dialHint: "*966#" },
      { code: "050", label: "Ecobank", dialHint: "*326#" }
    ];
  }
});

// src/server/services/orderService.ts
import crypto9 from "node:crypto";
async function hydrateOrders(orderRows) {
  if (orderRows.length === 0) return [];
  const db = getDb();
  const orderIds = orderRows.map((o) => String(o.id));
  const [itemsRes, historyRes, deliveryRes] = await Promise.all([
    db.query("SELECT * FROM order_items WHERE order_id = ANY($1::text[])", [orderIds]),
    db.query("SELECT * FROM order_status_history WHERE order_id = ANY($1::text[]) ORDER BY created_at ASC", [orderIds]),
    db.query(
      `SELECT d.*,
              COALESCE(rp.full_name, p.name, 'N\xEDt\xF2s\xED Rider') AS partner_name,
              COALESCE(rp.phone, p.phone, '') AS partner_phone
       FROM delivery_requests d
       LEFT JOIN delivery_partners p ON p.id = d.partner_id
       LEFT JOIN rider_profiles rp ON rp.id = d.rider_id
       WHERE d.order_id = ANY($1::text[])`,
      [orderIds]
    )
  ]);
  const itemsMap = /* @__PURE__ */ new Map();
  for (const i of itemsRes.rows) {
    const oid = String(i.order_id);
    const list = itemsMap.get(oid) || [];
    list.push({
      id: String(i.id),
      menuItemId: i.menu_item_id ? String(i.menu_item_id) : null,
      pharmacyProductId: i.pharmacy_product_id ? String(i.pharmacy_product_id) : null,
      itemName: String(i.item_name),
      unitPriceKobo: toInt(i.unit_price_kobo),
      quantity: toInt(i.quantity),
      lineTotalKobo: toInt(i.line_total_kobo)
    });
    itemsMap.set(oid, list);
  }
  const historyMap = /* @__PURE__ */ new Map();
  for (const h of historyRes.rows) {
    const oid = String(h.order_id);
    const list = historyMap.get(oid) || [];
    list.push({
      id: String(h.id),
      status: h.status,
      note: String(h.note || ""),
      actorName: String(h.actor_name),
      createdAt: toIso(h.created_at)
    });
    historyMap.set(oid, list);
  }
  const deliveryMap = /* @__PURE__ */ new Map();
  for (const dRow of deliveryRes.rows) {
    deliveryMap.set(String(dRow.order_id), {
      id: String(dRow.id),
      riderId: dRow.rider_id ? String(dRow.rider_id) : null,
      partnerName: String(dRow.partner_name),
      partnerPhone: String(dRow.partner_phone),
      status: dRow.status,
      estimatedMinutes: toInt(dRow.estimated_minutes),
      isApproachingDestination: toBool(dRow.is_approaching_destination),
      proofNote: dRow.proof_note ? String(dRow.proof_note) : null,
      issueReport: dRow.issue_report ? String(dRow.issue_report) : null,
      updatedAt: toIso(dRow.updated_at)
    });
  }
  return orderRows.map((o) => {
    const orderId = String(o.id);
    return {
      id: orderId,
      orderNumber: String(o.order_number),
      orderCategory: o.order_category || "RESTAURANT",
      orderChannel: o.order_channel === "USSD" ? "USSD" : "WEB",
      customerId: String(o.customer_id),
      customerName: String(o.customer_name),
      customerPhone: String(o.customer_phone),
      businessId: String(o.business_id),
      businessName: String(o.business_name),
      businessSlug: String(o.business_slug),
      businessPhone: String(o.business_phone || ""),
      businessArea: String(o.business_area || o.delivery_area),
      fulfilmentMethod: o.fulfilment_method,
      deliveryArea: String(o.delivery_area),
      deliveryAddress: String(o.delivery_address),
      deliveryInstructions: String(o.delivery_instructions || ""),
      requiresPharmacistConfirmation: toBool(o.requires_pharmacist_confirmation),
      requiresPrescriptionValidation: toBool(o.requires_prescription_validation),
      prescriptionReference: o.prescription_reference ? String(o.prescription_reference) : null,
      prescriptionVerified: toBool(o.prescription_verified),
      subtotalKobo: toInt(o.subtotal_kobo),
      deliveryFeeKobo: toInt(o.delivery_fee_kobo),
      serviceFeeKobo: toInt(o.service_fee_kobo),
      totalKobo: toInt(o.total_kobo),
      status: o.status,
      paymentStatus: o.payment_status,
      paymentProvider: o.payment_provider,
      paymentReference: String(o.payment_reference),
      isDemo: toBool(o.is_demo),
      createdAt: toIso(o.created_at),
      updatedAt: toIso(o.updated_at),
      items: itemsMap.get(orderId) || [],
      history: historyMap.get(orderId) || [],
      delivery: deliveryMap.get(orderId) || null
    };
  });
}
async function createOrder(customer, input, requestId) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const orderId = crypto9.randomUUID();
  const orderNumber = `ORD-OSG-${crypto9.randomBytes(3).toString("hex").toUpperCase()}`;
  const paymentReference = generatePaymentReference(input.paymentProvider);
  const businessId = input.businessId.trim();
  if (!businessId) {
    throw new ConflictError("Business identifier is required.");
  }
  const idempotencyKey = input.idempotencyKey?.trim() || null;
  const intentId = input.intentId?.trim() || null;
  const orderChannel = input.orderChannel === "USSD" ? "USSD" : "WEB";
  const ussdSessionId = input.ussdSessionId?.trim() || null;
  const pharmacyCheckoutEnabled = await isPharmacyCheckoutEnabled();
  const { row, wasExisting } = await withTransaction(async (tx) => {
    if (idempotencyKey) {
      const existingByKey = await tx.queryOne(
        `SELECT o.*, u.full_name AS customer_name, u.phone AS customer_phone,
                b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
         FROM orders o
         JOIN users u ON u.id = o.customer_id
         JOIN businesses b ON b.id = o.business_id
         WHERE o.customer_id = $1 AND o.idempotency_key = $2 LIMIT 1`,
        [customer.id, idempotencyKey]
      );
      if (existingByKey) {
        return { row: existingByKey, wasExisting: true };
      }
    }
    if (intentId) {
      const intentRow = await tx.queryOne("SELECT id, user_id, consumed_order_id FROM purchase_intents WHERE id = $1 LIMIT 1", [intentId]);
      if (intentRow) {
        if (intentRow.user_id && intentRow.user_id !== customer.id) {
          throw new ForbiddenError("Cannot place order using another customer\u2019s saved selection.");
        }
        if (intentRow.consumed_order_id) {
          const consumedOrder = await tx.queryOne(
            `SELECT o.*, u.full_name AS customer_name, u.phone AS customer_phone,
                    b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
             FROM orders o
             JOIN users u ON u.id = o.customer_id
             JOIN businesses b ON b.id = o.business_id
             WHERE o.id = $1 LIMIT 1`,
            [intentRow.consumed_order_id]
          );
          if (consumedOrder) {
            return { row: consumedOrder, wasExisting: true };
          }
        }
      }
    }
    if (input.customerPhone && input.customerPhone.trim().length >= 10) {
      await tx.execute("UPDATE users SET phone = $1, updated_at = $2 WHERE id = $3", [
        input.customerPhone.trim(),
        nowIso,
        customer.id
      ]);
    }
    const biz = await tx.queryOne("SELECT id, name, organisation_id, type, verification_status FROM businesses WHERE id = $1 LIMIT 1", [
      businessId
    ]);
    if (!biz) throw new NotFoundError("Business not found.");
    if (biz.verification_status === "SUSPENDED") {
      throw new ConflictError("This business is currently suspended.");
    }
    const isPharmacy = biz.type === "PHARMACY";
    const orderCategory = isPharmacy ? "PHARMACY" : "RESTAURANT";
    let requiresPharmacistConfirmation = false;
    let requiresPrescriptionValidation = false;
    let initialStatus = "PENDING";
    const prescriptionRef = input.prescriptionReference?.trim() || null;
    const resolvedItems = [];
    if (isPharmacy) {
      if (!pharmacyCheckoutEnabled) {
        throw new ForbiddenError(
          "Online pharmaceutical ordering is currently disabled under N\xEDt\xF2s\xED regulatory configuration. Please submit an availability enquiry to the pharmacy instead."
        );
      }
      if (biz.verification_status !== "VERIFIED") {
        throw new ForbiddenError(
          "Only verified licensed pharmacies may accept online pharmaceutical orders. Submit an availability enquiry instead."
        );
      }
      for (const reqItem of input.items) {
        if (!Number.isInteger(reqItem.quantity) || reqItem.quantity < 1 || reqItem.quantity > 25) {
          throw new ConflictError("Item quantity must be a whole number between 1 and 25.");
        }
        const pharmacyProductId = reqItem.pharmacyProductId?.trim() || "";
        if (!pharmacyProductId) {
          throw new ConflictError("Pharmacy orders must reference valid pharmacy products.");
        }
        const p = await tx.queryOne(
          `SELECT id, name, strength_or_pack, indicative_price_kobo, stock_quantity,
                  availability_confidence, requires_pharmacist_review, requires_prescription,
                  regulatory_classification, listing_status
           FROM pharmacy_products
           WHERE id = $1 AND business_id = $2 LIMIT 1`,
          [pharmacyProductId, biz.id]
        );
        if (!p) {
          throw new NotFoundError(`Pharmacy product ${pharmacyProductId} does not belong to ${biz.name}.`);
        }
        if (p.regulatory_classification === "PROHIBITED_CONTROLLED") {
          throw new ForbiddenError(
            `${p.name} is a controlled substance and is strictly prohibited from online sale or delivery.`
          );
        }
        if (p.regulatory_classification === "NOT_APPROVED" || p.listing_status !== "ACTIVE") {
          throw new ForbiddenError(
            `${p.name} has not received administrative approval for online pharmaceutical ordering.`
          );
        }
        const stockQty = toInt(p.stock_quantity);
        if (p.availability_confidence === "UNAVAILABLE" || stockQty < reqItem.quantity) {
          throw new ConflictError(`${p.name} does not have sufficient confirmed stock (${stockQty} available).`);
        }
        const unitPrice = p.indicative_price_kobo !== null ? toInt(p.indicative_price_kobo) : 0;
        if (unitPrice <= 0) {
          throw new ConflictError(`${p.name} requires an availability quote before ordering.`);
        }
        if (toBool(p.requires_prescription) || p.regulatory_classification === "REQUIRES_PRESCRIPTION") {
          requiresPrescriptionValidation = true;
        }
        if (toBool(p.requires_pharmacist_review) || p.regulatory_classification === "REQUIRES_PHARMACIST_REVIEW" || p.availability_confidence === "AWAITING_CONFIRMATION") {
          requiresPharmacistConfirmation = true;
        }
        const stockUpdate = await tx.execute(
          "UPDATE pharmacy_products SET stock_quantity = stock_quantity - $1, updated_at = $2 WHERE id = $3 AND stock_quantity >= $4",
          [reqItem.quantity, nowIso, p.id, reqItem.quantity]
        );
        if (stockUpdate.rowCount === 0) {
          throw new ConflictError(`${p.name} just ran out of available stock.`);
        }
        resolvedItems.push({
          menuItemId: null,
          pharmacyProductId: p.id,
          itemName: `${p.name} (${p.strength_or_pack})`,
          unitPriceKobo: unitPrice,
          quantity: reqItem.quantity,
          lineTotalKobo: unitPrice * reqItem.quantity
        });
      }
      if (requiresPrescriptionValidation && (!prescriptionRef || prescriptionRef.length < 4)) {
        throw new ConflictError(
          "A prescription reference from your prescribing clinician is required to order prescription-only medicines."
        );
      }
      if (requiresPrescriptionValidation) {
        initialStatus = "AWAITING_PRESCRIPTION_VERIFICATION";
      } else if (requiresPharmacistConfirmation) {
        initialStatus = "AWAITING_PHARMACY_CONFIRMATION";
      }
    } else {
      for (const reqItem of input.items) {
        if (!Number.isInteger(reqItem.quantity) || reqItem.quantity < 1 || reqItem.quantity > 25) {
          throw new ConflictError("Item quantity must be a whole number between 1 and 25.");
        }
        const menuItemId = reqItem.menuItemId?.trim() || "";
        if (!menuItemId) {
          throw new ConflictError("Menu orders must reference valid menu items.");
        }
        const m = await tx.queryOne("SELECT id, name, price_kobo, is_available FROM menu_items WHERE id = $1 AND business_id = $2 LIMIT 1", [
          menuItemId,
          biz.id
        ]);
        if (!m) throw new NotFoundError(`Menu item ${menuItemId} does not belong to ${biz.name}.`);
        if (!toBool(m.is_available)) throw new ConflictError(`${m.name} is currently marked unavailable.`);
        const unitPrice = toInt(m.price_kobo);
        resolvedItems.push({
          menuItemId: m.id,
          pharmacyProductId: null,
          itemName: m.name,
          unitPriceKobo: unitPrice,
          quantity: reqItem.quantity,
          lineTotalKobo: unitPrice * reqItem.quantity
        });
      }
    }
    const totals = calculateOrderTotalsKobo({
      lineItems: resolvedItems.map((i) => ({ unitPriceKobo: i.unitPriceKobo, quantity: i.quantity })),
      fulfilmentMethod: input.fulfilmentMethod,
      deliveryArea: input.deliveryArea
    });
    await tx.execute(
      `INSERT INTO orders (
        id, order_number, order_category, order_channel, ussd_session_id,
        customer_id, business_id, fulfilment_method,
        delivery_area, delivery_address, delivery_instructions,
        requires_pharmacist_confirmation, requires_prescription_validation,
        prescription_reference, prescription_verified,
        subtotal_kobo, delivery_fee_kobo, service_fee_kobo, total_kobo,
        status, payment_status, payment_provider, payment_reference, idempotency_key,
        created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, FALSE, $15, $16, $17, $18, $19, 'PENDING', $20, $21, $22, $23, $24)`,
      [
        orderId,
        orderNumber,
        orderCategory,
        orderChannel,
        ussdSessionId,
        customer.id,
        biz.id,
        input.fulfilmentMethod,
        input.deliveryArea,
        input.deliveryAddress,
        input.deliveryInstructions,
        requiresPharmacistConfirmation,
        requiresPrescriptionValidation,
        prescriptionRef,
        totals.subtotalKobo,
        totals.deliveryFeeKobo,
        totals.serviceFeeKobo,
        totals.totalKobo,
        initialStatus,
        input.paymentProvider,
        paymentReference,
        idempotencyKey,
        nowIso,
        nowIso
      ]
    );
    if (intentId) {
      await tx.execute(
        "UPDATE purchase_intents SET user_id = $1, consumed_order_id = $2, consumed_at = $3, updated_at = $4 WHERE id = $5",
        [customer.id, orderId, nowIso, nowIso, intentId]
      );
    }
    for (const item of resolvedItems) {
      await tx.execute(
        "INSERT INTO order_items (id, order_id, menu_item_id, pharmacy_product_id, item_name, unit_price_kobo, quantity, line_total_kobo) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        [
          crypto9.randomUUID(),
          orderId,
          item.menuItemId,
          item.pharmacyProductId,
          item.itemName,
          item.unitPriceKobo,
          item.quantity,
          item.lineTotalKobo
        ]
      );
    }
    const initialNote = isPharmacy ? requiresPrescriptionValidation ? "Lovely! Your pharmacy order is in and queued for pharmacist prescription verification." : requiresPharmacistConfirmation ? "Lovely! Your pharmacy order is in and awaiting pharmacist shelf confirmation." : "Lovely! Your pharmacy order is in and awaiting payment confirmation." : "Lovely! Your order is in and awaiting payment verification.";
    await tx.execute(
      "INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
      [crypto9.randomUUID(), orderId, initialStatus, initialNote, customer.fullName, nowIso]
    );
    const initialCred = inspectGatewayCredential(input.paymentProvider);
    const initialPaymentMode = canUseSandboxPaymentFallback() && !initialCred.configured ? "SANDBOX" : "LIVE";
    await tx.execute(
      `INSERT INTO payments (id, order_id, provider, reference, amount_kobo, currency, status, payment_mode, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'NGN', 'PENDING', $6, $7, $8)`,
      [
        crypto9.randomUUID(),
        orderId,
        input.paymentProvider,
        paymentReference,
        totals.totalKobo,
        initialPaymentMode,
        nowIso,
        nowIso
      ]
    );
    const fullRow = await tx.queryOne(
      `SELECT o.*, u.full_name AS customer_name, u.phone AS customer_phone,
              b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
       FROM orders o
       JOIN users u ON u.id = o.customer_id
       JOIN businesses b ON b.id = o.business_id
       WHERE o.id = $1`,
      [orderId]
    );
    return { row: fullRow, wasExisting: false };
  });
  const order = (await hydrateOrders([row]))[0];
  if (!wasExisting) {
    await trackAnalyticsEvent("order_created", customer.role, {
      orderCategory: order.orderCategory,
      fulfilmentMethod: input.fulfilmentMethod,
      totalKobo: order.totalKobo
    });
    await recordAuditLogSafe({
      actor: customer,
      action: "ORDER_CREATED",
      entityType: "ORDER",
      entityId: order.id,
      requestId,
      details: `Order ${order.orderNumber} (${order.orderCategory}) created for ${order.businessName}`,
      metadata: { orderNumber: order.orderNumber, totalKobo: order.totalKobo }
    });
  }
  return order;
}
async function listCustomerOrders(customerId) {
  const db = getDb();
  const rowsRes = await db.query(
    `SELECT o.*, u.full_name AS customer_name, u.phone AS customer_phone,
            b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
     FROM orders o
     JOIN users u ON u.id = o.customer_id
     JOIN businesses b ON b.id = o.business_id
     WHERE o.customer_id = $1
     ORDER BY o.created_at DESC`,
    [customerId]
  );
  return hydrateOrders(rowsRes.rows);
}
async function listMerchantOrders(organisationId) {
  const db = getDb();
  const rowsRes = await db.query(
    `SELECT o.*, u.full_name AS customer_name, u.phone AS customer_phone,
            b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
     FROM orders o
     JOIN users u ON u.id = o.customer_id
     JOIN businesses b ON b.id = o.business_id
     WHERE b.organisation_id = $1
     ORDER BY CASE WHEN o.status IN (
       'PENDING','AWAITING_PHARMACY_CONFIRMATION','AWAITING_PRESCRIPTION_VERIFICATION',
       'ACCEPTED','PREPARING','READY','READY_FOR_COLLECTION','READY_FOR_DISPATCH','OUT_FOR_DELIVERY'
     ) THEN 0 ELSE 1 END, o.created_at DESC`,
    [organisationId]
  );
  return hydrateOrders(rowsRes.rows);
}
async function transitionMerchantOrderStatus(merchantUser, organisationId, orderId, nextStatus, note, options) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const { fullRow, prevStatus, customerId, orderNumber, businessName, shouldDispatchRider } = await withTransaction(async (tx) => {
    const row = await tx.queryOne(
      `SELECT o.id, o.order_number, o.order_category, o.customer_id, o.status, o.payment_status,
              o.fulfilment_method, o.delivery_area, o.requires_prescription_validation, o.prescription_verified,
              b.organisation_id, b.name AS business_name
       FROM orders o
       JOIN businesses b ON b.id = o.business_id
       WHERE o.id = $1 LIMIT 1`,
      [orderId]
    );
    if (!row) throw new NotFoundError("Order not found.");
    if (row.organisation_id !== organisationId) {
      throw new ForbiddenError("Cannot update another business\u2019s order.");
    }
    if (!canTransitionOrder(row.status, nextStatus)) {
      throw new ConflictError(`Order cannot transition from ${row.status} to ${nextStatus}.`);
    }
    if (nextStatus === "ACCEPTED" && row.payment_status !== "PAID") {
      throw new ConflictError("Cannot accept order before payment is verified server-side.");
    }
    if (row.status === "AWAITING_PRESCRIPTION_VERIFICATION" && nextStatus === "ACCEPTED" && !options?.verifyPrescription) {
      throw new ConflictError(
        "A pharmacist must explicitly verify the customer\u2019s prescription before accepting this order."
      );
    }
    if (nextStatus === "REJECTED" && (!note || note.trim().length < 3)) {
      throw new ConflictError("Provide a short reason when declining an order.");
    }
    const markPrescriptionVerified = Boolean(options?.verifyPrescription) || toBool(row.prescription_verified);
    await tx.execute("UPDATE orders SET status = $1, prescription_verified = $2, updated_at = $3 WHERE id = $4", [
      nextStatus,
      markPrescriptionVerified,
      nowIso,
      orderId
    ]);
    if (row.order_category === "PHARMACY" && (nextStatus === "REJECTED" || nextStatus === "CANCELLED")) {
      const itemsRes = await tx.query(
        "SELECT pharmacy_product_id, quantity FROM order_items WHERE order_id = $1 AND pharmacy_product_id IS NOT NULL",
        [orderId]
      );
      for (const item of itemsRes.rows) {
        await tx.execute("UPDATE pharmacy_products SET stock_quantity = stock_quantity + $1, updated_at = $2 WHERE id = $3", [
          toInt(item.quantity),
          nowIso,
          item.pharmacy_product_id
        ]);
      }
    }
    await tx.execute(
      "INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
      [
        crypto9.randomUUID(),
        orderId,
        nextStatus,
        note || `Status updated to ${nextStatus.replace(/_/g, " ").toLowerCase()}`,
        merchantUser.fullName,
        nowIso
      ]
    );
    if (nextStatus === "OUT_FOR_DELIVERY") {
      await tx.execute("UPDATE delivery_requests SET status = 'IN_TRANSIT', updated_at = $1 WHERE order_id = $2", [
        nowIso,
        orderId
      ]);
    }
    if (nextStatus === "DELIVERED") {
      await tx.execute(
        "UPDATE delivery_requests SET status = 'DELIVERED', is_approaching_destination = FALSE, proof_note = COALESCE(proof_note, 'Delivered! Handed to recipient.'), updated_at = $1 WHERE order_id = $2",
        [nowIso, orderId]
      );
    }
    const updatedRow = await tx.queryOne(
      `SELECT o.*, u.full_name AS customer_name, u.phone AS customer_phone,
              b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
       FROM orders o
       JOIN users u ON u.id = o.customer_id
       JOIN businesses b ON b.id = o.business_id
       WHERE o.id = $1`,
      [orderId]
    );
    return {
      fullRow: updatedRow,
      prevStatus: row.status,
      customerId: row.customer_id,
      orderNumber: row.order_number,
      businessName: row.business_name,
      shouldDispatchRider: (nextStatus === "READY" || nextStatus === "READY_FOR_DISPATCH") && row.fulfilment_method === "DELIVERY"
    };
  });
  if (fullRow && shouldDispatchRider) {
    emitStructuredLog("info", "order_ready_trigger_dispatch", {
      tag: "[DISPATCH]",
      message: `[DISPATCH] Order transitioned to ${nextStatus} \u2014 starting dispatch`,
      orderId,
      orderNumber,
      nextStatus
    });
    try {
      await dispatchOrderWave(orderId);
    } catch (err) {
      const pg = extractPgErrorDetails(err);
      emitStructuredLog("warn", "order_ready_dispatch_deferred", {
        tag: "[DISPATCH]",
        message: `[DISPATCH] Automatic dispatch deferred or skipped`,
        orderId,
        orderNumber,
        ...pg.code ? { dbCode: pg.code } : {},
        ...pg.constraint ? { constraint: pg.constraint } : {},
        ...pg.table ? { table: pg.table } : {},
        ...pg.column ? { column: pg.column } : {},
        reason: err instanceof Error ? err.message : String(err)
      });
    }
  }
  const friendlyMsg = nextStatus === "ACCEPTED" ? `Good news! ${businessName} accepted your order.` : nextStatus === "READY" || nextStatus === "READY_FOR_COLLECTION" || nextStatus === "READY_FOR_DISPATCH" ? `Almost there. Your order from ${businessName} is ready.` : nextStatus === "OUT_FOR_DELIVERY" ? `Your order from ${businessName} is on its way!` : nextStatus === "DELIVERED" ? `Delivered! Hope everything from ${businessName} helps you well.` : `${businessName} updated your order status to ${nextStatus.replace(/_/g, " ").toLowerCase()}.`;
  await createNotificationSafe({
    userId: customerId,
    title: `Order ${orderNumber} update`,
    message: friendlyMsg,
    category: "ORDER"
  });
  await recordAuditLogSafe({
    actor: merchantUser,
    action: "ORDER_STATUS_CHANGED",
    entityType: "ORDER",
    entityId: orderId,
    requestId: options?.requestId,
    details: `Order ${orderNumber}: ${prevStatus} -> ${nextStatus}`,
    metadata: { prevStatus, nextStatus }
  });
  return (await hydrateOrders([fullRow]))[0];
}
var init_orderService = __esm({
  "src/server/services/orderService.ts"() {
    init_client();
    init_stateMachines();
    init_errorHandler();
    init_jobScheduler();
    init_dispatchService();
    init_analyticsService();
    init_searchService();
    init_env();
    init_paymentService();
    init_adminService();
    init_requestLogger();
  }
});

// src/server/services/verificationService.ts
import crypto10 from "node:crypto";
import path from "node:path";
function sanitizeFilename(raw) {
  const base = path.basename(raw || "premises.jpg").replace(/[^\w.-]+/g, "_");
  return base.slice(0, 120) || "premises.jpg";
}
function mapPhotoRow(r) {
  return {
    id: String(r.id),
    businessId: String(r.business_id),
    verificationId: r.verification_id ? String(r.verification_id) : null,
    originalFilename: String(r.original_filename),
    mimeType: String(r.mime_type),
    sizeBytes: toInt(r.size_bytes),
    createdAt: toIso(r.created_at)
  };
}
async function getLatestVerificationForBusiness(businessId) {
  const db = getDb();
  const row = await db.queryOne(
    `SELECT bv.*, u.email AS reviewer_email
     FROM business_verifications bv
     LEFT JOIN users u ON u.id = bv.reviewer_id
     WHERE bv.business_id = $1
     ORDER BY COALESCE(bv.reviewed_at, bv.submitted_at, bv.created_at) DESC, bv.created_at DESC, bv.id DESC
     LIMIT 1`,
    [businessId]
  );
  if (!row) return null;
  const photoRes = await db.query(
    `SELECT id, business_id, verification_id, original_filename, mime_type, size_bytes, created_at
     FROM business_verification_photos
     WHERE business_id = $1 AND verification_id = $2
     ORDER BY created_at ASC`,
    [businessId, String(row.id)]
  );
  return {
    id: String(row.id),
    businessId: String(row.business_id),
    submittedBusinessName: String(row.submitted_business_name || ""),
    submittedCategory: String(row.submitted_category || ""),
    submittedAddress: String(row.submitted_address || ""),
    submittedArea: String(row.submitted_area || ""),
    submittedPhone: String(row.submitted_phone || ""),
    submittedLicenseRef: String(row.submitted_license_ref || ""),
    submittedPharmacistName: String(row.submitted_pharmacist_name || ""),
    decisionStatus: row.decision_status,
    reviewNote: String(row.review_note || ""),
    reviewerId: row.reviewer_id ? String(row.reviewer_id) : null,
    reviewerEmail: row.reviewer_email ? String(row.reviewer_email) : null,
    submittedAt: toIsoOrNull(row.submitted_at),
    reviewedAt: toIsoOrNull(row.reviewed_at),
    photos: photoRes.rows.map(mapPhotoRow)
  };
}
async function getMerchantVerificationWorkspace(organisationId) {
  const db = getDb();
  const biz = await db.queryOne(
    "SELECT id, verification_status FROM businesses WHERE organisation_id = $1 LIMIT 1",
    [organisationId]
  );
  if (!biz) throw new NotFoundError("Business not found for organisation.");
  const latestVerification = await getLatestVerificationForBusiness(biz.id);
  const draftRes = await db.query(
    `SELECT id, business_id, verification_id, original_filename, mime_type, size_bytes, created_at
     FROM business_verification_photos
     WHERE business_id = $1 AND verification_id IS NULL
     ORDER BY created_at ASC`,
    [biz.id]
  );
  return {
    verificationStatus: biz.verification_status,
    latestVerification,
    draftPhotos: draftRes.rows.map(mapPhotoRow)
  };
}
async function uploadBusinessVerificationPhoto(params) {
  const validated = validateVerificationImageBuffer({
    buffer: params.buffer,
    declaredMimeType: params.declaredMimeType
  });
  const id = crypto10.randomUUID();
  const createdAt = (/* @__PURE__ */ new Date()).toISOString();
  const cleanName = sanitizeFilename(params.originalFilename);
  const businessId = await withTransaction(async (tx) => {
    const biz = await tx.queryOne(
      "SELECT id, verification_status FROM businesses WHERE organisation_id = $1 LIMIT 1",
      [params.organisationId]
    );
    if (!biz) throw new NotFoundError("Business not found.");
    if (biz.verification_status === "PENDING" || biz.verification_status === "PENDING_REVIEW") {
      throw new ConflictError("Verification is currently under review. Modifications are locked until review finishes.");
    }
    const countRow = await tx.queryOne(
      "SELECT COUNT(*)::int AS c FROM business_verification_photos WHERE business_id = $1 AND verification_id IS NULL",
      [biz.id]
    );
    if (Number(countRow?.c ?? 0) >= 8) {
      throw new AppError(400, "TOO_MANY_DRAFT_PHOTOS", "Remove an unused draft photo before uploading another.");
    }
    await tx.execute(
      `INSERT INTO business_verification_photos (
        id, business_id, verification_id, original_filename, mime_type, size_bytes, storage_key, uploaded_by, created_at
      ) VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8)`,
      [id, biz.id, cleanName, validated.mimeType, validated.sizeBytes, validated.storageKey, params.userId, createdAt]
    );
    await saveVerificationImageBlob(
      {
        storageKey: validated.storageKey,
        mimeType: validated.mimeType,
        buffer: params.buffer
      },
      tx
    );
    return biz.id;
  });
  return {
    id,
    businessId,
    verificationId: null,
    originalFilename: cleanName,
    mimeType: validated.mimeType,
    sizeBytes: validated.sizeBytes,
    createdAt
  };
}
async function removeBusinessVerificationPhoto(organisationId, photoId) {
  const row = await withTransaction(async (tx) => {
    const found = await tx.queryOne(
      `SELECT p.id, p.storage_key, p.verification_id, b.organisation_id, b.verification_status
       FROM business_verification_photos p
       JOIN businesses b ON b.id = p.business_id
       WHERE p.id = $1
       LIMIT 1`,
      [photoId]
    );
    if (!found) throw new NotFoundError("Photograph not found.");
    if (found.organisation_id !== organisationId) {
      throw new ForbiddenError("You can only manage photographs for your own business.");
    }
    if (found.verification_status === "PENDING" || found.verification_status === "PENDING_REVIEW") {
      throw new ConflictError("Cannot delete photographs while verification is under administrative review.");
    }
    await tx.execute("DELETE FROM business_verification_photos WHERE id = $1", [photoId]);
    return found;
  });
  if (!row.verification_id) {
    await deleteVerificationImage(row.storage_key);
  }
}
async function submitBusinessVerification(params) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const uniquePhotoIds = Array.from(new Set(params.input.photoIds));
  const categoryInfo = CATEGORY_MAP[params.input.businessCategory];
  const businessId = await withTransaction(async (tx) => {
    const biz = await tx.queryOne(
      "SELECT id, verification_status, pcn_license_ref, superintendent_pharmacist FROM businesses WHERE organisation_id = $1 LIMIT 1",
      [params.organisationId]
    );
    if (!biz) throw new NotFoundError("Business profile not found.");
    if (biz.verification_status === "PENDING" || biz.verification_status === "PENDING_REVIEW") {
      throw new ConflictError("Verification details are already pending administrative review.");
    }
    if (biz.verification_status === "VERIFIED") {
      throw new ConflictError("Your business is already verified.");
    }
    const ownedPhotosRes = await tx.query(
      `SELECT id, business_id, verification_id, original_filename, mime_type, size_bytes, storage_key, created_at
       FROM business_verification_photos
       WHERE id = ANY($1::text[]) AND business_id = $2`,
      [uniquePhotoIds, biz.id]
    );
    if (ownedPhotosRes.rows.length !== uniquePhotoIds.length) {
      throw new AppError(
        400,
        "INVALID_VERIFICATION_PHOTOS",
        "One or more uploaded premises photographs could not be verified for your business."
      );
    }
    const verificationId = crypto10.randomUUID();
    const cleanPcn = params.input.pcnLicenseRef?.trim() || biz.pcn_license_ref || "";
    const cleanPharm = params.input.superintendentPharmacist?.trim() || biz.superintendent_pharmacist || "";
    await tx.execute(
      `INSERT INTO business_verifications (
        id, business_id, submitted_business_name, submitted_category, submitted_address, submitted_area,
        submitted_phone, submitted_license_ref, submitted_pharmacist_name, submitted_by, submitted_at,
        reviewer_id, decision_status, review_note, reviewed_at, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NULL, 'PENDING', '', NULL, $12)`,
      [
        verificationId,
        biz.id,
        params.input.businessName,
        params.input.businessCategory,
        params.input.address,
        params.input.area,
        params.input.phone,
        cleanPcn,
        cleanPharm,
        params.userId,
        nowIso,
        nowIso
      ]
    );
    for (const pRow of ownedPhotosRes.rows) {
      if (pRow.verification_id === null) {
        await tx.execute("UPDATE business_verification_photos SET verification_id = $1 WHERE id = $2", [
          verificationId,
          String(pRow.id)
        ]);
      } else {
        const baseStorageKey = String(pRow.storage_key).includes("-ref-") ? String(pRow.storage_key).slice(String(pRow.storage_key).lastIndexOf("-ref-") + 5) : String(pRow.storage_key);
        await tx.execute(
          `INSERT INTO business_verification_photos (
            id, business_id, verification_id, original_filename, mime_type, size_bytes, storage_key, uploaded_by, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            crypto10.randomUUID(),
            biz.id,
            verificationId,
            String(pRow.original_filename),
            String(pRow.mime_type),
            toInt(pRow.size_bytes),
            `${crypto10.randomUUID()}-ref-${baseStorageKey}`,
            params.userId,
            nowIso
          ]
        );
      }
    }
    await tx.execute(
      `UPDATE businesses
       SET name = $1,
           type = $2,
           category_label = $3,
           address = $4,
           area = $5,
           phone = $6,
           pcn_license_ref = NULLIF($7, ''),
           superintendent_pharmacist = NULLIF($8, ''),
           verification_status = 'PENDING',
           updated_at = $9
       WHERE id = $10`,
      [
        params.input.businessName,
        categoryInfo.businessType,
        categoryInfo.categoryLabel,
        params.input.address,
        params.input.area,
        params.input.phone,
        cleanPcn,
        cleanPharm,
        nowIso,
        biz.id
      ]
    );
    return biz.id;
  });
  await createNotificationSafe({
    userId: params.userId,
    title: "Verification submitted",
    message: `${params.input.businessName} is now pending review by N\xEDt\xF2s\xED Operations.`,
    category: "SYSTEM"
  });
  await recordAuditLogSafe({
    actorId: params.userId,
    actorEmail: params.userEmail || "",
    actorRole: params.userRole || "MERCHANT_OWNER",
    action: "BUSINESS_VERIFICATION_SUBMITTED",
    entityType: "BUSINESS",
    entityId: businessId,
    requestId: params.requestId,
    details: `${params.input.businessName} (${params.input.businessCategory}) submitted with ${uniquePhotoIds.length} premises photo(s).`
  });
  return await getLatestVerificationForBusiness(businessId);
}
async function getAuthorizedVerificationPhoto(actor, photoId) {
  const db = getDb();
  const row = await db.queryOne(
    `SELECT p.id, p.original_filename, p.mime_type, p.storage_key, b.organisation_id
     FROM business_verification_photos p
     JOIN businesses b ON b.id = p.business_id
     WHERE p.id = $1
     LIMIT 1`,
    [photoId]
  );
  if (!row) {
    throw new NotFoundError("Verification photograph not found.");
  }
  const isAdmin = actor.role === "ADMIN";
  const isOwner = Boolean(actor.organisationId && actor.organisationId === row.organisation_id);
  if (!isAdmin && !isOwner) {
    throw new ForbiddenError("Access to private verification photographs is restricted.");
  }
  const actualKey = row.storage_key.includes("-ref-") ? row.storage_key.slice(row.storage_key.lastIndexOf("-ref-") + 5) : row.storage_key;
  const buffer = await readVerificationImage(actualKey);
  if (!buffer) {
    throw new NotFoundError("Photograph file is no longer present in storage.");
  }
  return {
    buffer,
    mimeType: row.mime_type,
    filename: row.original_filename
  };
}
var CATEGORY_MAP;
var init_verificationService = __esm({
  "src/server/services/verificationService.ts"() {
    init_client();
    init_errorHandler();
    init_storageService();
    init_jobScheduler();
    init_adminService();
    CATEGORY_MAP = {
      PHARMACY: { businessType: "PHARMACY", categoryLabel: "Community Pharmacy" },
      RESTAURANT: { businessType: "RESTAURANT", categoryLabel: "Independent Kitchen" },
      RETAIL: { businessType: "LOCAL_BUSINESS", categoryLabel: "Retail Store" },
      OTHER_LOCAL_BUSINESS: { businessType: "LOCAL_BUSINESS", categoryLabel: "Other Local Business" }
    };
  }
});

// src/server/services/adminService.ts
import crypto11 from "node:crypto";
async function recordAuditLog(params, executor) {
  const db = executor ?? getDb();
  const id = crypto11.randomUUID();
  const eventId = crypto11.randomUUID();
  const actorId = params.actor?.id ?? params.actorId ?? "anonymous";
  const actorEmail = params.actor?.email ?? params.actorEmail ?? "";
  const actorRole = params.actor?.role ?? params.actorRole ?? "SYSTEM";
  const outcome = params.outcome ?? "SUCCESS";
  const safeMeta = params.metadata ? sanitizeLogValue(params.metadata) : {};
  await db.execute(
    `INSERT INTO audit_logs (
      id, event_id, actor_id, actor_email, actor_role, action,
      entity_type, entity_id, outcome, request_id, details, metadata_json, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, NOW())`,
    [
      id,
      eventId,
      actorId,
      actorEmail,
      actorRole,
      params.action,
      params.entityType,
      params.entityId,
      outcome,
      params.requestId ?? null,
      params.details,
      JSON.stringify(safeMeta)
    ]
  );
}
async function recordAuditLogSafe(params, executor) {
  try {
    await recordAuditLog(params, executor);
  } catch {
  }
}
async function getAdminDashboardOverview() {
  await expireOverdueEnquiries();
  const db = getDb();
  const demoEnabled = isDemoDataEnabled();
  const usersRes = await db.query(
    `SELECT id, email, full_name, phone, role, default_area, is_suspended, is_demo, created_at
     FROM users
     ${demoEnabled ? "" : "WHERE is_demo = FALSE"}
     ORDER BY created_at DESC LIMIT 100`
  );
  const businesses = await listBusinesses({
    includeSuspended: true,
    includeUnverified: true,
    includeDemo: demoEnabled
  });
  const bizMap = new Map(businesses.map((b) => [b.id, b]));
  const productRes = await db.query(
    `SELECT * FROM pharmacy_products
     ORDER BY CASE WHEN listing_status = 'PENDING_ADMIN_APPROVAL' THEN 0 ELSE 1 END, created_at DESC`
  );
  const pharmacyProducts = productRes.rows.filter((p) => bizMap.has(String(p.business_id))).map((p) => {
    const b = bizMap.get(String(p.business_id));
    return mapPharmacyProductRow(p, b);
  });
  const enquiriesRes = await db.query(
    `SELECT e.id, e.reference_code, e.requested_query, e.status, e.fulfilment_preference,
            e.created_at, e.expires_at, b.name AS business_name, b.is_demo AS business_is_demo,
            u.full_name AS customer_name, u.is_demo AS customer_is_demo
     FROM availability_enquiries e
     JOIN businesses b ON b.id = e.business_id
     JOIN users u ON u.id = e.customer_id
     ${demoEnabled ? "" : "WHERE b.is_demo = FALSE AND u.is_demo = FALSE"}
     ORDER BY e.created_at DESC LIMIT 60`
  );
  const orderRes = await db.query(
    `SELECT o.*, u.full_name AS customer_name, u.phone AS customer_phone,
            b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
     FROM orders o
     JOIN users u ON u.id = o.customer_id
     JOIN businesses b ON b.id = o.business_id
     ${demoEnabled ? "" : "WHERE o.is_demo = FALSE"}
     ORDER BY o.created_at DESC LIMIT 60`
  );
  const orders = await hydrateOrders(orderRes.rows);
  const ticketsRes = await db.query(
    `SELECT t.*, u.full_name AS user_name
     FROM support_tickets t
     JOIN users u ON u.id = t.user_id
     ${demoEnabled ? "" : "WHERE u.is_demo = FALSE"}
     ORDER BY CASE WHEN t.status = 'OPEN' THEN 0 ELSE 1 END, t.created_at DESC`
  );
  const mappedTickets = ticketsRes.rows.map((t) => ({
    id: String(t.id),
    referenceCode: String(t.reference_code),
    userId: String(t.user_id),
    userName: String(t.user_name),
    subject: String(t.subject),
    category: t.category,
    description: String(t.description),
    status: t.status,
    resolutionNote: t.resolution_note ? String(t.resolution_note) : null,
    createdAt: toIso(t.created_at),
    updatedAt: toIso(t.updated_at)
  }));
  const auditRes = await db.query("SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 100");
  const auditLogs = auditRes.rows.map((a) => ({
    id: String(a.id),
    actorId: String(a.actor_id),
    actorEmail: String(a.actor_email),
    actorRole: String(a.actor_role),
    action: String(a.action),
    entityType: String(a.entity_type),
    entityId: String(a.entity_id),
    details: String(a.details),
    createdAt: toIso(a.created_at)
  }));
  const configRes = await db.query("SELECT * FROM system_configurations ORDER BY key ASC");
  const verificationsByBusinessId = {};
  for (const b of businesses) {
    verificationsByBusinessId[b.id] = await getLatestVerificationForBusiness(b.id);
  }
  return {
    demoDataEnabled: demoEnabled,
    users: usersRes.rows.map((u) => ({
      ...u,
      is_demo: toBool(u.is_demo),
      is_suspended: toBool(u.is_suspended) ? 1 : 0,
      created_at: toIso(u.created_at)
    })),
    businesses,
    verificationsByBusinessId,
    pharmacyProducts,
    enquiries: enquiriesRes.rows.map((e) => ({
      ...e,
      is_demo: toBool(e.business_is_demo) || toBool(e.customer_is_demo),
      created_at: toIso(e.created_at),
      expires_at: toIso(e.expires_at)
    })),
    orders,
    tickets: mappedTickets,
    auditLogs,
    configurations: configRes.rows.map((c) => ({ ...c, updated_at: toIso(c.updated_at) })),
    analytics: await getAnalyticsSummary()
  };
}
async function classifyPharmacyProduct(admin, productId, input, requestId) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  await withTransaction(async (tx) => {
    const existing = await tx.queryOne(
      "SELECT id, name FROM pharmacy_products WHERE id = $1 LIMIT 1",
      [productId]
    );
    if (!existing) throw new NotFoundError("Pharmacy product not found.");
    const requiresRx = input.regulatoryClassification === "REQUIRES_PRESCRIPTION";
    const requiresReview = input.regulatoryClassification === "REQUIRES_PHARMACIST_REVIEW" || input.regulatoryClassification === "REQUIRES_PRESCRIPTION";
    const effectiveListingStatus = input.regulatoryClassification === "PROHIBITED_CONTROLLED" ? "PAUSED" : input.listingStatus;
    await tx.execute(
      `UPDATE pharmacy_products
       SET regulatory_classification = $1, listing_status = $2, requires_prescription = $3, requires_pharmacist_review = $4, updated_at = $5
       WHERE id = $6`,
      [input.regulatoryClassification, effectiveListingStatus, requiresRx, requiresReview, nowIso, productId]
    );
  });
  await recordAuditLog({
    actor: admin,
    action: `PHARMACY_PRODUCT_${input.regulatoryClassification}`,
    entityType: "PHARMACY_PRODUCT",
    entityId: productId,
    requestId,
    details: `${input.listingStatus} \xB7 ${input.reason}`
  });
}
async function verifyOrSuspendBusiness(admin, businessId, input, requestId) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const outcome = await withTransaction(async (tx) => {
    const biz = await tx.queryOne(
      `SELECT id, organisation_id, name, type, area, address, phone, verification_status, pcn_license_ref, superintendent_pharmacist
       FROM businesses WHERE id = $1 LIMIT 1`,
      [businessId]
    );
    if (!biz) throw new NotFoundError("Business not found.");
    if (biz.verification_status === input.verificationStatus && (input.verificationStatus === "VERIFIED" || input.verificationStatus === "REJECTED" || input.verificationStatus === "RESUBMISSION_REQUIRED" || input.verificationStatus === "SUSPENDED")) {
      throw new ConflictError(
        `Business is already marked ${input.verificationStatus.toLowerCase().replace(/_/g, " ")}.`
      );
    }
    await tx.execute(
      "UPDATE businesses SET verification_status = $1, hours_verified = $2, updated_at = $3 WHERE id = $4",
      [input.verificationStatus, Boolean(input.hoursVerified), nowIso, businessId]
    );
    const pendingRow = await tx.queryOne(
      `SELECT id FROM business_verifications
       WHERE business_id = $1 AND decision_status IN ('PENDING', 'PENDING_REVIEW')
       ORDER BY COALESCE(submitted_at, created_at) DESC, created_at DESC, id DESC
       LIMIT 1`,
      [businessId]
    );
    if (pendingRow) {
      await tx.execute(
        `UPDATE business_verifications
         SET reviewer_id = $1, decision_status = $2, review_note = $3, reviewed_at = $4
         WHERE id = $5`,
        [admin.id, input.verificationStatus, input.reviewNote, nowIso, pendingRow.id]
      );
    } else {
      await tx.execute(
        `INSERT INTO business_verifications (
          id, business_id, submitted_business_name, submitted_category, submitted_address, submitted_area, submitted_phone,
          submitted_license_ref, submitted_pharmacist_name, submitted_by, submitted_at,
          reviewer_id, decision_status, review_note, reviewed_at, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, NULL, $10, $11, $12, $13, $14)`,
        [
          crypto11.randomUUID(),
          businessId,
          biz.name,
          biz.type,
          biz.address,
          biz.area,
          biz.phone,
          biz.pcn_license_ref || "",
          biz.superintendent_pharmacist || "",
          admin.id,
          input.verificationStatus,
          input.reviewNote,
          nowIso,
          nowIso
        ]
      );
    }
    return biz;
  });
  const db = getDb();
  const membersRes = await db.query(
    "SELECT user_id FROM organisation_memberships WHERE organisation_id = $1",
    [outcome.organisation_id]
  );
  const statusHeadline = input.verificationStatus === "VERIFIED" ? "Business verified & live in discovery" : input.verificationStatus === "RESUBMISSION_REQUIRED" ? "Additional information requested" : input.verificationStatus === "REJECTED" ? "Verification declined" : input.verificationStatus === "SUSPENDED" ? "Business listing suspended" : "Verification status updated";
  for (const m of membersRes.rows) {
    await createNotificationSafe({
      userId: m.user_id,
      title: statusHeadline,
      message: `${outcome.name}: ${input.reviewNote}`,
      category: "SYSTEM"
    });
  }
  await recordAuditLog({
    actor: admin,
    action: `BUSINESS_${input.verificationStatus}`,
    entityType: "BUSINESS",
    entityId: businessId,
    requestId,
    details: input.reviewNote,
    metadata: { verificationStatus: input.verificationStatus, hoursVerified: input.hoursVerified }
  });
}
async function toggleUserSuspension(admin, userId, suspended, requestId) {
  const db = getDb();
  const res = await db.execute("UPDATE users SET is_suspended = $1, updated_at = $2 WHERE id = $3", [
    Boolean(suspended),
    (/* @__PURE__ */ new Date()).toISOString(),
    userId
  ]);
  if (res.rowCount === 0) throw new NotFoundError("User not found.");
  if (suspended) {
    await revokeAllUserSessions(userId);
  }
  await recordAuditLog({
    actor: admin,
    action: suspended ? "USER_SUSPENDED" : "USER_RESTORED",
    entityType: "USER",
    entityId: userId,
    requestId,
    details: suspended ? "Account suspended by N\xEDt\xF2s\xED operations administrator" : "Account restored"
  });
}
async function resolveSupportTicket(admin, ticketId, status, resolutionNote, requestId) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const db = getDb();
  const res = await db.execute(
    "UPDATE support_tickets SET status = $1, resolution_note = $2, updated_at = $3 WHERE id = $4",
    [status, resolutionNote, nowIso, ticketId]
  );
  if (res.rowCount === 0) throw new NotFoundError("Support ticket not found.");
  await recordAuditLog({
    actor: admin,
    action: `TICKET_${status}`,
    entityType: "SUPPORT_TICKET",
    entityId: ticketId,
    requestId,
    details: resolutionNote
  });
}
async function updateSystemConfiguration(admin, key, value, requestId) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const db = getDb();
  const res = await db.execute("UPDATE system_configurations SET value = $1, updated_at = $2 WHERE key = $3", [
    value,
    nowIso,
    key
  ]);
  if (res.rowCount === 0) throw new NotFoundError("Configuration key not found.");
  await recordAuditLog({
    actor: admin,
    action: "SYSTEM_CONFIG_UPDATED",
    entityType: "CONFIG",
    entityId: key,
    requestId,
    details: `Updated ${key} = ${value}`
  });
}
var init_adminService = __esm({
  "src/server/services/adminService.ts"() {
    init_client();
    init_errorHandler();
    init_requestLogger();
    init_searchService();
    init_orderService();
    init_analyticsService();
    init_jobScheduler();
    init_demoConfig();
    init_auth();
    init_verificationService();
  }
});

// src/server/services/betterAuthBridge.ts
import { betterAuth } from "better-auth";
import { toNodeHandler } from "better-auth/node";
import crypto12 from "node:crypto";
import { Pool as Pool2 } from "pg";
function getBetterAuthPool(databaseUrl) {
  if (!betterAuthPool) {
    const dbConfig = getDatabaseConnectionConfig(databaseUrl);
    betterAuthPool = new Pool2({
      connectionString: dbConfig.connectionString,
      ssl: dbConfig.ssl,
      max: isServerlessRuntime() ? 3 : 6,
      idleTimeoutMillis: isServerlessRuntime() ? 1e4 : 3e4,
      connectionTimeoutMillis: dbConfig.connectionTimeoutMillis,
      allowExitOnIdle: true
    });
  }
  return betterAuthPool;
}
function getBetterAuthConfigSummary() {
  const baseURL = resolveBetterAuthBaseUrl();
  const trustedOrigins = Array.from(/* @__PURE__ */ new Set(["nitosi-rider://", baseURL, ...getAllowedCorsOrigins()]));
  return {
    baseURL,
    basePath: "/api/better-auth",
    trustedOrigins
  };
}
async function invalidateBetterAuthSessionsForUser(userId) {
  try {
    const db = getDb();
    await db.execute("UPDATE user_sessions SET revoked_at = COALESCE(revoked_at, NOW()) WHERE user_id = $1", [userId]);
    const baSessionExists = await db.queryOne(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = current_schema() AND table_name = 'session'
       ) AS exists`
    );
    if (baSessionExists?.exists) {
      await db.execute('DELETE FROM "session" WHERE "userId" = $1', [userId]);
    }
  } catch (err) {
    emitStructuredLog("warn", "better_auth_session_invalidation_warning", {
      userId,
      message: err instanceof Error ? err.message : String(err)
    });
  }
}
function mountBetterAuthBridge(app) {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const secret = getRequiredSessionSecret();
  const { baseURL, basePath, trustedOrigins } = getBetterAuthConfigSummary();
  if (databaseUrl) {
    try {
      const pool = getBetterAuthPool(databaseUrl);
      const auth = betterAuth({
        database: pool,
        secret,
        baseURL,
        basePath,
        emailAndPassword: {
          enabled: true,
          autoSignIn: true
        },
        socialProviders: process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim() ? {
          google: {
            clientId: process.env.GOOGLE_CLIENT_ID.trim(),
            clientSecret: process.env.GOOGLE_CLIENT_SECRET.trim()
          }
        } : void 0,
        trustedOrigins
      });
      const nodeHandler = toNodeHandler(auth);
      app.all("/api/better-auth/*", (req, res, next) => {
        Promise.resolve(nodeHandler(req, res)).catch(next);
      });
      emitStructuredLog("info", "better_auth_mounted", {
        mode: "postgres",
        basePath: "/api/better-auth",
        environment: getAppEnvironment()
      });
    } catch (err) {
      emitStructuredLog("warn", "better_auth_mount_warning", {
        message: err instanceof Error ? err.message : String(err)
      });
    }
  }
  app.get(
    "/api/better-auth/session-bridge",
    asyncHandler(async (req, res) => {
      if (!req.authUser) {
        res.status(401).json({ session: null, user: null });
        return;
      }
      const db = getDb();
      const rider = await db.queryOne(
        "SELECT id, verification_status, availability_status FROM rider_profiles WHERE user_id = $1 LIMIT 1",
        [req.authUser.id]
      );
      res.json({
        session: {
          id: req.authSessionId,
          userId: req.authUser.id
        },
        user: req.authUser,
        riderProfile: rider ? {
          id: rider.id,
          verificationStatus: rider.verification_status,
          availabilityStatus: rider.availability_status
        } : null
      });
    })
  );
}
async function resolveOrLinkUserForRiderRegistration(params) {
  const normalizedEmail = params.email.trim().toLowerCase();
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const requireVerification = params.requireEmailVerification ?? false;
  const runWithTx = async (tx) => {
    const existing = await tx.queryOne(
      "SELECT id, role, email_verified, is_suspended, password_hash FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1",
      [normalizedEmail]
    );
    if (existing) {
      if (existing.role === "MERCHANT_OWNER" || existing.role === "MERCHANT_STAFF" || existing.role === "ADMIN") {
        throw new Error(
          `CONFLICT:Email ${normalizedEmail} is already registered as a ${existing.role} account. Use a dedicated rider email.`
        );
      }
      if (existing.role === "CUSTOMER") {
        throw new Error(
          "CONFLICT:This email belongs to an existing customer account. Customer accounts cannot automatically become rider accounts; register with a dedicated rider account or request operations identity linking."
        );
      }
      if (toBool(existing.is_suspended)) {
        throw new Error("FORBIDDEN:This account has been suspended by N\xEDt\xF2s\xED Operations.");
      }
      const existingRider = await tx.queryOne(
        "SELECT id FROM rider_profiles WHERE user_id = $1 LIMIT 1",
        [existing.id]
      );
      if (existingRider) {
        if (!toBool(existing.email_verified)) {
          throw new Error(
            "CONFLICT:This email is already registered and awaiting email verification. Sign in to request a new verification code."
          );
        }
        throw new Error("CONFLICT:A rider profile already exists for this email address.");
      }
      if (params.rawPassword && existing.password_hash && verifyPassword(params.rawPassword, existing.password_hash)) {
        await tx.execute(
          `UPDATE users
             SET full_name = $2,
                 phone = $3,
                 default_area = $4,
                 saved_address = $5,
                 updated_at = $6
           WHERE id = $1`,
          [existing.id, params.fullName, params.phone, params.defaultArea, params.residentialAddress, nowIso]
        );
        const allowUnverified = requireVerification || !toBool(existing.email_verified);
        const user2 = await loadAuthUserById(existing.id, tx, { allowUnverified });
        const token2 = user2.emailVerified && !requireVerification ? await signAuthToken(user2.id, user2.role, tx) : null;
        return { user: user2, token: token2, linkedExisting: true };
      }
      throw new Error(
        "CONFLICT:An account with this email address already exists. Sign in with your existing password or Google account."
      );
    }
    const newId = crypto12.randomUUID();
    await tx.execute(
      `INSERT INTO users (
         id, email, password_hash, full_name, phone, role, default_area, saved_address,
         email_verified, email_verified_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'RIDER', $6, $7, $8, $9, $10, $11)`,
      [
        newId,
        normalizedEmail,
        params.passwordHash,
        params.fullName,
        params.phone,
        params.defaultArea,
        params.residentialAddress,
        !requireVerification,
        requireVerification ? null : nowIso,
        nowIso,
        nowIso
      ]
    );
    const user = await loadAuthUserById(newId, tx, { allowUnverified: requireVerification });
    const token = requireVerification ? null : await signAuthToken(user.id, user.role, tx);
    return { user, token, linkedExisting: false };
  };
  if (params.txExecutor) {
    return runWithTx(params.txExecutor);
  }
  return withTransaction(runWithTx);
}
var betterAuthPool;
var init_betterAuthBridge = __esm({
  "src/server/services/betterAuthBridge.ts"() {
    init_env();
    init_client();
    init_errorHandler();
    init_requestLogger();
    init_auth();
    betterAuthPool = null;
  }
});

// src/server/services/emailService.ts
import { Resend } from "resend";
function escapeHtml(raw) {
  return raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function renderBrandedOtpEmailHtml(params) {
  const safeName = escapeHtml(params.recipientName || "there");
  const safeHeading = escapeHtml(params.heading);
  const safeIntro = escapeHtml(params.intro);
  const safeSecurity = escapeHtml(params.securityNote);
  const safeFooter = escapeHtml(params.footerNote);
  const spacedCode = params.code.split("").join(" ");
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${safeHeading}</title>
  </head>
  <body style="margin:0;padding:0;background-color:#EDE9DF;color:#22221F;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#EDE9DF;padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;background-color:#F5F2EA;border:1px solid rgba(34,34,31,0.16);">
            <tr>
              <td style="background-color:#22221F;padding:20px 28px;color:#EDE9DF;">
                <span style="font-size:18px;font-weight:700;letter-spacing:0.06em;">N\xCDT\xD2S\xCD</span>
                <span style="display:block;font-size:11px;letter-spacing:0.14em;text-transform:uppercase;color:#B86B49;margin-top:4px;">Osogbo Local Commerce &amp; Delivery</span>
              </td>
            </tr>
            <tr>
              <td style="padding:28px;">
                <h1 style="margin:0 0 12px 0;font-size:22px;line-height:1.25;font-weight:600;color:#22221F;">${safeHeading}</h1>
                <p style="margin:0 0 16px 0;font-size:15px;line-height:1.55;color:#45443F;">Hello ${safeName},</p>
                <p style="margin:0 0 22px 0;font-size:15px;line-height:1.55;color:#45443F;">${safeIntro}</p>
                <div style="background-color:#EDE9DF;border:1px solid #22221F;padding:18px 20px;text-align:center;margin:0 0 22px 0;">
                  <span style="display:block;font-size:11px;text-transform:uppercase;letter-spacing:0.12em;color:#45443F;margin-bottom:6px;">One-Time Security Code</span>
                  <span style="font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:30px;font-weight:700;letter-spacing:0.18em;color:#22221F;">${spacedCode}</span>
                </div>
                <p style="margin:0 0 12px 0;font-size:13px;line-height:1.5;color:#22221F;"><strong>Valid for ${params.expiresMinutes} minutes.</strong> ${safeSecurity}</p>
                <p style="margin:0;font-size:13px;line-height:1.5;color:#6E6D66;">${safeFooter}</p>
              </td>
            </tr>
            <tr>
              <td style="padding:16px 28px;border-top:1px solid rgba(34,34,31,0.12);font-size:11px;color:#6E6D66;">
                N\xEDt\xF2s\xED Osogbo \xB7 Verified local pharmacies, kitchens &amp; riders \xB7 <a href="https://nitosi.ng" style="color:#B86B49;text-decoration:none;">nitosi.ng</a>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}
async function dispatchOutboundEmail(msg, requestId) {
  if ((process.env.VITEST || process.env.NODE_ENV === "test") && testEmailTransportOverride) {
    try {
      const res = await testEmailTransportOverride(msg);
      emitStructuredLog("info", "email_otp_dispatched", {
        requestId,
        purpose: msg.purpose,
        provider: "test_transport",
        messageId: res?.id || null
      });
      return;
    } catch (err) {
      emitStructuredLog("error", "email_provider_error", {
        requestId,
        purpose: msg.purpose,
        provider: "test_transport",
        message: err instanceof Error ? err.message : "Test email transport error"
      });
      throw new ServiceUnavailableError(
        "EMAIL_DELIVERY_FAILED",
        "We could not deliver your verification email right now. Please try again shortly."
      );
    }
  }
  const cfg = getResendConfig();
  if (!cfg.configured || !cfg.apiKey) {
    emitStructuredLog("error", "email_service_not_configured", {
      requestId,
      purpose: msg.purpose
    });
    throw new ServiceUnavailableError(
      "EMAIL_SERVICE_NOT_CONFIGURED",
      "Email delivery service is not configured on the server (RESEND_API_KEY missing). Please contact support."
    );
  }
  try {
    const resend = new Resend(cfg.apiKey);
    const { data, error } = await resend.emails.send({
      from: cfg.fromEmail,
      to: [msg.to],
      subject: msg.subject,
      html: msg.html,
      text: msg.text
    });
    if (error) {
      emitStructuredLog("error", "resend_api_error", {
        requestId,
        purpose: msg.purpose,
        errorName: error.name,
        message: error.message
      });
      throw new ServiceUnavailableError(
        "EMAIL_DELIVERY_FAILED",
        "We could not send your verification email right now. Please try again in a moment."
      );
    }
    emitStructuredLog("info", "email_otp_dispatched", {
      requestId,
      purpose: msg.purpose,
      provider: "resend",
      messageId: data?.id || null
    });
  } catch (err) {
    if (err instanceof ServiceUnavailableError) throw err;
    emitStructuredLog("error", "resend_network_exception", {
      requestId,
      purpose: msg.purpose,
      message: err instanceof Error ? err.message : String(err)
    });
    throw new ServiceUnavailableError(
      "EMAIL_DELIVERY_FAILED",
      "Unable to reach the email delivery service right now. Please try again shortly."
    );
  }
}
async function sendEmailVerificationOtp(params) {
  const html = renderBrandedOtpEmailHtml({
    heading: "Verify your N\xEDt\xF2s\xED email address",
    recipientName: params.fullName,
    intro: `Enter the 6-digit code below to finish setting up your ${params.accountTypeLabel} on N\xEDt\xF2s\xED Osogbo.`,
    code: params.code,
    expiresMinutes: params.expiresMinutes,
    securityNote: "Never share this code with anyone - N\xEDt\xF2s\xED staff or riders will never ask for it.",
    footerNote: "If you did not create a N\xEDt\xF2s\xED account, you can safely ignore this message."
  });
  const text = `Hello ${params.fullName},

Your N\xEDt\xF2s\xED email verification code is: ${params.code}
Valid for ${params.expiresMinutes} minutes. Never share this code with anyone.
If you did not sign up for N\xEDt\xF2s\xED, you can ignore this message.`;
  await dispatchOutboundEmail(
    {
      to: params.to,
      subject: `${params.code} is your N\xEDt\xF2s\xED verification code`,
      html,
      text,
      purpose: "EMAIL_VERIFY",
      otpCodeForTestOnly: process.env.VITEST ? params.code : void 0
    },
    params.requestId
  );
}
async function sendPasswordResetOtp(params) {
  const html = renderBrandedOtpEmailHtml({
    heading: "Reset your N\xEDt\xF2s\xED password",
    recipientName: params.fullName,
    intro: `We received a request to reset the password for your ${params.accountTypeLabel}. Use the 6-digit code below to verify your identity.`,
    code: params.code,
    expiresMinutes: params.expiresMinutes,
    securityNote: "Completing this reset will sign out all previously active sessions for this account.",
    footerNote: "If you did not request a password reset, no changes have been made and you can safely ignore this email."
  });
  const text = `Hello ${params.fullName},

Your N\xEDt\xF2s\xED password reset code is: ${params.code}
Valid for ${params.expiresMinutes} minutes.
If you did not request a password reset, ignore this email.`;
  await dispatchOutboundEmail(
    {
      to: params.to,
      subject: `Reset your N\xEDt\xF2s\xED password - ${params.code}`,
      html,
      text,
      purpose: "PASSWORD_RESET",
      otpCodeForTestOnly: process.env.VITEST ? params.code : void 0
    },
    params.requestId
  );
}
async function sendGoogleOAuthResetNotice(params) {
  const safeName = escapeHtml(params.fullName || "there");
  const html = `<!doctype html><html lang="en"><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#EDE9DF;color:#22221F;padding:24px;"><div style="max-width:520px;margin:0 auto;background:#F5F2EA;border:1px solid rgba(34,34,31,0.16);padding:24px;"><h2 style="margin:0 0 12px 0;">Sign in to N\xEDt\xF2s\xED with Google</h2><p style="color:#45443F;font-size:15px;line-height:1.55;">Hello ${safeName},</p><p style="color:#45443F;font-size:15px;line-height:1.55;">A password reset was requested for this email address, but your N\xEDt\xF2s\xED account signs in using Google OAuth without a separate password.</p><p style="color:#6E6D66;font-size:13px;">Return to N\xEDt\xF2s\xED and choose <strong>Continue with Google</strong> to access your account.</p></div></body></html>`;
  const text = `Hello ${params.fullName},

Your N\xEDt\xF2s\xED account uses Google Sign-In and does not have a password configured. Return to N\xEDt\xF2s\xED and choose "Continue with Google".`;
  await dispatchOutboundEmail(
    {
      to: params.to,
      subject: "Your N\xEDt\xF2s\xED account uses Google Sign-In",
      html,
      text,
      purpose: "OAUTH_NOTICE"
    },
    params.requestId
  );
}
var testEmailTransportOverride;
var init_emailService = __esm({
  "src/server/services/emailService.ts"() {
    init_env();
    init_errorHandler();
    init_requestLogger();
    testEmailTransportOverride = null;
  }
});

// src/server/services/otpAuthService.ts
import crypto13 from "node:crypto";
function formatRoleAccountLabel(role) {
  switch (role) {
    case "RIDER":
      return "N\xEDt\xF2s\xED Rider account";
    case "MERCHANT_OWNER":
    case "MERCHANT_STAFF":
      return "N\xEDt\xF2s\xED Business account";
    case "ADMIN":
      return "N\xEDt\xF2s\xED Operations Admin account";
    default:
      return "N\xEDt\xF2s\xED Customer account";
  }
}
function generateSixDigitOtp() {
  return crypto13.randomInt(1e5, 1e6).toString();
}
function computeOtpHmac(params) {
  return crypto13.createHmac("sha256", getOtpPepper()).update(`${params.purpose}:${params.email.trim().toLowerCase()}:${params.userId}:${params.otpId}:${params.code.trim()}`).digest("hex");
}
function timingSafeHexMatch(hexA, hexB) {
  try {
    const bufA = Buffer.from(hexA, "hex");
    const bufB = Buffer.from(hexB, "hex");
    if (bufA.length === 0 || bufA.length !== bufB.length) return false;
    return crypto13.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}
async function assertOtpRequestAllowed(db, params) {
  if (params.ip) {
    const windowStartIso = new Date(Date.now() - IP_WINDOW_MINUTES * 60 * 1e3).toISOString();
    const ipRow = await db.queryOne(
      `SELECT COUNT(*)::int AS c FROM auth_otp_codes WHERE requested_ip = $1 AND created_at > $2`,
      [params.ip, windowStartIso]
    );
    if (toInt(ipRow?.c ?? 0) >= IP_MAX_REQUESTS) {
      throw new AppError(
        429,
        "OTP_RATE_LIMITED",
        "Too many verification code requests from this connection. Please wait a few minutes."
      );
    }
  }
  if (!params.skipCooldown && params.userId) {
    const latest = await db.queryOne(
      `SELECT created_at FROM auth_otp_codes
       WHERE user_id = $1 AND purpose = $2
       ORDER BY created_at DESC LIMIT 1`,
      [params.userId, params.purpose]
    );
    if (latest) {
      const elapsedSec = Math.floor((Date.now() - new Date(latest.created_at).getTime()) / 1e3);
      if (elapsedSec < OTP_RESEND_COOLDOWN_SECONDS) {
        const retryAfterSeconds = Math.max(1, OTP_RESEND_COOLDOWN_SECONDS - elapsedSec);
        throw new AppError(
          429,
          "OTP_RESEND_COOLDOWN",
          `Please wait ${retryAfterSeconds}s before requesting another code.`,
          { retryAfterSeconds }
        );
      }
    }
  }
}
async function issueOtpCodeRecord(tx, params) {
  const normalizedEmail = params.email.trim().toLowerCase();
  await assertOtpRequestAllowed(tx, {
    userId: params.userId,
    email: normalizedEmail,
    purpose: params.purpose,
    ip: params.ip,
    skipCooldown: params.skipCooldown
  });
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const expiresAt = new Date(Date.now() + OTP_TTL_SECONDS * 1e3).toISOString();
  await tx.execute(
    `UPDATE auth_otp_codes
     SET consumed_at = COALESCE(consumed_at, $1)
     WHERE user_id = $2 AND purpose = $3 AND consumed_at IS NULL`,
    [nowIso, params.userId, params.purpose]
  );
  const otpId = crypto13.randomUUID();
  const code = generateSixDigitOtp();
  const codeHash = computeOtpHmac({
    purpose: params.purpose,
    email: normalizedEmail,
    userId: params.userId,
    otpId,
    code
  });
  await tx.execute(
    `INSERT INTO auth_otp_codes (
      id, user_id, email, purpose, code_hash, expires_at, consumed_at,
      attempts, max_attempts, requested_ip, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, NULL, 0, $7, $8, $9)`,
    [otpId, params.userId, normalizedEmail, params.purpose, codeHash, expiresAt, OTP_MAX_ATTEMPTS, params.ip || null, nowIso]
  );
  emitStructuredLog("info", "otp_code_issued", {
    requestId: params.requestId,
    userId: params.userId,
    purpose: params.purpose,
    otpId
  });
  return { otpId, code, expiresAt };
}
async function verifyOtpCode(params) {
  const normalizedEmail = params.email.trim().toLowerCase();
  const trimmedCode = params.code.trim();
  const outcome = await withTransaction(async (tx) => {
    const record = await tx.queryOne(
      `SELECT id, user_id, email, purpose, code_hash, expires_at, consumed_at, attempts, max_attempts
       FROM auth_otp_codes
       WHERE LOWER(email) = LOWER($1) AND purpose = $2 AND consumed_at IS NULL
       ORDER BY created_at DESC
       LIMIT 1
       FOR UPDATE`,
      [normalizedEmail, params.purpose]
    );
    if (!record) {
      return {
        ok: false,
        statusCode: 400,
        code: "OTP_INVALID_OR_EXPIRED",
        message: "This verification code is invalid, already used, or has expired. Request a new code."
      };
    }
    const expiresMs = new Date(record.expires_at).getTime();
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      await tx.execute("UPDATE auth_otp_codes SET consumed_at = COALESCE(consumed_at, NOW()) WHERE id = $1", [
        record.id
      ]);
      return {
        ok: false,
        statusCode: 400,
        code: "OTP_EXPIRED",
        message: "This verification code has expired. Please request a fresh 6-digit code."
      };
    }
    const attempts = toInt(record.attempts);
    const maxAttempts = toInt(record.max_attempts, OTP_MAX_ATTEMPTS);
    if (attempts >= maxAttempts) {
      return {
        ok: false,
        statusCode: 429,
        code: "OTP_ATTEMPTS_EXCEEDED",
        message: "Too many incorrect attempts for this code. Please request a new verification code."
      };
    }
    const expectedHex = computeOtpHmac({
      purpose: params.purpose,
      email: normalizedEmail,
      userId: record.user_id,
      otpId: record.id,
      code: trimmedCode
    });
    const matches = timingSafeHexMatch(expectedHex, record.code_hash);
    if (!matches) {
      const nextAttempts = attempts + 1;
      await tx.execute("UPDATE auth_otp_codes SET attempts = $1 WHERE id = $2", [nextAttempts, record.id]);
      if (nextAttempts >= maxAttempts) {
        await tx.execute("UPDATE auth_otp_codes SET consumed_at = COALESCE(consumed_at, NOW()) WHERE id = $1", [
          record.id
        ]);
        return {
          ok: false,
          statusCode: 429,
          code: "OTP_ATTEMPTS_EXCEEDED",
          message: "Too many incorrect attempts. Please request a fresh verification code."
        };
      }
      const remaining = maxAttempts - nextAttempts;
      return {
        ok: false,
        statusCode: 400,
        code: "OTP_INCORRECT",
        message: `Incorrect 6-digit code. ${remaining} attempt${remaining === 1 ? "" : "s"} remaining.`
      };
    }
    if (params.consumeOnSuccess) {
      const consumed = await tx.execute(
        "UPDATE auth_otp_codes SET consumed_at = NOW() WHERE id = $1 AND consumed_at IS NULL",
        [record.id]
      );
      if (consumed.rowCount === 0) {
        return {
          ok: false,
          statusCode: 409,
          code: "OTP_ALREADY_USED",
          message: "This verification code has already been used. Please request a new code."
        };
      }
    }
    return { ok: true, userId: record.user_id, otpId: record.id };
  });
  if (!outcome.ok) {
    emitStructuredLog("warn", "otp_verification_failed", {
      requestId: params.requestId,
      purpose: params.purpose,
      errorCategory: outcome.code
    });
    if (outcome.statusCode === 409) {
      throw new ConflictError(outcome.message);
    }
    if (outcome.statusCode === 401) {
      throw new UnauthorizedError(outcome.message);
    }
    throw new AppError(outcome.statusCode, outcome.code, outcome.message);
  }
  return { userId: outcome.userId, otpId: outcome.otpId };
}
var OTP_TTL_SECONDS, OTP_TTL_MINUTES, OTP_RESEND_COOLDOWN_SECONDS, OTP_MAX_ATTEMPTS, IP_WINDOW_MINUTES, IP_MAX_REQUESTS;
var init_otpAuthService = __esm({
  "src/server/services/otpAuthService.ts"() {
    init_env();
    init_client();
    init_errorHandler();
    init_requestLogger();
    OTP_TTL_SECONDS = 600;
    OTP_TTL_MINUTES = 10;
    OTP_RESEND_COOLDOWN_SECONDS = 45;
    OTP_MAX_ATTEMPTS = 5;
    IP_WINDOW_MINUTES = 15;
    IP_MAX_REQUESTS = 30;
  }
});

// src/server/services/riderService.ts
var riderService_exports = {};
__export(riderService_exports, {
  dispatchWaitingEscalatedOrdersForRider: () => dispatchWaitingEscalatedOrdersForRider,
  getAuthorizedRiderDocumentBlob: () => getAuthorizedRiderDocumentBlob,
  getRiderWorkspaceByUserId: () => getRiderWorkspaceByUserId,
  listRiderDeliveriesAndEarnings: () => listRiderDeliveriesAndEarnings,
  mapRiderDocRow: () => mapRiderDocRow,
  mapRiderProfileRow: () => mapRiderProfileRow,
  registerRiderAccount: () => registerRiderAccount,
  reviewRiderVerification: () => reviewRiderVerification,
  setRiderOffline: () => setRiderOffline,
  setRiderOnline: () => setRiderOnline,
  submitRiderVerification: () => submitRiderVerification,
  updateRiderProfile: () => updateRiderProfile,
  uploadRiderVehiclePhoto: () => uploadRiderVehiclePhoto
});
import crypto14 from "node:crypto";
import path2 from "node:path";
function sanitizeFilename2(name) {
  const base = path2.basename(name || "motorcycle-photo.jpg");
  return base.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "motorcycle-photo.jpg";
}
async function hasRiderDocUploadedByColumn() {
  if (cachedHasDocUploadedByCol !== null) {
    return cachedHasDocUploadedByCol;
  }
  try {
    const row = await getDb().queryOne(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name = 'rider_verification_documents'
         AND column_name = 'uploaded_by'
       LIMIT 1`
    );
    cachedHasDocUploadedByCol = Boolean(row);
  } catch {
    cachedHasDocUploadedByCol = false;
  }
  return cachedHasDocUploadedByCol;
}
async function runWithConstraintRecovery(fn) {
  try {
    return await fn();
  } catch (err) {
    const pgDetails = extractPgErrorDetails(err);
    const pgCode = pgDetails.code;
    const isRecoverableNotNull = pgCode === "23502" && !isCanonicalRequiredColumn(pgDetails.table, pgDetails.column);
    if (pgCode === "23514" || pgCode === "22001" || isRecoverableNotNull) {
      await reconcileRiderTableConstraints();
      return fn();
    }
    throw err;
  }
}
function prunePhotoUploadCache(nowMs) {
  for (const [key, entry] of recentVehiclePhotoUploads.entries()) {
    if (entry.expiresAtMs <= nowMs) {
      recentVehiclePhotoUploads.delete(key);
    }
  }
  while (recentVehiclePhotoUploads.size > 500) {
    const oldest = recentVehiclePhotoUploads.keys().next().value;
    if (!oldest) break;
    recentVehiclePhotoUploads.delete(oldest);
  }
}
function mapRiderProfileRow(row, emailOverride) {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    fullName: String(row.full_name),
    email: String(emailOverride ?? row.email ?? ""),
    phone: String(row.phone),
    residentialAddress: String(row.residential_address || ""),
    operatingArea: String(row.operating_area),
    vehicleType: "MOTORCYCLE",
    plateNumber: String(row.plate_number || ""),
    vehicleModel: String(row.vehicle_model || "Motorcycle"),
    emergencyContactName: String(row.emergency_contact_name || ""),
    emergencyContactPhone: String(row.emergency_contact_phone || ""),
    verificationStatus: row.verification_status,
    availabilityStatus: row.availability_status,
    operationalState: row.operational_state,
    locationPermissionGranted: toBool(row.location_permission_granted),
    approvedAt: row.approved_at ? String(row.approved_at) : null,
    approvedBy: row.approved_by ? String(row.approved_by) : null,
    rejectedAt: row.rejected_at ? String(row.rejected_at) : null,
    rejectionReason: row.rejection_reason ? String(row.rejection_reason) : null,
    suspendedAt: row.suspended_at ? String(row.suspended_at) : null,
    suspensionReason: row.suspension_reason ? String(row.suspension_reason) : null,
    lastActiveAt: row.last_active_at ? String(row.last_active_at) : null,
    idleSinceAt: row.idle_since_at ? String(row.idle_since_at) : null,
    completedDeliveriesCount: toInt(row.completed_deliveries_count),
    declinedOffersCount: toInt(row.declined_offers_count),
    expiredOffersCount: toInt(row.expired_offers_count),
    isDemo: toBool(row.is_demo),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}
function mapRiderDocRow(row) {
  return {
    id: String(row.id),
    riderId: String(row.rider_id),
    documentType: row.document_type,
    originalFilename: String(row.original_filename),
    mimeType: row.mime_type,
    sizeBytes: toInt(row.size_bytes),
    storagePath: String(row.storage_path),
    verificationStatus: row.verification_status,
    reviewedBy: row.reviewed_by ? String(row.reviewed_by) : null,
    reviewedAt: row.reviewed_at ? String(row.reviewed_at) : null,
    rejectionReason: row.rejection_reason ? String(row.rejection_reason) : null,
    createdAt: String(row.created_at)
  };
}
async function registerRiderAccount(input) {
  const passwordHash = input.password ? hashPassword(input.password) : `!OAUTH_OR_MOBILE_${crypto14.randomBytes(16).toString("hex")}`;
  const normalizedEmail = input.email.trim().toLowerCase();
  const residentialAddress = (input.residentialAddress || "").trim();
  const operatingArea = (input.operatingArea || "Oke-Fia").trim() || "Oke-Fia";
  const plateNumber = (input.plateNumber || "").trim().toUpperCase();
  const vehicleModel = (input.vehicleModel || "Motorcycle").trim() || "Motorcycle";
  const emergencyContactName = (input.emergencyContactName || "").trim();
  const emergencyContactPhone = (input.emergencyContactPhone || "").trim();
  const normalizedPhone = input.phone.trim().replace(/\s+/g, " ");
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const riderId = crypto14.randomUUID();
  let txResult;
  try {
    txResult = await runWithConstraintRecovery(
      () => withTransaction(async (tx) => {
        let bridgeResult;
        try {
          bridgeResult = await resolveOrLinkUserForRiderRegistration({
            email: normalizedEmail,
            fullName: input.fullName,
            phone: normalizedPhone,
            rawPassword: input.password,
            passwordHash,
            defaultArea: operatingArea,
            residentialAddress,
            requireEmailVerification: true,
            txExecutor: tx
          });
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("CONFLICT:")) {
            throw new ConflictError(err.message.slice("CONFLICT:".length));
          }
          if (err instanceof Error && err.message.startsWith("FORBIDDEN:")) {
            throw new ForbiddenError(err.message.slice("FORBIDDEN:".length));
          }
          throw err;
        }
        await tx.execute(
          `INSERT INTO rider_profiles (
             id, user_id, full_name, phone, residential_address, operating_area,
             vehicle_type, plate_number, vehicle_model, emergency_contact_name, emergency_contact_phone,
             verification_status, availability_status, operational_state, location_permission_granted,
             created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, 'MOTORCYCLE', $7, $8, $9, $10, 'NOT_SUBMITTED', 'OFFLINE', 'OFFLINE', FALSE, $11, $12)`,
          [
            riderId,
            bridgeResult.user.id,
            input.fullName,
            normalizedPhone,
            residentialAddress,
            operatingArea,
            plateNumber,
            vehicleModel,
            emergencyContactName,
            emergencyContactPhone,
            nowIso,
            nowIso
          ]
        );
        const riderRow = await tx.queryOne(
          `SELECT rp.*, u.email FROM rider_profiles rp JOIN users u ON u.id = rp.user_id WHERE rp.id = $1`,
          [riderId]
        );
        const { code } = await issueOtpCodeRecord(tx, {
          userId: bridgeResult.user.id,
          email: normalizedEmail,
          purpose: "EMAIL_VERIFY",
          ip: input.requestIp ?? null,
          requestId: input.requestId,
          skipCooldown: true
        });
        await sendEmailVerificationOtp({
          to: normalizedEmail,
          fullName: input.fullName,
          code,
          accountTypeLabel: formatRoleAccountLabel("RIDER"),
          expiresMinutes: OTP_TTL_MINUTES,
          requestId: input.requestId
        });
        return {
          user: bridgeResult.user,
          riderRow
        };
      })
    );
  } catch (err) {
    if (err && typeof err === "object") {
      err.failureStage = "rider_registration";
    }
    throw err;
  }
  return {
    user: txResult.user,
    rider: mapRiderProfileRow(txResult.riderRow),
    requiresEmailVerification: true,
    expiresInSeconds: OTP_TTL_SECONDS,
    resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
    message: `We sent a 6-digit verification code to ${normalizedEmail}. Verify your email to continue your rider application.`
  };
}
async function getRiderWorkspaceByUserId(userId) {
  const db = getDb();
  const riderRow = await db.queryOne(
    `SELECT rp.*, u.email FROM rider_profiles rp JOIN users u ON u.id = rp.user_id WHERE rp.user_id = $1 LIMIT 1`,
    [userId]
  );
  if (!riderRow) {
    throw new ForbiddenError("Rider profile not found for this account.");
  }
  const docsRes = await db.query(
    "SELECT * FROM rider_verification_documents WHERE rider_id = $1 ORDER BY created_at DESC",
    [String(riderRow.id)]
  );
  return {
    rider: mapRiderProfileRow(riderRow),
    documents: docsRes.rows.map(mapRiderDocRow)
  };
}
async function updateRiderProfile(riderId, userId, patch) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  await withTransaction(async (tx) => {
    const current = await tx.queryOne("SELECT * FROM rider_profiles WHERE id = $1 LIMIT 1", [riderId]);
    if (!current) throw new NotFoundError("Rider profile not found.");
    const nextPlateNumber = patch.plateNumber !== void 0 ? patch.plateNumber.trim().toUpperCase() : current.plate_number;
    const nextVehicleModel = patch.vehicleModel !== void 0 ? patch.vehicleModel.trim() : current.vehicle_model;
    const vehicleChanged = nextPlateNumber !== (current.plate_number || "").trim().toUpperCase() || nextVehicleModel !== (current.vehicle_model || "").trim();
    const nextStatus = vehicleChanged && current.verification_status === "APPROVED" ? "PENDING_REVIEW" : current.verification_status;
    const nextAvailability = vehicleChanged && current.verification_status === "APPROVED" ? "OFFLINE" : void 0;
    await tx.execute(
      `UPDATE rider_profiles
       SET full_name = $1,
           phone = $2,
           residential_address = $3,
           operating_area = $4,
           plate_number = $5,
           vehicle_model = $6,
           emergency_contact_name = $7,
           emergency_contact_phone = $8,
           verification_status = $9,
           availability_status = COALESCE($10, availability_status),
           updated_at = $11
       WHERE id = $12`,
      [
        patch.fullName ?? current.full_name,
        patch.phone ?? current.phone,
        patch.residentialAddress ?? current.residential_address,
        patch.operatingArea ?? current.operating_area,
        nextPlateNumber,
        nextVehicleModel,
        patch.emergencyContactName ?? current.emergency_contact_name,
        patch.emergencyContactPhone ?? current.emergency_contact_phone,
        nextStatus,
        nextAvailability ?? null,
        nowIso,
        riderId
      ]
    );
    await tx.execute(
      `UPDATE users SET full_name = $1, phone = $2, default_area = $3, updated_at = $4 WHERE id = $5`,
      [
        patch.fullName ?? current.full_name,
        patch.phone ?? current.phone,
        patch.operatingArea ?? current.operating_area,
        nowIso,
        userId
      ]
    );
  });
  const updated = await getDb().queryOne(
    `SELECT rp.*, u.email FROM rider_profiles rp JOIN users u ON u.id = rp.user_id WHERE rp.id = $1`,
    [riderId]
  );
  return mapRiderProfileRow(updated);
}
async function uploadRiderVehiclePhoto(params) {
  const cleanIdempotencyKey = params.idempotencyKey?.trim();
  const cacheKey = cleanIdempotencyKey ? `${params.riderId}:${cleanIdempotencyKey}` : null;
  if (cacheKey) {
    const nowMs = Date.now();
    prunePhotoUploadCache(nowMs);
    const cached = recentVehiclePhotoUploads.get(cacheKey);
    if (cached && cached.expiresAtMs > nowMs) {
      const existingDoc = await getDb().queryOne(
        "SELECT * FROM rider_verification_documents WHERE id = $1 AND rider_id = $2 LIMIT 1",
        [cached.docId, params.riderId]
      );
      if (existingDoc) {
        return {
          document: mapRiderDocRow(existingDoc),
          reapprovalTriggered: cached.reapprovalTriggered
        };
      }
      recentVehiclePhotoUploads.delete(cacheKey);
    }
  }
  const validated = validateVerificationImageBuffer({
    buffer: params.buffer,
    declaredMimeType: params.declaredMimeType
  });
  const docId = crypto14.randomUUID();
  const storagePath = `private/riders/${params.riderId}/${validated.storageKey}`;
  const cleanName = sanitizeFilename2(params.originalFilename);
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  let reapprovalTriggered;
  try {
    reapprovalTriggered = await runWithConstraintRecovery(async () => {
      const includeUploadedBy = await hasRiderDocUploadedByColumn();
      return withTransaction(async (tx) => {
        const rider = await tx.queryOne(
          "SELECT id, user_id, verification_status, availability_status FROM rider_profiles WHERE id = $1 LIMIT 1",
          [params.riderId]
        );
        if (!rider) throw new NotFoundError("Rider profile not found.");
        if (rider.verification_status === "SUSPENDED") {
          throw new ForbiddenError("Suspended rider accounts cannot upload verification documents.");
        }
        if (rider.availability_status === "ON_DELIVERY") {
          throw new ConflictError("Cannot replace vehicle ownership photograph during an active delivery.");
        }
        if (includeUploadedBy) {
          await tx.execute(
            `INSERT INTO rider_verification_documents (
               id, rider_id, document_type, original_filename, mime_type, size_bytes,
               storage_path, verification_status, uploaded_by, created_at
             ) VALUES ($1, $2, 'MOTORCYCLE_OWNERSHIP', $3, $4, $5, $6, 'PENDING_REVIEW', $7, $8)`,
            [
              docId,
              params.riderId,
              cleanName,
              validated.mimeType,
              validated.sizeBytes,
              storagePath,
              params.uploadedByUserId || rider.user_id,
              nowIso
            ]
          );
        } else {
          await tx.execute(
            `INSERT INTO rider_verification_documents (
               id, rider_id, document_type, original_filename, mime_type, size_bytes,
               storage_path, verification_status, created_at
             ) VALUES ($1, $2, 'MOTORCYCLE_OWNERSHIP', $3, $4, $5, $6, 'PENDING_REVIEW', $7)`,
            [docId, params.riderId, cleanName, validated.mimeType, validated.sizeBytes, storagePath, nowIso]
          );
        }
        await tx.execute(
          `INSERT INTO rider_verification_photo_blobs (storage_path, mime_type, size_bytes, data, created_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [storagePath, validated.mimeType, validated.sizeBytes, params.buffer, nowIso]
        );
        const wasApproved = rider.verification_status === "APPROVED";
        if (wasApproved) {
          await tx.execute(
            `UPDATE rider_profiles
             SET verification_status = 'PENDING_REVIEW',
                 availability_status = 'OFFLINE',
                 operational_state = 'OFFLINE',
                 updated_at = $1
             WHERE id = $2`,
            [nowIso, params.riderId]
          );
        }
        return wasApproved;
      });
    });
  } catch (err) {
    if (err && typeof err === "object") {
      err.failureStage = "vehicle_photo_upload";
    }
    throw err;
  }
  const docRow = await getDb().queryOne("SELECT * FROM rider_verification_documents WHERE id = $1", [docId]);
  if (cacheKey) {
    recentVehiclePhotoUploads.set(cacheKey, {
      docId,
      reapprovalTriggered,
      expiresAtMs: Date.now() + PHOTO_UPLOAD_IDEMPOTENCY_TTL_MS
    });
  }
  return {
    document: mapRiderDocRow(docRow),
    reapprovalTriggered
  };
}
async function submitRiderVerification(riderId, userId) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  let wasAlreadyPending = false;
  try {
    await runWithConstraintRecovery(
      () => withTransaction(async (tx) => {
        const rider = await tx.queryOne("SELECT id, verification_status FROM rider_profiles WHERE id = $1 LIMIT 1", [riderId]);
        if (!rider) throw new NotFoundError("Rider profile not found.");
        if (rider.verification_status === "SUSPENDED") {
          throw new ForbiddenError("Suspended rider accounts must contact operations.");
        }
        if (rider.verification_status === "APPROVED") {
          throw new ConflictError("Your rider profile is already approved.");
        }
        const docsCount = await tx.queryOne(
          `SELECT COUNT(*)::int AS c FROM rider_verification_documents
           WHERE rider_id = $1 AND document_type = 'MOTORCYCLE_OWNERSHIP'`,
          [riderId]
        );
        if (Number(docsCount?.c ?? 0) === 0) {
          throw new AppError(
            400,
            "VEHICLE_PHOTO_REQUIRED",
            "Upload photographic proof of motorcycle ownership before submitting for review."
          );
        }
        if (rider.verification_status === "PENDING_REVIEW") {
          wasAlreadyPending = true;
          return;
        }
        await tx.execute(
          `UPDATE rider_profiles
           SET verification_status = 'PENDING_REVIEW',
               rejection_reason = NULL,
               updated_at = $1
           WHERE id = $2`,
          [nowIso, riderId]
        );
      })
    );
  } catch (err) {
    if (err && typeof err === "object") {
      err.failureStage = "verification_submission";
    }
    throw err;
  }
  if (!wasAlreadyPending) {
    await createNotificationSafe({
      userId,
      title: "Verification Submitted",
      message: "Your motorcycle ownership document is queued for N\xEDt\xF2s\xED operations review.",
      category: "SYSTEM"
    });
    publishRealtimeEvent("ops:dispatch", "rider:verification_submitted", { riderId });
  }
  const updated = await getDb().queryOne(
    `SELECT rp.*, u.email FROM rider_profiles rp JOIN users u ON u.id = rp.user_id WHERE rp.id = $1`,
    [riderId]
  );
  return mapRiderProfileRow(updated);
}
async function getAuthorizedRiderDocumentBlob(actor, docId) {
  const db = getDb();
  const row = await db.queryOne(
    `SELECT d.id, d.rider_id, rp.user_id, d.original_filename, d.mime_type, b.data
     FROM rider_verification_documents d
     JOIN rider_profiles rp ON rp.id = d.rider_id
     JOIN rider_verification_photo_blobs b ON b.storage_path = d.storage_path
     WHERE d.id = $1
     LIMIT 1`,
    [docId]
  );
  if (!row) {
    throw new NotFoundError("Verification document not found.");
  }
  if (actor.role !== "ADMIN" && row.user_id !== actor.id) {
    throw new ForbiddenError("You do not have permission to view this private verification document.");
  }
  return {
    buffer: Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data),
    mimeType: row.mime_type,
    filename: row.original_filename
  };
}
async function reviewRiderVerification(admin, riderId, decision, reason, requestId) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const targetUserId = await withTransaction(async (tx) => {
    const rider = await tx.queryOne("SELECT id, user_id, verification_status, availability_status FROM rider_profiles WHERE id = $1 LIMIT 1", [
      riderId
    ]);
    if (!rider) throw new NotFoundError("Rider profile not found.");
    if (rider.verification_status !== decision && !canTransitionRiderVerification(rider.verification_status, decision)) {
      throw new ConflictError(
        `Cannot transition rider verification from ${rider.verification_status} to ${decision}.`
      );
    }
    if (decision === "APPROVED") {
      await tx.execute(
        `UPDATE rider_profiles
         SET verification_status = 'APPROVED',
             approved_at = $1,
             approved_by = $2,
             rejection_reason = NULL,
             suspension_reason = NULL,
             updated_at = $1
         WHERE id = $3`,
        [nowIso, admin.id, riderId]
      );
    } else if (decision === "REJECTED") {
      await tx.execute(
        `UPDATE rider_profiles
         SET verification_status = 'REJECTED',
             availability_status = 'OFFLINE',
             operational_state = 'OFFLINE',
             rejected_at = $1,
             rejection_reason = $2,
             updated_at = $1
         WHERE id = $3`,
        [nowIso, reason, riderId]
      );
    } else {
      await tx.execute(
        `UPDATE rider_profiles
         SET verification_status = 'SUSPENDED',
             availability_status = 'OFFLINE',
             operational_state = 'OFFLINE',
             suspended_at = $1,
             suspension_reason = $2,
             updated_at = $1
         WHERE id = $3`,
        [nowIso, reason, riderId]
      );
      await tx.execute(
        `UPDATE delivery_offers
         SET status = 'CANCELLED', responded_at = $1
         WHERE rider_id = $2 AND status = 'PENDING'`,
        [nowIso, riderId]
      );
    }
    await tx.execute(
      `UPDATE rider_verification_documents
       SET verification_status = $1, reviewed_by = $2, reviewed_at = $3,
           rejection_reason = $4
       WHERE id = (
         SELECT id FROM rider_verification_documents
         WHERE rider_id = $5
         ORDER BY created_at DESC LIMIT 1
       )`,
      [decision, admin.id, nowIso, decision === "APPROVED" ? null : reason, riderId]
    );
    return rider.user_id;
  });
  if (decision === "SUSPENDED") {
    await revokeAllUserSessions(targetUserId);
  }
  await createNotificationSafe({
    userId: targetUserId,
    title: decision === "APPROVED" ? "Rider Account Approved" : decision === "REJECTED" ? "Verification Requires Resubmission" : "Rider Account Suspended",
    message: decision === "APPROVED" ? "You are approved to go online and accept Osogbo delivery offers." : reason,
    category: "SYSTEM"
  });
  await recordAuditLogSafe({
    actor: admin,
    action: `RIDER_${decision}`,
    entityType: "RIDER",
    entityId: riderId,
    requestId,
    details: `Admin set rider verification to ${decision}: ${reason}`
  });
  publishRealtimeEvent(`rider:${riderId}`, "rider:verification_updated", {
    verificationStatus: decision,
    reason
  });
  publishRealtimeEvent("ops:dispatch", "rider:verification_updated", {
    riderId,
    verificationStatus: decision
  });
  const updated = await getDb().queryOne(
    `SELECT rp.*, u.email FROM rider_profiles rp JOIN users u ON u.id = rp.user_id WHERE rp.id = $1`,
    [riderId]
  );
  return mapRiderProfileRow(updated);
}
async function dispatchWaitingEscalatedOrdersForRider(riderId, riderIsDemo, triggerReason = "rider_online") {
  const db = getDb();
  const waitingOrders = await db.query(
    `SELECT dc.order_id
     FROM dispatch_cycles dc
     JOIN orders o ON o.id = dc.order_id
     LEFT JOIN delivery_requests dr ON dr.order_id = o.id
     WHERE (
         dc.status = 'ESCALATED_TO_OPS'
         OR (
           dc.status IN ('SEARCHING', 'EMERGENCY_RESCUE')
           AND dc.next_wave_at IS NULL
           AND dc.updated_at <= NOW() - INTERVAL '30 seconds'
         )
       )
       AND o.fulfilment_method = 'DELIVERY'
       AND o.payment_status = 'PAID'
       AND o.status IN ('READY', 'READY_FOR_DISPATCH')
       AND o.is_demo = $1
       AND dc.updated_at >= NOW() - INTERVAL '24 hours'
       AND (dr.id IS NULL OR dr.rider_id IS NULL)
       AND NOT EXISTS (
         SELECT 1 FROM delivery_offers df
         WHERE df.dispatch_cycle_id = dc.id AND df.status = 'PENDING'
       )
     ORDER BY dc.started_at ASC
     LIMIT 5`,
    [riderIsDemo]
  );
  const dispatchedOrderIds = [];
  if (waitingOrders.rows.length > 0) {
    const { dispatchOrderWaveDetailed: dispatchOrderWaveDetailed2 } = await Promise.resolve().then(() => (init_dispatchService(), dispatchService_exports));
    for (const row of waitingOrders.rows) {
      try {
        const result = await dispatchOrderWaveDetailed2(row.order_id, { dispatchSource: "RECOVERY_RETRY" });
        if (result.dispatched && result.offersCreatedCount > 0) {
          dispatchedOrderIds.push(row.order_id);
          emitStructuredLog("info", "rider_waiting_order_dispatch_completed", {
            tag: "[DISPATCH]",
            message: `[DISPATCH] Waiting order recovery dispatched ${result.offersCreatedCount} offer(s)`,
            triggerReason,
            riderId,
            orderId: row.order_id,
            offersCreatedCount: result.offersCreatedCount
          });
        }
      } catch (err) {
        const pg = extractPgErrorDetails(err);
        emitStructuredLog("warn", "rider_waiting_order_dispatch_skipped", {
          tag: "[DISPATCH]",
          triggerReason,
          riderId,
          orderId: row.order_id,
          ...pg.code ? { dbCode: pg.code } : {},
          ...pg.constraint ? { constraint: pg.constraint } : {},
          ...pg.table ? { table: pg.table } : {},
          ...pg.column ? { column: pg.column } : {},
          reason: err instanceof Error ? err.message : String(err)
        });
      }
    }
  }
  return dispatchedOrderIds;
}
async function setRiderOnline(riderId, input) {
  if (!input.locationPermissionGranted) {
    throw new AppError(
      400,
      "LOCATION_PERMISSION_REQUIRED",
      "Foreground and background location permission must be granted before going online."
    );
  }
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const db = getDb();
  const rider = await db.queryOne("SELECT id, user_id, verification_status, availability_status, is_demo FROM rider_profiles WHERE id = $1 LIMIT 1", [
    riderId
  ]);
  if (!rider) throw new NotFoundError("Rider profile not found.");
  if (rider.verification_status !== "APPROVED") {
    throw new ForbiddenError("Only administratively approved riders can go online.");
  }
  if (input.latitude !== void 0 && input.longitude !== void 0) {
    validateIncomingGpsPoint({
      latitude: input.latitude,
      longitude: input.longitude,
      accuracyMeters: input.accuracyMeters ?? 15
    });
    await db.execute(
      `INSERT INTO rider_latest_location (
         rider_id, latitude, longitude, accuracy_meters, heading_degrees, speed_mps, recorded_at, received_at
       ) VALUES ($1, $2, $3, $4, NULL, NULL, $5, $5)
       ON CONFLICT (rider_id) DO UPDATE SET
         latitude = EXCLUDED.latitude,
         longitude = EXCLUDED.longitude,
         accuracy_meters = EXCLUDED.accuracy_meters,
         recorded_at = EXCLUDED.recorded_at,
         received_at = EXCLUDED.received_at`,
      [riderId, input.latitude, input.longitude, input.accuracyMeters ?? 15, nowIso]
    );
  }
  const nextAvailability = rider.availability_status === "ON_DELIVERY" ? "ON_DELIVERY" : "ONLINE";
  await db.execute(
    `UPDATE rider_profiles
     SET availability_status = $1,
         operational_state = CASE WHEN $1 = 'ON_DELIVERY' THEN operational_state ELSE 'ONLINE_AVAILABLE' END,
         location_permission_granted = TRUE,
         idle_since_at = COALESCE(idle_since_at, $2),
         last_active_at = $2,
         updated_at = $2
     WHERE id = $3`,
    [nextAvailability, nowIso, riderId]
  );
  emitStructuredLog("info", "rider_went_online", {
    tag: "[DISPATCH]",
    message: `[DISPATCH] Rider online`,
    riderId,
    userId: rider.user_id,
    availabilityStatus: nextAvailability,
    hasCoords: input.latitude !== void 0 && input.longitude !== void 0
  });
  await Promise.allSettled([
    publishRealtimeEvent("ops:dispatch", "rider:availability", {
      riderId,
      availabilityStatus: nextAvailability
    }),
    publishRealtimeEvent(`rider:${riderId}`, "rider:availability", {
      riderId,
      availabilityStatus: nextAvailability
    })
  ]);
  await flushRealtimeBroadcasts();
  if (nextAvailability === "ONLINE") {
    await dispatchWaitingEscalatedOrdersForRider(riderId, toBool(rider.is_demo), "rider_online");
  }
  const updated = await db.queryOne(
    `SELECT rp.*, u.email FROM rider_profiles rp JOIN users u ON u.id = rp.user_id WHERE rp.id = $1`,
    [riderId]
  );
  return mapRiderProfileRow(updated);
}
async function setRiderOffline(riderId) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const db = getDb();
  const activeDelivery = await db.queryOne(
    `SELECT id FROM delivery_requests
     WHERE rider_id = $1 AND status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')
     LIMIT 1`,
    [riderId]
  );
  if (activeDelivery) {
    throw new ConflictError(
      "You cannot go offline while committed to an active delivery. Complete the delivery or report an emergency."
    );
  }
  await db.execute(
    `UPDATE rider_profiles
     SET availability_status = 'OFFLINE',
         operational_state = 'OFFLINE',
         idle_since_at = NULL,
         updated_at = $1
     WHERE id = $2`,
    [nowIso, riderId]
  );
  await db.execute(
    `UPDATE delivery_offers
     SET status = 'CANCELLED', responded_at = $1
     WHERE rider_id = $2 AND status = 'PENDING'`,
    [nowIso, riderId]
  );
  await Promise.allSettled([
    publishRealtimeEvent("ops:dispatch", "rider:availability", {
      riderId,
      availabilityStatus: "OFFLINE"
    }),
    publishRealtimeEvent(`rider:${riderId}`, "rider:availability", {
      riderId,
      availabilityStatus: "OFFLINE"
    })
  ]);
  await flushRealtimeBroadcasts();
  const updated = await db.queryOne(
    `SELECT rp.*, u.email FROM rider_profiles rp JOIN users u ON u.id = rp.user_id WHERE rp.id = $1`,
    [riderId]
  );
  return mapRiderProfileRow(updated);
}
async function listRiderDeliveriesAndEarnings(riderId) {
  const db = getDb();
  const res = await db.query(
    `SELECT dr.id AS delivery_id, dr.order_id, dr.status AS delivery_status,
            dr.estimated_earnings_kobo, dr.accepted_at, dr.picked_up_at, dr.completed_at,
            dr.proof_note, dr.issue_report,
            o.order_number, o.order_category, o.delivery_area, o.delivery_address,
            b.name AS business_name, b.area AS business_area
     FROM delivery_requests dr
     JOIN orders o ON o.id = dr.order_id
     JOIN businesses b ON b.id = o.business_id
     WHERE dr.rider_id = $1
     ORDER BY dr.updated_at DESC
     LIMIT 50`,
    [riderId]
  );
  const completedDeliveries = res.rows.filter((r) => r.delivery_status === "DELIVERED");
  const totalEarningsKobo = completedDeliveries.reduce(
    (sum, r) => sum + toInt(r.estimated_earnings_kobo, 6e4),
    0
  );
  return {
    deliveries: res.rows.map((r) => ({
      deliveryId: String(r.delivery_id),
      orderId: String(r.order_id),
      orderNumber: String(r.order_number),
      orderCategory: String(r.order_category),
      businessName: String(r.business_name),
      businessArea: String(r.business_area),
      deliveryArea: String(r.delivery_area),
      deliveryAddress: String(r.delivery_address),
      status: String(r.delivery_status),
      earningsKobo: toInt(r.estimated_earnings_kobo, 6e4),
      acceptedAt: r.accepted_at ? String(r.accepted_at) : null,
      pickedUpAt: r.picked_up_at ? String(r.picked_up_at) : null,
      completedAt: r.completed_at ? String(r.completed_at) : null,
      proofNote: r.proof_note ? String(r.proof_note) : null
    })),
    earnings: {
      completedCount: completedDeliveries.length,
      totalEarningsKobo,
      currency: "NGN"
    }
  };
}
var cachedHasDocUploadedByCol, PHOTO_UPLOAD_IDEMPOTENCY_TTL_MS, recentVehiclePhotoUploads;
var init_riderService = __esm({
  "src/server/services/riderService.ts"() {
    init_client();
    init_reconcileRiderConstraints();
    init_errorHandler();
    init_auth();
    init_storageService();
    init_jobScheduler();
    init_adminService();
    init_betterAuthBridge();
    init_emailService();
    init_otpAuthService();
    init_locationService();
    init_realtimeService();
    init_requestLogger();
    init_stateMachines();
    cachedHasDocUploadedByCol = null;
    registerRiderSchemaCacheResetListener(() => {
      cachedHasDocUploadedByCol = null;
    });
    PHOTO_UPLOAD_IDEMPOTENCY_TTL_MS = 10 * 60 * 1e3;
    recentVehiclePhotoUploads = /* @__PURE__ */ new Map();
  }
});

// src/server/services/locationService.ts
var locationService_exports = {};
__export(locationService_exports, {
  GPS_MAX_ACCURACY_METERS: () => GPS_MAX_ACCURACY_METERS,
  GPS_MAX_STALE_DEVICE_AGE_MS: () => GPS_MAX_STALE_DEVICE_AGE_MS,
  LOCATION_HISTORY_RETENTION_HOURS: () => LOCATION_HISTORY_RETENTION_HOURS,
  RIDER_LOCATION_STALE_THRESHOLD_MS: () => RIDER_LOCATION_STALE_THRESHOLD_MS,
  STATIONARY_DEDUP_DISTANCE_METERS: () => STATIONARY_DEDUP_DISTANCE_METERS,
  STATIONARY_DEDUP_WINDOW_MS: () => STATIONARY_DEDUP_WINDOW_MS,
  purgeExpiredLocationHistory: () => purgeExpiredLocationHistory,
  recordRiderLocationUpdate: () => recordRiderLocationUpdate,
  validateIncomingGpsPoint: () => validateIncomingGpsPoint
});
import crypto15 from "node:crypto";
function validateIncomingGpsPoint(input) {
  const { latitude, longitude, accuracyMeters, recordedAt } = input;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new AppError(400, "INVALID_COORDINATES", "GPS coordinates must be finite numbers.");
  }
  if (latitude === 0 && longitude === 0) {
    throw new AppError(400, "INVALID_COORDINATES", "Null Island (0,0) coordinates are rejected.");
  }
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    throw new AppError(400, "INVALID_COORDINATES", "GPS coordinates are out of valid WGS84 bounds.");
  }
  if (!Number.isFinite(accuracyMeters) || accuracyMeters > GPS_MAX_ACCURACY_METERS) {
    throw new AppError(
      422,
      "LOW_GPS_ACCURACY",
      `GPS accuracy (${Math.round(accuracyMeters)}m) exceeds the ${GPS_MAX_ACCURACY_METERS}m operational threshold.`
    );
  }
  const nowMs = Date.now();
  const recordedMs = recordedAt ? Date.parse(recordedAt) : nowMs;
  if (Number.isNaN(recordedMs)) {
    throw new AppError(400, "INVALID_TIMESTAMP", "Device GPS timestamp is invalid.");
  }
  if (nowMs - recordedMs > GPS_MAX_STALE_DEVICE_AGE_MS) {
    throw new AppError(
      422,
      "STALE_GPS_READING",
      "GPS reading is older than 2 minutes and cannot be used for live dispatch."
    );
  }
  if (recordedMs - nowMs > 6e4) {
    throw new AppError(400, "INVALID_TIMESTAMP", "GPS timestamp is too far in the future.");
  }
  return { recordedAtIso: new Date(recordedMs).toISOString() };
}
async function recordRiderLocationUpdate(riderId, input) {
  const db = getDb();
  const rider = await db.queryOne(
    `SELECT id, verification_status, availability_status, location_permission_granted, is_demo
     FROM rider_profiles
     WHERE id = $1 LIMIT 1`,
    [riderId]
  );
  if (!rider) {
    throw new AppError(404, "RIDER_NOT_FOUND", "Rider profile not found.");
  }
  if (rider.verification_status !== "APPROVED") {
    throw new AppError(403, "RIDER_NOT_APPROVED", "Unapproved riders cannot stream operational GPS updates.");
  }
  if (rider.availability_status === "OFFLINE") {
    throw new ConflictError("Location updates are paused while offline. Go online to stream operational location.");
  }
  const { recordedAtIso } = validateIncomingGpsPoint(input);
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const activeDelivery = await db.queryOne(
    `SELECT dr.id AS delivery_id, dr.order_id, dr.status,
            b.latitude AS business_lat, b.longitude AS business_lng, o.delivery_area
     FROM delivery_requests dr
     JOIN orders o ON o.id = dr.order_id
     JOIN businesses b ON b.id = o.business_id
     WHERE dr.rider_id = $1 AND dr.status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')
     ORDER BY dr.updated_at DESC
     LIMIT 1`,
    [riderId]
  );
  const authoritativeDeliveryId = activeDelivery?.delivery_id ?? null;
  const prev = await db.queryOne(
    "SELECT latitude, longitude, received_at FROM rider_latest_location WHERE rider_id = $1 LIMIT 1",
    [riderId]
  );
  const nowMs = Date.now();
  const prevReceivedMs = prev ? Date.parse(prev.received_at) : Number.NaN;
  const prevWasMissingOrStale = !prev || Number.isNaN(prevReceivedMs) || nowMs - prevReceivedMs > RIDER_LOCATION_STALE_THRESHOLD_MS;
  if (prev) {
    const movedMeters = haversineDistanceMeters(
      toNum(prev.latitude),
      toNum(prev.longitude),
      input.latitude,
      input.longitude
    );
    const elapsedMs = Date.now() - Date.parse(prev.received_at);
    if (movedMeters < STATIONARY_DEDUP_DISTANCE_METERS && elapsedMs < STATIONARY_DEDUP_WINDOW_MS) {
      return {
        accepted: true,
        deduplicated: true,
        location: {
          riderId,
          latitude: toNum(prev.latitude),
          longitude: toNum(prev.longitude),
          accuracyMeters: input.accuracyMeters,
          headingDegrees: input.headingDegrees,
          speedMps: input.speedMps,
          recordedAt: recordedAtIso,
          receivedAt: prev.received_at,
          activeDeliveryId: authoritativeDeliveryId,
          isStale: false
        }
      };
    }
  }
  await db.execute(
    `INSERT INTO rider_latest_location (
       rider_id, latitude, longitude, accuracy_meters, heading_degrees, speed_mps,
       recorded_at, received_at, active_delivery_id
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (rider_id) DO UPDATE SET
       latitude = EXCLUDED.latitude,
       longitude = EXCLUDED.longitude,
       accuracy_meters = EXCLUDED.accuracy_meters,
       heading_degrees = EXCLUDED.heading_degrees,
       speed_mps = EXCLUDED.speed_mps,
       recorded_at = EXCLUDED.recorded_at,
       received_at = EXCLUDED.received_at,
       active_delivery_id = EXCLUDED.active_delivery_id`,
    [
      riderId,
      input.latitude,
      input.longitude,
      input.accuracyMeters,
      input.headingDegrees,
      input.speedMps,
      recordedAtIso,
      nowIso,
      authoritativeDeliveryId
    ]
  );
  await db.execute(
    `INSERT INTO rider_location_history (
       id, rider_id, latitude, longitude, accuracy_meters, heading_degrees, speed_mps,
       active_delivery_id, recorded_at, received_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      crypto15.randomUUID(),
      riderId,
      input.latitude,
      input.longitude,
      input.accuracyMeters,
      input.headingDegrees,
      input.speedMps,
      authoritativeDeliveryId,
      recordedAtIso,
      nowIso
    ]
  );
  await db.execute(
    "UPDATE rider_profiles SET last_active_at = $1, updated_at = $1 WHERE id = $2",
    [nowIso, riderId]
  );
  const locationRecord = {
    riderId,
    latitude: input.latitude,
    longitude: input.longitude,
    accuracyMeters: input.accuracyMeters,
    headingDegrees: input.headingDegrees,
    speedMps: input.speedMps,
    recordedAt: recordedAtIso,
    receivedAt: nowIso,
    activeDeliveryId: authoritativeDeliveryId,
    isStale: false
  };
  publishRealtimeEvent("ops:dispatch", "rider:location", { location: locationRecord });
  publishRealtimeEvent(`rider:${riderId}`, "rider:location_ack", { location: locationRecord });
  if (activeDelivery) {
    const dropoff = resolveOsogboAreaCoordinates(activeDelivery.delivery_area);
    const targetLat = activeDelivery.status === "ASSIGNED" ? toNum(activeDelivery.business_lat) : dropoff.lat;
    const targetLng = activeDelivery.status === "ASSIGNED" ? toNum(activeDelivery.business_lng) : dropoff.lng;
    const route = await estimateMotorcycleRoute(input.latitude, input.longitude, targetLat, targetLng);
    const estimatedMinutes = Math.max(1, Math.ceil(route.durationSeconds / 60));
    await db.execute(
      "UPDATE delivery_requests SET estimated_minutes = $1, updated_at = $2 WHERE id = $3",
      [estimatedMinutes, nowIso, activeDelivery.delivery_id]
    );
    publishRealtimeEvent(`order:${activeDelivery.order_id}`, "delivery:rider_location", {
      orderId: activeDelivery.order_id,
      deliveryId: activeDelivery.delivery_id,
      latitude: input.latitude,
      longitude: input.longitude,
      headingDegrees: input.headingDegrees,
      estimatedMinutes,
      routeGeometry: route.geometry,
      recordedAt: recordedAtIso
    });
  } else if (rider.availability_status === "ONLINE") {
    const lastRecoveryMs = lastEscalatedRecoveryCheckByRider.get(riderId) ?? 0;
    const shouldCheckEscalated = prevWasMissingOrStale || nowMs - lastRecoveryMs >= ESCALATED_RECOVERY_THROTTLE_MS;
    if (shouldCheckEscalated) {
      lastEscalatedRecoveryCheckByRider.set(riderId, nowMs);
      const { dispatchWaitingEscalatedOrdersForRider: dispatchWaitingEscalatedOrdersForRider2 } = await Promise.resolve().then(() => (init_riderService(), riderService_exports));
      const recoveredOrderIds = await dispatchWaitingEscalatedOrdersForRider2(
        riderId,
        toBool(rider.is_demo),
        "gps_recovery"
      );
      if (recoveredOrderIds.length > 0) {
        emitStructuredLog("info", "rider_gps_recovery_dispatched_orders", {
          tag: "[DISPATCH]",
          message: `[DISPATCH] Rider GPS update triggered auto-dispatch for ${recoveredOrderIds.length} waiting order(s)`,
          riderId,
          prevWasMissingOrStale,
          recoveredOrderIds
        });
      }
    }
  }
  await flushRealtimeBroadcasts();
  return {
    accepted: true,
    deduplicated: false,
    location: locationRecord
  };
}
async function purgeExpiredLocationHistory() {
  const cutoff = new Date(Date.now() - LOCATION_HISTORY_RETENTION_HOURS * 60 * 60 * 1e3).toISOString();
  const res = await getDb().execute(
    "DELETE FROM rider_location_history WHERE received_at < $1",
    [cutoff]
  );
  return res.rowCount;
}
var GPS_MAX_ACCURACY_METERS, GPS_MAX_STALE_DEVICE_AGE_MS, RIDER_LOCATION_STALE_THRESHOLD_MS, STATIONARY_DEDUP_DISTANCE_METERS, STATIONARY_DEDUP_WINDOW_MS, LOCATION_HISTORY_RETENTION_HOURS, ESCALATED_RECOVERY_THROTTLE_MS, lastEscalatedRecoveryCheckByRider;
var init_locationService = __esm({
  "src/server/services/locationService.ts"() {
    init_client();
    init_errorHandler();
    init_routingService();
    init_realtimeService();
    init_requestLogger();
    init_stateMachines();
    GPS_MAX_ACCURACY_METERS = 150;
    GPS_MAX_STALE_DEVICE_AGE_MS = 2 * 60 * 1e3;
    RIDER_LOCATION_STALE_THRESHOLD_MS = 5 * 60 * 1e3;
    STATIONARY_DEDUP_DISTANCE_METERS = 8;
    STATIONARY_DEDUP_WINDOW_MS = 12e3;
    LOCATION_HISTORY_RETENTION_HOURS = 48;
    ESCALATED_RECOVERY_THROTTLE_MS = 3e4;
    lastEscalatedRecoveryCheckByRider = /* @__PURE__ */ new Map();
  }
});

// src/server/services/dispatchService.ts
var dispatchService_exports = {};
__export(dispatchService_exports, {
  DEFAULT_DISPATCH_CONFIG: () => DEFAULT_DISPATCH_CONFIG,
  DEFAULT_DISPATCH_MAX_RADIUS_KM: () => DEFAULT_DISPATCH_MAX_RADIUS_KM,
  MAX_TESTING_RADIUS_KM: () => MAX_TESTING_RADIUS_KM,
  OSOGBO_DISPATCH_CENTER: () => OSOGBO_DISPATCH_CENTER,
  acceptDeliveryOffer: () => acceptDeliveryOffer,
  declineDeliveryOffer: () => declineDeliveryOffer,
  dispatchOrderWave: () => dispatchOrderWave,
  dispatchOrderWaveDetailed: () => dispatchOrderWaveDetailed,
  evaluateFleetDispatchEligibility: () => evaluateFleetDispatchEligibility,
  evaluateRiderDispatchEligibility: () => evaluateRiderDispatchEligibility,
  getConfiguredDispatchConfig: () => getConfiguredDispatchConfig,
  getDispatchCycleByOrderId: () => getDispatchCycleByOrderId,
  getDispatchRuntimeConfig: () => getDispatchRuntimeConfig,
  isOutOfTownTestingEnabled: () => isOutOfTownTestingEnabled,
  listRiderPendingOffers: () => listRiderPendingOffers,
  manualDispatchOrderToRider: () => manualDispatchOrderToRider,
  processExpiredDispatchOffers: () => processExpiredDispatchOffers
});
import crypto16 from "node:crypto";
function isOutOfTownTestingEnabled() {
  return process.env.DISPATCH_OUT_OF_TOWN_TESTING?.trim().toLowerCase() === "true";
}
function getDispatchRuntimeConfig() {
  const outOfTownTestingEnabled = isOutOfTownTestingEnabled();
  const rawKm = process.env.DISPATCH_MAX_RADIUS_KM?.trim();
  const parsedKm = rawKm ? Number(rawKm) : NaN;
  const configuredKm = Number.isFinite(parsedKm) && parsedKm > 0 ? Math.min(MAX_TESTING_RADIUS_KM, Math.max(1, parsedKm)) : DEFAULT_DISPATCH_MAX_RADIUS_KM;
  const maxRadiusKm = outOfTownTestingEnabled ? Math.max(configuredKm, MAX_TESTING_RADIUS_KM) : configuredKm;
  return {
    defaultRadiusKm: DEFAULT_DISPATCH_MAX_RADIUS_KM,
    maxRadiusKm,
    outOfTownTestingEnabled,
    testingModeActive: outOfTownTestingEnabled || maxRadiusKm > DEFAULT_DISPATCH_MAX_RADIUS_KM
  };
}
function getConfiguredDispatchConfig(base = DEFAULT_DISPATCH_CONFIG) {
  const runtime = getDispatchRuntimeConfig();
  const maxMeters = Math.round(runtime.maxRadiusKm * 1e3);
  if (maxMeters === 1e4) {
    return base;
  }
  if (maxMeters <= base.waveRadiiMeters[3]) {
    return {
      ...base,
      waveRadiiMeters: [
        Math.min(base.waveRadiiMeters[0], maxMeters),
        Math.min(base.waveRadiiMeters[1], maxMeters),
        Math.min(base.waveRadiiMeters[2], maxMeters),
        maxMeters
      ]
    };
  }
  const wave3Meters = Math.max(base.waveRadiiMeters[2], Math.round(maxMeters * 0.4));
  return {
    ...base,
    waveRadiiMeters: [
      base.waveRadiiMeters[0],
      base.waveRadiiMeters[2],
      Math.min(maxMeters, wave3Meters),
      maxMeters
    ]
  };
}
function computeRiderEarningsKobo(deliveryFeeKobo, isEmergencyRescue) {
  const base = Math.max(5e4, Math.round((deliveryFeeKobo || 75e3) * 0.8));
  return isEmergencyRescue ? base + 25e3 : base;
}
function evaluateRiderDispatchEligibility(rider, context) {
  const nowMs = context.nowMs ?? Date.now();
  const appEnv = context.appEnvironment ?? getAppEnvironment();
  const reasons = [];
  if (rider.verificationStatus !== "APPROVED") {
    reasons.push(`Not approved (${rider.verificationStatus})`);
  }
  if (rider.availabilityStatus !== "ONLINE") {
    reasons.push(`Unavailable (${rider.availabilityStatus})`);
  }
  if (!rider.locationPermissionGranted) {
    reasons.push("Location permission not granted");
  }
  if (rider.activeDeliveryCount > 0) {
    reasons.push("Already on active delivery");
  }
  if (context.excludeRiderId && rider.riderId === context.excludeRiderId) {
    reasons.push("Excluded SOS/incident rider");
  }
  if ((rider.priorPendingOrAcceptedCount ?? 0) > 0) {
    reasons.push("Already has an active or accepted offer for this order");
  }
  if ((rider.priorDeclinedCount ?? 0) > 0) {
    reasons.push("Cooldown: declined this order");
  }
  if (!context.demoDataEnabled && rider.isDemo) {
    reasons.push("Demo rider excluded while ENABLE_DEMO_DATA=false");
  } else if (context.orderIsDemo !== void 0) {
    if (context.orderIsDemo && !rider.isDemo) {
      reasons.push("Demo order restricted to demo riders (real rider excluded)");
    } else if (!context.orderIsDemo && rider.isDemo && appEnv !== "test") {
      reasons.push("Live customer order restricted to non-demo riders");
    }
  }
  let straightLineMeters = 0;
  let distanceFromOsogboMeters = null;
  let gpsFreshnessSeconds = null;
  let outsideDefaultOsogboRadius = false;
  if (rider.latitude === null || rider.longitude === null || !rider.receivedAt) {
    reasons.push("No GPS reading recorded");
  } else {
    const receivedMs = Date.parse(String(rider.receivedAt));
    if (Number.isNaN(receivedMs)) {
      reasons.push("Invalid GPS timestamp");
    } else {
      const ageMs = Math.max(0, nowMs - receivedMs);
      gpsFreshnessSeconds = Math.round(ageMs / 1e3);
      if (ageMs > RIDER_LOCATION_STALE_THRESHOLD_MS) {
        reasons.push(`Stale GPS position (>5m old; ${Math.round(ageMs / 6e4)}m ago)`);
      }
    }
    const acc = rider.accuracyMeters ?? 999;
    if (acc > GPS_MAX_ACCURACY_METERS) {
      reasons.push(`Insufficient GPS accuracy (\xB1${Math.round(acc)}m > ${GPS_MAX_ACCURACY_METERS}m)`);
    }
    straightLineMeters = Math.round(
      haversineDistanceMeters(rider.latitude, rider.longitude, context.targetLat, context.targetLng)
    );
    distanceFromOsogboMeters = Math.round(
      haversineDistanceMeters(
        rider.latitude,
        rider.longitude,
        OSOGBO_DISPATCH_CENTER.lat,
        OSOGBO_DISPATCH_CENTER.lng
      )
    );
    outsideDefaultOsogboRadius = distanceFromOsogboMeters > DEFAULT_DISPATCH_MAX_RADIUS_KM * 1e3;
    if (!context.outOfTownTestingEnabled && straightLineMeters > context.maxRadiusMeters) {
      reasons.push(
        `Outside ${Math.round(context.maxRadiusMeters / 1e3)}km dispatch radius (${(straightLineMeters / 1e3).toFixed(1)}km away)`
      );
    }
  }
  const eligible = reasons.length === 0;
  const testingModeApplied = eligible && outsideDefaultOsogboRadius && (context.outOfTownTestingEnabled || context.maxRadiusMeters > DEFAULT_DISPATCH_MAX_RADIUS_KM * 1e3);
  return {
    eligible,
    statusLabel: eligible ? testingModeApplied ? "ELIGIBLE (OUT-OF-TOWN TESTING)" : "ELIGIBLE FOR DISPATCH" : "NOT ELIGIBLE",
    primaryReason: reasons[0] ?? null,
    reasons,
    distanceFromOsogboMeters,
    outsideDefaultOsogboRadius,
    gpsFreshnessSeconds,
    testingModeApplied,
    straightLineMeters
  };
}
async function evaluateFleetDispatchEligibility() {
  const db = getDb();
  const runtimeConfig = getDispatchRuntimeConfig();
  const demoEnabled = isDemoDataEnabled();
  const maxRadiusMeters = Math.round(runtimeConfig.maxRadiusKm * 1e3);
  const nowMs = Date.now();
  const rowsRes = await db.query(
    `SELECT rp.id AS rider_id, rp.full_name, rp.verification_status, rp.availability_status,
            rp.location_permission_granted, rp.is_demo,
            rll.latitude, rll.longitude, rll.accuracy_meters, rll.received_at,
            (SELECT COUNT(*)::int FROM delivery_requests dr WHERE dr.rider_id = rp.id AND dr.status IN ('ASSIGNED','PICKED_UP','IN_TRANSIT')) AS active_delivery_count
     FROM rider_profiles rp
     LEFT JOIN rider_latest_location rll ON rll.rider_id = rp.id
     ${demoEnabled ? "" : "WHERE rp.is_demo = FALSE"}`
  );
  const eligibilityByRiderId = /* @__PURE__ */ new Map();
  for (const r of rowsRes.rows) {
    const res = evaluateRiderDispatchEligibility(
      {
        riderId: r.rider_id,
        riderName: r.full_name,
        verificationStatus: r.verification_status,
        availabilityStatus: r.availability_status,
        locationPermissionGranted: toBool(r.location_permission_granted),
        isDemo: toBool(r.is_demo),
        activeDeliveryCount: toInt(r.active_delivery_count),
        latitude: r.latitude !== null ? toNum(r.latitude) : null,
        longitude: r.longitude !== null ? toNum(r.longitude) : null,
        accuracyMeters: r.accuracy_meters !== null ? toNum(r.accuracy_meters) : null,
        receivedAt: r.received_at ? String(r.received_at) : null
      },
      {
        targetLat: OSOGBO_DISPATCH_CENTER.lat,
        targetLng: OSOGBO_DISPATCH_CENTER.lng,
        maxRadiusMeters,
        outOfTownTestingEnabled: runtimeConfig.outOfTownTestingEnabled,
        demoDataEnabled: demoEnabled,
        nowMs
      }
    );
    eligibilityByRiderId.set(r.rider_id, {
      eligible: res.eligible,
      statusLabel: res.statusLabel,
      primaryReason: res.primaryReason,
      reasons: res.reasons,
      distanceFromOsogboMeters: res.distanceFromOsogboMeters,
      outsideDefaultOsogboRadius: res.outsideDefaultOsogboRadius,
      gpsFreshnessSeconds: res.gpsFreshnessSeconds,
      testingModeApplied: res.testingModeApplied
    });
  }
  return { runtimeConfig, eligibilityByRiderId };
}
async function loadEligibleOrderForDispatch(db, orderId, options = {}) {
  const row = await db.queryOne(
    `SELECT o.id, o.order_number, o.order_category, o.customer_id, o.business_id,
            b.name AS business_name, b.area AS business_area, b.address AS business_address,
            b.latitude AS business_lat, b.longitude AS business_lng,
            o.fulfilment_method, o.delivery_area, o.delivery_address, o.delivery_fee_kobo,
            o.requires_pharmacist_confirmation, o.requires_prescription_validation,
            o.prescription_verified, o.status, o.payment_status, o.is_demo
     FROM orders o
     JOIN businesses b ON b.id = o.business_id
     WHERE o.id = $1
     LIMIT 1`,
    [orderId]
  );
  if (!row) throw new NotFoundError("Order not found for dispatch.");
  if (toBool(row.is_demo) && !isDemoDataEnabled()) {
    throw new ForbiddenError("Simulated/demo orders cannot be dispatched when ENABLE_DEMO_DATA=false.");
  }
  if (row.fulfilment_method !== "DELIVERY") {
    throw new ConflictError("Collection orders cannot enter rider dispatch.");
  }
  if (row.payment_status !== "PAID") {
    throw new ConflictError("Order payment must be PAID before dispatching a rider.");
  }
  if (row.order_category === "PHARMACY") {
    if (toBool(row.requires_prescription_validation) && !toBool(row.prescription_verified)) {
      throw new ConflictError(
        "Pharmacy order cannot be dispatched until the pharmacist verifies the prescription."
      );
    }
    if (row.status === "AWAITING_PHARMACY_CONFIRMATION" || row.status === "AWAITING_PRESCRIPTION_VERIFICATION") {
      throw new ConflictError("Pharmacy order is still awaiting pharmacist confirmation.");
    }
  }
  const allowedStatuses = options.isEmergencyRescue ? /* @__PURE__ */ new Set(["READY", "READY_FOR_DISPATCH", "OUT_FOR_DELIVERY"]) : /* @__PURE__ */ new Set(["READY", "READY_FOR_DISPATCH"]);
  if (!allowedStatuses.has(row.status)) {
    throw new ConflictError(
      `Order status (${row.status}) must be READY or READY_FOR_DISPATCH before rider assignment.`
    );
  }
  emitStructuredLog("info", "dispatch_order_eligible", {
    tag: "[DISPATCH]",
    message: `[DISPATCH] Order eligible for dispatch (${row.order_number})`,
    orderId: row.id,
    orderNumber: row.order_number,
    orderCategory: row.order_category,
    deliveryStatus: row.status,
    isDemo: toBool(row.is_demo),
    isEmergencyRescue: Boolean(options.isEmergencyRescue)
  });
  return row;
}
async function discoverGeographicCandidates(params) {
  const db = getDb();
  const postGis = await isPostGisEnabled(db);
  const runtimeConfig = getDispatchRuntimeConfig();
  const demoEnabled = isDemoDataEnabled();
  const recentOfferCutoffIso = new Date(Date.now() - 30 * 60 * 1e3).toISOString();
  const nowMs = Date.now();
  const demoFilterClause = !demoEnabled ? "AND rp.is_demo = FALSE" : params.orderIsDemo ? "AND rp.is_demo = TRUE" : getAppEnvironment() !== "test" ? "AND rp.is_demo = FALSE" : "";
  const skipSpatialBox = runtimeConfig.outOfTownTestingEnabled || params.radiusMeters >= 5e6;
  const latDelta = params.radiusMeters / 111e3;
  const lngDelta = params.radiusMeters / (111e3 * Math.max(0.2, Math.cos(params.pickupLat * Math.PI / 180)));
  const selectColumns = `
    rp.id AS rider_id, rp.user_id, rp.full_name, rp.verification_status, rp.availability_status,
    rp.location_permission_granted, rp.is_demo, rp.idle_since_at, rp.declined_offers_count, rp.expired_offers_count,
    rll.latitude, rll.longitude, rll.accuracy_meters, rll.received_at,
    (SELECT COUNT(*)::int FROM delivery_offers do1 WHERE do1.order_id = $1 AND do1.rider_id = rp.id AND do1.status IN ('PENDING', 'ACCEPTED')) AS prior_pending_or_accepted_count,
    (SELECT COUNT(*)::int FROM delivery_offers do_dec WHERE do_dec.order_id = $1 AND do_dec.rider_id = rp.id AND do_dec.status = 'DECLINED') AS prior_declined_count,
    (SELECT COUNT(*)::int FROM delivery_offers do_exp WHERE do_exp.order_id = $1 AND do_exp.rider_id = rp.id AND do_exp.status = 'EXPIRED') AS prior_expired_count,
    (SELECT COUNT(*)::int FROM delivery_offers do2 WHERE do2.rider_id = rp.id AND do2.created_at >= $2) AS recent_offer_count,
    (SELECT COUNT(*)::int FROM delivery_requests dr WHERE dr.rider_id = rp.id AND dr.status IN ('ASSIGNED','PICKED_UP','IN_TRANSIT')) AS active_delivery_count
  `;
  const spatialWhere = skipSpatialBox ? "" : postGis ? `AND (rll.geo_point IS NULL OR ST_DWithin(rll.geo_point, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, $5))` : `AND (rll.latitude IS NULL OR (rll.latitude BETWEEN $3 AND $4 AND rll.longitude BETWEEN $5 AND $6))`;
  const queryParams = skipSpatialBox ? [params.orderId, recentOfferCutoffIso] : postGis ? [params.orderId, recentOfferCutoffIso, params.pickupLng, params.pickupLat, params.radiusMeters] : [
    params.orderId,
    recentOfferCutoffIso,
    params.pickupLat - latDelta,
    params.pickupLat + latDelta,
    params.pickupLng - lngDelta,
    params.pickupLng + lngDelta
  ];
  const rowsRes = await db.query(
    `SELECT ${selectColumns}
     FROM rider_profiles rp
     LEFT JOIN rider_latest_location rll ON rll.rider_id = rp.id
     WHERE rp.verification_status = 'APPROVED'
       ${demoFilterClause}
       ${spatialWhere}`,
    queryParams
  );
  const rawCandidates = [];
  const exclusions = [];
  for (const r of rowsRes.rows) {
    const priorExpiredForOrderCount = toInt(r.prior_expired_count);
    const evalRes = evaluateRiderDispatchEligibility(
      {
        riderId: r.rider_id,
        riderName: r.full_name,
        verificationStatus: r.verification_status,
        availabilityStatus: r.availability_status,
        locationPermissionGranted: toBool(r.location_permission_granted),
        isDemo: toBool(r.is_demo),
        activeDeliveryCount: toInt(r.active_delivery_count),
        latitude: r.latitude !== null ? toNum(r.latitude) : null,
        longitude: r.longitude !== null ? toNum(r.longitude) : null,
        accuracyMeters: r.accuracy_meters !== null ? toNum(r.accuracy_meters) : null,
        receivedAt: r.received_at ? String(r.received_at) : null,
        priorPendingOrAcceptedCount: toInt(r.prior_pending_or_accepted_count),
        priorDeclinedCount: toInt(r.prior_declined_count),
        priorExpiredCount: priorExpiredForOrderCount
      },
      {
        targetLat: params.pickupLat,
        targetLng: params.pickupLng,
        maxRadiusMeters: params.radiusMeters,
        outOfTownTestingEnabled: runtimeConfig.outOfTownTestingEnabled,
        demoDataEnabled: demoEnabled,
        orderIsDemo: params.orderIsDemo,
        excludeRiderId: params.excludeRiderId,
        nowMs
      }
    );
    emitStructuredLog("info", "dispatch_rider_eligibility_evaluated", {
      tag: "[DISPATCH]",
      message: `[DISPATCH] Rider eligibility evaluated (${r.full_name}: ${evalRes.eligible ? "ELIGIBLE" : evalRes.primaryReason})`,
      orderId: params.orderId,
      riderId: r.rider_id,
      userId: r.user_id,
      eligibilityResult: evalRes.eligible ? "ELIGIBLE" : "EXCLUDED",
      exclusionReason: evalRes.primaryReason,
      distanceMeters: evalRes.straightLineMeters,
      outsideDefaultOsogboRadius: evalRes.outsideDefaultOsogboRadius,
      gpsFreshnessSeconds: evalRes.gpsFreshnessSeconds,
      testingModeApplied: evalRes.testingModeApplied,
      priorExpiredForOrderCount
    });
    if (!evalRes.eligible) {
      exclusions.push({
        riderId: r.rider_id,
        riderName: r.full_name,
        reason: evalRes.primaryReason || "Ineligible for dispatch",
        straightLineMeters: evalRes.straightLineMeters
      });
      continue;
    }
    rawCandidates.push({
      riderId: r.rider_id,
      riderName: r.full_name,
      latitude: toNum(r.latitude),
      longitude: toNum(r.longitude),
      accuracyMeters: toNum(r.accuracy_meters),
      receivedAt: String(r.received_at),
      availabilityStatus: r.availability_status,
      idleSinceAt: r.idle_since_at,
      declinedCount: toInt(r.declined_offers_count),
      expiredCount: toInt(r.expired_offers_count),
      priorExpiredForOrderCount,
      recentOffersCount: toInt(r.recent_offer_count),
      straightLineMeters: evalRes.straightLineMeters,
      testingModeApplied: evalRes.testingModeApplied
    });
  }
  return { candidates: rawCandidates, exclusions };
}
async function logDispatchAudit(db, params) {
  await db.execute(
    `INSERT INTO dispatch_audit_events (id, dispatch_cycle_id, order_id, event_type, dispatch_wave, rider_id, details_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, NOW())`,
    [
      crypto16.randomUUID(),
      params.dispatchCycleId,
      params.orderId,
      params.eventType,
      params.dispatchWave ?? null,
      params.riderId ?? null,
      JSON.stringify(params.details)
    ]
  );
}
async function buildPoolMismatchDiagnosticHint(db, orderIsDemo, demoEnabled) {
  if (!demoEnabled) return null;
  const oppositeRes = await db.queryOne(
    `SELECT COUNT(*)::int AS c
     FROM rider_profiles
     WHERE verification_status = 'APPROVED'
       AND availability_status = 'ONLINE'
       AND is_demo = $1`,
    [!orderIsDemo]
  );
  const oppositeCount = toInt(oppositeRes?.c);
  if (oppositeCount === 0) return null;
  if (orderIsDemo) {
    return `Pool mismatch: ${oppositeCount} live APK rider(s) (is_demo=false) are ONLINE, but simulated demo orders (is_demo=true) cannot auto-dispatch to live riders. Switch Target Pool to "Live APK Riders" or dispatch a live order.`;
  }
  return `Pool mismatch: ${oppositeCount} demo rider(s) (is_demo=true) are ONLINE, but live orders (is_demo=false) only dispatch to verified live riders.`;
}
function mapPendingOfferRow(r) {
  const dropoff = resolveOsogboAreaCoordinates(String(r.delivery_area));
  return {
    id: String(r.id),
    orderId: String(r.order_id),
    orderNumber: String(r.order_number),
    orderCategory: String(r.order_category),
    riderId: String(r.rider_id),
    dispatchCycleId: String(r.dispatch_cycle_id),
    dispatchWave: toInt(r.dispatch_wave),
    dispatchSource: r.dispatch_source ? String(r.dispatch_source) : "AUTO_WAVE",
    dispatchedByAdminId: r.dispatched_by_admin_id ? String(r.dispatched_by_admin_id) : null,
    status: String(r.status),
    pickupBusinessName: String(r.pickup_business_name),
    pickupBusinessArea: String(r.pickup_business_area),
    pickupAddress: String(r.pickup_address),
    pickupLat: toNum(r.pickup_lat),
    pickupLng: toNum(r.pickup_lng),
    dropoffArea: String(r.delivery_area),
    dropoffAddress: String(r.delivery_address),
    dropoffLat: dropoff.lat,
    dropoffLng: dropoff.lng,
    estimatedPickupSeconds: toInt(r.estimated_pickup_seconds),
    estimatedPickupDistanceMeters: toInt(r.estimated_pickup_distance_meters),
    estimatedEarningsKobo: toInt(r.estimated_earnings_kobo, 6e4),
    isEmergencyRescue: toBool(r.is_emergency_rescue),
    rankingSummary: String(r.ranking_summary || ""),
    expiresAt: String(r.expires_at),
    createdAt: String(r.created_at),
    respondedAt: r.responded_at ? String(r.responded_at) : null,
    acceptedAt: r.accepted_at ? String(r.accepted_at) : null,
    declinedAt: r.declined_at ? String(r.declined_at) : null
  };
}
async function runWithDispatchConstraintRecovery(fn) {
  try {
    return await fn();
  } catch (err) {
    const pgDetails = extractPgErrorDetails(err);
    const pgCode = pgDetails.code;
    const isRecoverableNotNull = pgCode === "23502" && isDispatchTargetTable(pgDetails.table) && !isCanonicalDispatchRequiredColumn(pgDetails.table, pgDetails.column);
    const isRecoverableCheck = pgCode === "23514" && isDispatchTargetTable(pgDetails.table);
    const isRecoverableTrunc = pgCode === "22001" && isDispatchTargetTable(pgDetails.table);
    if (isRecoverableNotNull || isRecoverableCheck || isRecoverableTrunc) {
      await reconcileDispatchTableConstraints();
      return fn();
    }
    throw err;
  }
}
async function persistDeliveryOfferTx(tx, params) {
  if (!params.dispatchCycleId || !params.order.id || !params.riderId) {
    throw new Error("Offer persistence requires dispatchCycleId, orderId, and riderId.");
  }
  if (!Number.isFinite(params.dispatchWave) || params.dispatchWave < 1) {
    throw new Error(`Invalid dispatchWave (${params.dispatchWave}) for offer persistence.`);
  }
  if (!Number.isFinite(params.estimatedEarningsKobo) || params.estimatedEarningsKobo < 0) {
    throw new Error(`Invalid estimatedEarningsKobo (${params.estimatedEarningsKobo}) for offer persistence.`);
  }
  const offerId = crypto16.randomUUID();
  const insertSql = `INSERT INTO delivery_offers (
       id, dispatch_cycle_id, order_id, rider_id, dispatch_wave, dispatch_source, dispatched_by_admin_id,
       status, estimated_pickup_seconds, estimated_pickup_distance_meters, estimated_earnings_kobo,
       is_emergency_rescue, ranking_summary, idempotency_key, created_at, expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', $8, $9, $10, $11, $12, $13, $14, $15)${params.onConflictDoNothing ? "\n     ON CONFLICT DO NOTHING" : ""}`;
  const insertRes = await tx.execute(insertSql, [
    offerId,
    params.dispatchCycleId,
    params.order.id,
    params.riderId,
    params.dispatchWave,
    params.dispatchSource,
    params.dispatchedByAdminId,
    params.estimatedPickupSeconds,
    params.estimatedPickupDistanceMeters,
    params.estimatedEarningsKobo,
    params.isEmergencyRescue,
    params.rankingSummary,
    params.idempotencyKey,
    params.nowIso,
    params.expiresAtIso
  ]);
  if (insertRes.rowCount === 0) {
    if (params.onConflictDoNothing) {
      return { inserted: false, offer: null };
    }
    throw new ConflictError("Failed to persist delivery offer in database (0 rows inserted).");
  }
  await tx.execute(
    `UPDATE rider_profiles
     SET operational_state = CASE WHEN availability_status = 'ONLINE' THEN 'OFFER_RECEIVED' ELSE operational_state END,
         updated_at = $1
     WHERE id = $2`,
    [params.nowIso, params.riderId]
  );
  await logDispatchAudit(tx, {
    dispatchCycleId: params.dispatchCycleId,
    orderId: params.order.id,
    eventType: params.auditEventType,
    dispatchWave: params.dispatchWave,
    riderId: params.riderId,
    details: {
      dispatchAttemptId: params.dispatchAttemptId,
      dispatchSource: params.dispatchSource,
      dispatchedByAdminId: params.dispatchedByAdminId,
      offerId,
      ...params.auditDetails
    }
  });
  return {
    inserted: true,
    offer: {
      id: offerId,
      orderId: params.order.id,
      orderNumber: params.order.order_number,
      orderCategory: params.order.order_category,
      riderId: params.riderId,
      dispatchCycleId: params.dispatchCycleId,
      dispatchWave: params.dispatchWave,
      dispatchSource: params.dispatchSource,
      dispatchedByAdminId: params.dispatchedByAdminId,
      status: "PENDING",
      pickupBusinessName: params.order.business_name,
      pickupBusinessArea: params.order.business_area,
      pickupAddress: params.order.business_address,
      pickupLat: toNum(params.order.business_lat),
      pickupLng: toNum(params.order.business_lng),
      dropoffArea: params.order.delivery_area,
      dropoffAddress: params.order.delivery_address,
      dropoffLat: params.dropoff.lat,
      dropoffLng: params.dropoff.lng,
      estimatedPickupSeconds: params.estimatedPickupSeconds,
      estimatedPickupDistanceMeters: params.estimatedPickupDistanceMeters,
      estimatedEarningsKobo: params.estimatedEarningsKobo,
      isEmergencyRescue: params.isEmergencyRescue,
      rankingSummary: params.rankingSummary,
      expiresAt: params.expiresAtIso,
      createdAt: params.nowIso,
      respondedAt: null,
      acceptedAt: null,
      declinedAt: null
    }
  };
}
async function dispatchOrderWaveDetailed(orderId, options = {}) {
  const dispatchAttemptId = crypto16.randomUUID();
  const cfg = options.config ?? getConfiguredDispatchConfig();
  const runtimeConfig = getDispatchRuntimeConfig();
  const demoEnabled = isDemoDataEnabled();
  const dispatchSource = options.dispatchSource ?? (options.isEmergencyRescue ? "EMERGENCY_RESCUE" : "AUTO_WAVE");
  const db = getDb();
  emitStructuredLog("info", "dispatch_request_received", {
    tag: "[DISPATCH]",
    message: `[DISPATCH] Dispatch request received (${dispatchSource})`,
    dispatchAttemptId,
    orderId,
    dispatchSource,
    forceWave: options.forceWave ?? null,
    isEmergencyRescue: Boolean(options.isEmergencyRescue),
    outOfTownTestingEnabled: runtimeConfig.outOfTownTestingEnabled,
    maxRadiusKm: runtimeConfig.maxRadiusKm
  });
  const order = await loadEligibleOrderForDispatch(db, orderId, {
    isEmergencyRescue: options.isEmergencyRescue
  });
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const preCheck = await withTransaction(async (tx) => {
    const existingDelivery = await tx.queryOne(
      "SELECT id, rider_id, status FROM delivery_requests WHERE order_id = $1",
      [orderId]
    );
    if (existingDelivery && existingDelivery.rider_id && !options.isEmergencyRescue && existingDelivery.status !== "ISSUE_REPORTED") {
      throw new ConflictError("Order already has an assigned rider.");
    }
    const activePending = await tx.queryOne(
      `SELECT COUNT(*)::int AS c FROM delivery_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()`,
      [orderId]
    );
    const activePendingCount = toInt(activePending?.c);
    if (activePendingCount > 0 && !options.forceWave && !options.isEmergencyRescue) {
      return { skipDuplicate: true, activePendingCount, existingCycleId: null };
    }
    const cycle = await tx.queryOne("SELECT id, current_wave, status, is_emergency_rescue, started_at FROM dispatch_cycles WHERE order_id = $1 LIMIT 1", [
      orderId
    ]);
    const targetWave2 = options.forceWave ?? (cycle ? Math.min(4, toInt(cycle.current_wave) + 1) : 1);
    const waveIdx2 = Math.max(0, Math.min(3, targetWave2 - 1));
    const initialRadius2 = options.isEmergencyRescue ? cfg.waveRadiiMeters[Math.min(3, waveIdx2 + 1)] : cfg.waveRadiiMeters[waveIdx2];
    return {
      skipDuplicate: false,
      activePendingCount,
      existingCycleId: cycle?.id ?? null,
      targetWave: targetWave2,
      waveIdx: waveIdx2,
      initialRadius: initialRadius2
    };
  });
  if (preCheck.skipDuplicate) {
    emitStructuredLog("info", "dispatch_duplicate_skipped", {
      tag: "[DISPATCH]",
      message: `[DISPATCH] Duplicate dispatch attempt skipped \u2014 ${preCheck.activePendingCount} active PENDING offer(s) already exist`,
      dispatchAttemptId,
      orderId,
      orderNumber: order.order_number,
      activePendingCount: preCheck.activePendingCount
    });
    const cycleRecord2 = await getDispatchCycleByOrderId(orderId);
    return {
      dispatchAttemptId,
      orderId,
      orderNumber: order.order_number,
      outcome: "DUPLICATE_SKIPPED_EXISTING_OFFER",
      dispatched: false,
      offersCreatedCount: 0,
      offersCreated: [],
      activePendingOffersCount: preCheck.activePendingCount,
      dispatchSource,
      realtimePublishedCount: 0,
      realtimeFailedCount: 0,
      warnings: [`${preCheck.activePendingCount} active PENDING offer(s) already exist for this order; duplicate dispatch skipped.`],
      failureReason: null,
      cycle: cycleRecord2
    };
  }
  const { existingCycleId, targetWave, waveIdx, initialRadius } = preCheck;
  const orderIsDemo = toBool(order.is_demo);
  emitStructuredLog("info", "dispatch_process_started", {
    tag: "[DISPATCH]",
    message: `[DISPATCH] Dispatch process started (Wave ${targetWave}, source=${dispatchSource})`,
    dispatchAttemptId,
    orderId,
    orderNumber: order.order_number,
    dispatchCycleId: existingCycleId,
    dispatchWave: targetWave,
    dispatchSource,
    initialRadiusMeters: initialRadius,
    testingModeActive: runtimeConfig.testingModeActive,
    outOfTownTestingEnabled: runtimeConfig.outOfTownTestingEnabled
  });
  let chosenRadius = initialRadius;
  let geoResult = await discoverGeographicCandidates({
    orderId,
    orderIsDemo,
    pickupLat: toNum(order.business_lat),
    pickupLng: toNum(order.business_lng),
    radiusMeters: chosenRadius,
    excludeRiderId: options.excludeRiderId
  });
  if (geoResult.candidates.length === 0) {
    for (const expandedRadius of cfg.waveRadiiMeters) {
      if (expandedRadius <= chosenRadius) continue;
      chosenRadius = expandedRadius;
      geoResult = await discoverGeographicCandidates({
        orderId,
        orderIsDemo,
        pickupLat: toNum(order.business_lat),
        pickupLng: toNum(order.business_lng),
        radiusMeters: chosenRadius,
        excludeRiderId: options.excludeRiderId
      });
      if (geoResult.candidates.length > 0) break;
    }
  }
  emitStructuredLog("info", "dispatch_candidates_identified", {
    tag: "[DISPATCH]",
    message: `[DISPATCH] Eligible rider candidates identified (${geoResult.candidates.length} eligible, ${geoResult.exclusions.length} excluded)`,
    dispatchAttemptId,
    orderId,
    dispatchCycleId: existingCycleId,
    dispatchWave: targetWave,
    chosenRadiusMeters: chosenRadius,
    eligibleCount: geoResult.candidates.length,
    excludedCount: geoResult.exclusions.length
  });
  const etaMatrix = await estimatePickupEtaMatrix(
    geoResult.candidates.map((c) => ({
      riderId: c.riderId,
      latitude: c.latitude,
      longitude: c.longitude
    })),
    toNum(order.business_lat),
    toNum(order.business_lng)
  );
  const scoredCandidates = geoResult.candidates.map((c) => {
    const route = etaMatrix.get(c.riderId);
    const etaMinutes = route.durationSeconds / 60;
    const pickupEtaCost = Math.round(etaMinutes * cfg.weights.pickupEtaPerMinute * 10) / 10;
    const workloadPenalty = 0;
    const reliabilityPenalty = Math.round((c.declinedCount * cfg.weights.reliabilityDeclinePenalty + c.expiredCount * 3) * 10) / 10;
    const recentOfferPenalty = Math.round(c.recentOffersCount * cfg.weights.recentOfferPenalty * 10) / 10;
    const idleMinutes = c.idleSinceAt ? Math.max(0, (nowMs - Date.parse(c.idleSinceAt)) / 6e4) : 0;
    const idleTimeFairnessBonus = Math.round(Math.min(cfg.weights.maxIdleFairnessBonus, idleMinutes * cfg.weights.idleFairnessBonusPerMinute) * 10) / 10;
    const candidateScore = Math.round((pickupEtaCost + workloadPenalty + reliabilityPenalty + recentOfferPenalty - idleTimeFairnessBonus) * 10) / 10;
    return {
      riderId: c.riderId,
      riderName: c.riderName,
      straightLineMeters: c.straightLineMeters,
      roadEtaSeconds: route.durationSeconds,
      roadDistanceMeters: route.distanceMeters,
      routingProvider: route.provider,
      usedFallback: route.usedFallback,
      pickupEtaCost,
      workloadPenalty,
      reliabilityPenalty,
      recentOfferPenalty,
      idleTimeFairnessBonus,
      candidateScore,
      eligible: true
    };
  });
  const priorExpiredMap = new Map(geoResult.candidates.map((c) => [c.riderId, c.priorExpiredForOrderCount]));
  scoredCandidates.sort((a, b) => {
    const aHasPriorExpired = (priorExpiredMap.get(a.riderId) ?? 0) > 0 ? 1 : 0;
    const bHasPriorExpired = (priorExpiredMap.get(b.riderId) ?? 0) > 0 ? 1 : 0;
    if (aHasPriorExpired !== bHasPriorExpired) return aHasPriorExpired - bHasPriorExpired;
    return a.candidateScore - b.candidateScore;
  });
  const excludedDebug = geoResult.exclusions.map((ex) => ({
    riderId: ex.riderId,
    riderName: ex.riderName,
    straightLineMeters: ex.straightLineMeters,
    roadEtaSeconds: 0,
    roadDistanceMeters: 0,
    routingProvider: "OSOGBO_FALLBACK",
    usedFallback: false,
    pickupEtaCost: 0,
    workloadPenalty: 0,
    reliabilityPenalty: 0,
    recentOfferPenalty: 0,
    idleTimeFairnessBonus: 0,
    candidateScore: Number.MAX_SAFE_INTEGER,
    eligible: false,
    exclusionReason: ex.reason
  }));
  const fullSnapshot = [...scoredCandidates, ...excludedDebug];
  const maxOffers = options.isEmergencyRescue ? 3 : cfg.waveMaxOffers[waveIdx];
  const selected = scoredCandidates.slice(0, maxOffers);
  const windowSec = cfg.waveResponseWindowSeconds[waveIdx];
  const expiresAtIso = new Date(nowMs + windowSec * 1e3).toISOString();
  const earningsKobo = computeRiderEarningsKobo(toInt(order.delivery_fee_kobo), Boolean(options.isEmergencyRescue));
  const dropoff = resolveOsogboAreaCoordinates(order.delivery_area);
  const poolHint = selected.length === 0 ? await buildPoolMismatchDiagnosticHint(db, orderIsDemo, demoEnabled) : null;
  let txOutcome;
  try {
    txOutcome = await runWithDispatchConstraintRecovery(
      () => withTransaction(async (tx) => {
        const lockedOrder = await tx.queryOne(
          "SELECT id, status FROM orders WHERE id = $1 FOR UPDATE",
          [orderId]
        );
        if (!lockedOrder) {
          throw new NotFoundError("Order not found for dispatch.");
        }
        const lockedDelivery = await tx.queryOne(
          "SELECT id, rider_id, status FROM delivery_requests WHERE order_id = $1 FOR UPDATE",
          [orderId]
        );
        if (lockedDelivery && lockedDelivery.rider_id && !options.isEmergencyRescue && lockedDelivery.status !== "ISSUE_REPORTED") {
          throw new ConflictError("Order already has an assigned rider.");
        }
        const concurrentPending = await tx.queryOne(
          `SELECT COUNT(*)::int AS c FROM delivery_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()`,
          [orderId]
        );
        const concurrentPendingCount = toInt(concurrentPending?.c);
        if (concurrentPendingCount > 0 && !options.forceWave && !options.isEmergencyRescue) {
          const existingCycle = await tx.queryOne(
            "SELECT id FROM dispatch_cycles WHERE order_id = $1 LIMIT 1",
            [orderId]
          );
          return {
            skippedDuplicate: true,
            cycleId: existingCycle?.id ?? existingCycleId ?? "",
            escalatedReason: null,
            persistedOffers: [],
            activePendingCount: concurrentPendingCount
          };
        }
        let lockedCycle = await tx.queryOne(
          "SELECT id, current_wave FROM dispatch_cycles WHERE order_id = $1 FOR UPDATE",
          [orderId]
        );
        if (!lockedCycle) {
          const newCycleId = crypto16.randomUUID();
          await tx.execute(
            `INSERT INTO dispatch_cycles (
               id, order_id, current_wave, current_radius_meters, status, is_emergency_rescue, is_demo,
               next_wave_at, started_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
             ON CONFLICT (order_id) DO NOTHING`,
            [
              newCycleId,
              orderId,
              targetWave,
              chosenRadius,
              options.isEmergencyRescue ? "EMERGENCY_RESCUE" : "SEARCHING",
              Boolean(options.isEmergencyRescue),
              orderIsDemo,
              expiresAtIso,
              nowIso
            ]
          );
          lockedCycle = await tx.queryOne(
            "SELECT id, current_wave FROM dispatch_cycles WHERE order_id = $1 FOR UPDATE",
            [orderId]
          );
        }
        const activeCycleId = lockedCycle.id;
        const persistedOffers = [];
        const liveExclusions = [...excludedDebug];
        if (selected.length > 0) {
          emitStructuredLog("info", "dispatch_persistence_started", {
            tag: "[DISPATCH]",
            message: `[DISPATCH] Delivery offer persistence started (${selected.length} candidate(s))`,
            dispatchAttemptId,
            orderId,
            dispatchCycleId: activeCycleId,
            dispatchWave: targetWave,
            dispatchSource
          });
          for (const candidate of selected) {
            const lockedRider = await tx.queryOne(
              `SELECT id, user_id, verification_status, availability_status
               FROM rider_profiles WHERE id = $1 FOR UPDATE`,
              [candidate.riderId]
            );
            if (!lockedRider || lockedRider.verification_status !== "APPROVED" || lockedRider.availability_status !== "ONLINE") {
              liveExclusions.push({
                ...candidate,
                eligible: false,
                candidateScore: Number.MAX_SAFE_INTEGER,
                exclusionReason: `State changed before lock (${lockedRider?.availability_status ?? "MISSING"})`
              });
              continue;
            }
            const busyCheck = await tx.queryOne(
              `SELECT COUNT(*)::int AS c FROM delivery_requests
               WHERE rider_id = $1 AND status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')`,
              [candidate.riderId]
            );
            if (toInt(busyCheck?.c) > 0) {
              liveExclusions.push({
                ...candidate,
                eligible: false,
                candidateScore: Number.MAX_SAFE_INTEGER,
                exclusionReason: "Rider claimed another delivery before dispatch commit"
              });
              continue;
            }
            const existingRiderPending = await tx.queryOne(
              `SELECT id FROM delivery_offers
               WHERE order_id = $1 AND rider_id = $2 AND status = 'PENDING' LIMIT 1`,
              [orderId, candidate.riderId]
            );
            if (existingRiderPending) {
              continue;
            }
            emitStructuredLog("info", "dispatch_rider_selected", {
              tag: "[DISPATCH]",
              message: `[DISPATCH] Rider selected (${candidate.riderName})`,
              dispatchAttemptId,
              orderId,
              dispatchCycleId: activeCycleId,
              riderId: candidate.riderId,
              userId: lockedRider.user_id,
              dispatchWave: targetWave,
              dispatchSource,
              distanceMeters: candidate.straightLineMeters,
              appliedRadiusMeters: chosenRadius,
              roadEtaSeconds: candidate.roadEtaSeconds,
              score: candidate.candidateScore
            });
            const priorCountRow = await tx.queryOne(
              `SELECT COUNT(*)::int AS c FROM delivery_offers WHERE dispatch_cycle_id = $1 AND dispatch_wave = $2 AND rider_id = $3`,
              [activeCycleId, targetWave, candidate.riderId]
            );
            const attemptSeq = toInt(priorCountRow?.c) + 1;
            const idempotencyKey = `offer:${activeCycleId}:w${targetWave}:a${attemptSeq}:${candidate.riderId}`;
            const rankingSummary = `Wave ${targetWave} \xB7 Road ETA ${Math.round(candidate.roadEtaSeconds / 60)}m (${candidate.routingProvider}) \xB7 Score ${candidate.candidateScore}`;
            const persisted = await persistDeliveryOfferTx(tx, {
              dispatchAttemptId,
              dispatchCycleId: activeCycleId,
              order,
              dropoff,
              riderId: candidate.riderId,
              dispatchWave: targetWave,
              dispatchSource,
              dispatchedByAdminId: options.dispatchedByAdminId ?? null,
              estimatedPickupSeconds: candidate.roadEtaSeconds,
              estimatedPickupDistanceMeters: candidate.roadDistanceMeters,
              estimatedEarningsKobo: earningsKobo,
              isEmergencyRescue: Boolean(options.isEmergencyRescue),
              rankingSummary,
              idempotencyKey,
              nowIso,
              expiresAtIso,
              onConflictDoNothing: true,
              auditEventType: "OFFER_SENT",
              auditDetails: {
                roadEtaSeconds: candidate.roadEtaSeconds,
                straightLineMeters: candidate.straightLineMeters,
                score: candidate.candidateScore,
                usedFallback: candidate.usedFallback
              }
            });
            if (!persisted.inserted) {
              emitStructuredLog("warn", "dispatch_offer_persist_skipped", {
                tag: "[DISPATCH]",
                message: `[DISPATCH] Delivery offer database insert affected 0 rows (skipped broadcast)`,
                dispatchAttemptId,
                orderId,
                dispatchCycleId: activeCycleId,
                riderId: candidate.riderId,
                idempotencyKey
              });
              continue;
            }
            persistedOffers.push({
              userId: lockedRider.user_id,
              offer: persisted.offer
            });
          }
        }
        if (persistedOffers.length === 0) {
          const rejectionSummary = liveExclusions.map((ex) => `${ex.riderName}: ${ex.exclusionReason || "Ineligible"}`).slice(0, 3).join("; ");
          const escalatedReason = poolHint || (rejectionSummary ? `0 eligible riders matched (${rejectionSummary}).` : runtimeConfig.testingModeActive ? "No eligible approved online riders with fresh GPS found." : `No eligible approved online riders within ${Math.round(chosenRadius / 1e3)}km search radius; escalated to Operations.`);
          await tx.execute(
            `UPDATE dispatch_cycles
             SET current_wave = $1,
                 current_radius_meters = $2,
                 status = 'ESCALATED_TO_OPS',
                 next_wave_at = $3,
                 escalation_reason = $4,
                 candidates_snapshot_json = $5::jsonb,
                 updated_at = $6
             WHERE id = $7`,
            [
              4,
              chosenRadius,
              new Date(nowMs + 3e4).toISOString(),
              escalatedReason,
              JSON.stringify(fullSnapshot),
              nowIso,
              activeCycleId
            ]
          );
          await logDispatchAudit(tx, {
            dispatchCycleId: activeCycleId,
            orderId,
            eventType: "DISPATCH_ESCALATED_NO_RIDERS",
            dispatchWave: targetWave,
            details: {
              dispatchAttemptId,
              chosenRadius,
              exclusionsCount: liveExclusions.length,
              escalatedReason
            }
          });
          const activeRow2 = await tx.queryOne(
            `SELECT COUNT(*)::int AS c FROM delivery_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()`,
            [orderId]
          );
          return {
            skippedDuplicate: false,
            cycleId: activeCycleId,
            escalatedReason,
            persistedOffers: [],
            activePendingCount: toInt(activeRow2?.c)
          };
        }
        const nextStatus = options.isEmergencyRescue ? "EMERGENCY_RESCUE" : "SEARCHING";
        await tx.execute(
          `UPDATE dispatch_cycles
           SET current_wave = $1,
               current_radius_meters = $2,
               status = $3,
               is_emergency_rescue = $4,
               next_wave_at = $5,
               escalation_reason = $6,
               candidates_snapshot_json = $7::jsonb,
               updated_at = $8
           WHERE id = $9`,
          [
            targetWave,
            chosenRadius,
            nextStatus,
            Boolean(options.isEmergencyRescue),
            expiresAtIso,
            targetWave >= 4 ? "Wave 4 expanded search with Ops alert active." : null,
            JSON.stringify(fullSnapshot),
            nowIso,
            activeCycleId
          ]
        );
        const activeRow = await tx.queryOne(
          `SELECT COUNT(*)::int AS c FROM delivery_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()`,
          [orderId]
        );
        return {
          skippedDuplicate: false,
          cycleId: activeCycleId,
          escalatedReason: null,
          persistedOffers,
          activePendingCount: toInt(activeRow?.c)
        };
      })
    );
  } catch (err) {
    const pg = extractPgErrorDetails(err);
    emitStructuredLog("error", "dispatch_offer_persistence_failed", {
      tag: "[DISPATCH]",
      message: `[DISPATCH] Delivery offer persistence failed (${pg.code ? `PG_${pg.code}` : "ERROR"}): ${err instanceof Error ? err.message : String(err)}`,
      dispatchAttemptId,
      orderId,
      orderNumber: order.order_number,
      dispatchCycleId: existingCycleId,
      dispatchWave: targetWave,
      dispatchSource,
      ...pg.code ? { dbCode: pg.code } : {},
      ...pg.constraint ? { constraint: pg.constraint } : {},
      ...pg.table ? { table: pg.table } : {},
      ...pg.column ? { column: pg.column } : {}
    });
    throw err;
  }
  if (txOutcome.skippedDuplicate) {
    emitStructuredLog("info", "dispatch_duplicate_skipped", {
      tag: "[DISPATCH]",
      message: `[DISPATCH] Concurrent duplicate dispatch attempt skipped after lock`,
      dispatchAttemptId,
      orderId,
      orderNumber: order.order_number,
      activePendingCount: txOutcome.activePendingCount
    });
    const cycleRecord2 = await getDispatchCycleByOrderId(orderId);
    return {
      dispatchAttemptId,
      orderId,
      orderNumber: order.order_number,
      outcome: "DUPLICATE_SKIPPED_EXISTING_OFFER",
      dispatched: false,
      offersCreatedCount: 0,
      offersCreated: [],
      activePendingOffersCount: txOutcome.activePendingCount,
      dispatchSource,
      realtimePublishedCount: 0,
      realtimeFailedCount: 0,
      warnings: [`${txOutcome.activePendingCount} active PENDING offer(s) already exist for this order.`],
      failureReason: null,
      cycle: cycleRecord2
    };
  }
  let realtimePublishedCount = 0;
  let realtimeFailedCount = 0;
  const warnings = [];
  if (txOutcome.persistedOffers.length === 0) {
    emitStructuredLog("warn", "dispatch_no_eligible_riders", {
      tag: "[DISPATCH]",
      message: `[DISPATCH] No eligible riders found (${txOutcome.escalatedReason})`,
      dispatchAttemptId,
      orderId,
      orderNumber: order.order_number,
      dispatchCycleId: txOutcome.cycleId,
      dispatchWave: targetWave,
      chosenRadiusMeters: chosenRadius,
      excludedCount: excludedDebug.length,
      reason: txOutcome.escalatedReason
    });
    await publishRealtimeEvent("ops:dispatch", "dispatch:escalated", {
      orderId,
      orderNumber: order.order_number,
      businessName: order.business_name,
      reason: txOutcome.escalatedReason
    }).catch(() => false);
    await flushRealtimeBroadcasts();
    const cycleRecord2 = await getDispatchCycleByOrderId(orderId);
    return {
      dispatchAttemptId,
      orderId,
      orderNumber: order.order_number,
      outcome: "ESCALATED_NO_ELIGIBLE_RIDERS",
      dispatched: false,
      offersCreatedCount: 0,
      offersCreated: [],
      activePendingOffersCount: txOutcome.activePendingCount,
      dispatchSource,
      realtimePublishedCount: 0,
      realtimeFailedCount: 0,
      warnings: txOutcome.escalatedReason ? [txOutcome.escalatedReason] : [],
      failureReason: txOutcome.escalatedReason ?? "No eligible riders available for dispatch.",
      cycle: cycleRecord2
    };
  }
  for (const { offer, userId } of txOutcome.persistedOffers) {
    emitStructuredLog("info", "dispatch_offer_created", {
      tag: "[DISPATCH]",
      message: `[DISPATCH] Delivery offer successfully persisted (${offer.id})`,
      dispatchAttemptId,
      orderId,
      orderNumber: order.order_number,
      dispatchCycleId: txOutcome.cycleId,
      riderId: offer.riderId,
      userId,
      offerId: offer.id,
      dispatchWave: offer.dispatchWave,
      dispatchSource: offer.dispatchSource,
      expiresAt: offer.expiresAt
    });
  }
  emitStructuredLog("info", "dispatch_realtime_publication_started", {
    tag: "[DISPATCH]",
    message: `[DISPATCH] Realtime event publication started for ${txOutcome.persistedOffers.length} offer(s)`,
    dispatchAttemptId,
    orderId,
    dispatchCycleId: txOutcome.cycleId
  });
  const riderPublishes = txOutcome.persistedOffers.map(async ({ offer, userId }) => {
    await createNotificationSafe({
      userId,
      title: options.isEmergencyRescue ? `URGENT Rescue Offer: ${order.order_number}` : `New Delivery Offer: ${order.order_number}`,
      message: `Pickup at ${order.business_name} (${Math.ceil(offer.estimatedPickupSeconds / 60)} min ride) -> ${order.delivery_area}`,
      category: "ORDER"
    });
    return publishRealtimeEvent(`rider:${offer.riderId}`, "offer:received", {
      offer,
      dispatchAttemptId
    });
  });
  const opsPublish = publishRealtimeEvent("ops:dispatch", "dispatch:wave_sent", {
    orderId,
    orderNumber: order.order_number,
    wave: targetWave,
    radiusMeters: chosenRadius,
    offersSent: txOutcome.persistedOffers.length,
    isEmergencyRescue: Boolean(options.isEmergencyRescue)
  });
  const settledRiderPublishes = await Promise.allSettled(riderPublishes);
  await Promise.allSettled([opsPublish]);
  await flushRealtimeBroadcasts();
  for (const res of settledRiderPublishes) {
    if (res.status === "fulfilled" && res.value) {
      realtimePublishedCount += 1;
    } else {
      realtimeFailedCount += 1;
    }
  }
  if (realtimeFailedCount > 0) {
    const warnMsg = `Realtime push failed for ${realtimeFailedCount} rider(s); offer(s) remain persisted in DB for HTTP polling recovery.`;
    warnings.push(warnMsg);
    emitStructuredLog("warn", "dispatch_realtime_publication_partial_failure", {
      tag: "[DISPATCH]",
      message: `[DISPATCH] ${warnMsg}`,
      dispatchAttemptId,
      orderId,
      realtimePublishedCount,
      realtimeFailedCount
    });
  } else {
    emitStructuredLog("info", "dispatch_realtime_publication_completed", {
      tag: "[DISPATCH]",
      message: `[DISPATCH] Realtime event publication completed (${realtimePublishedCount} rider(s))`,
      dispatchAttemptId,
      orderId,
      realtimePublishedCount
    });
  }
  const cycleRecord = await getDispatchCycleByOrderId(orderId);
  const createdOffers = txOutcome.persistedOffers.map((p) => p.offer);
  return {
    dispatchAttemptId,
    orderId,
    orderNumber: order.order_number,
    outcome: "OFFERS_PERSISTED",
    dispatched: true,
    offersCreatedCount: createdOffers.length,
    offersCreated: createdOffers,
    activePendingOffersCount: txOutcome.activePendingCount,
    dispatchSource,
    realtimePublishedCount,
    realtimeFailedCount,
    warnings,
    failureReason: null,
    cycle: cycleRecord
  };
}
async function dispatchOrderWave(orderId, options = {}) {
  const result = await dispatchOrderWaveDetailed(orderId, options);
  return result.cycle;
}
async function manualDispatchOrderToRider(params) {
  const dispatchAttemptId = crypto16.randomUUID();
  const db = getDb();
  const runtimeConfig = getDispatchRuntimeConfig();
  const demoEnabled = isDemoDataEnabled();
  const maxRadiusMeters = Math.round(runtimeConfig.maxRadiusKm * 1e3);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expirySeconds = Math.max(30, Math.min(300, params.expirySeconds ?? 90));
  const expiresAtIso = new Date(nowMs + expirySeconds * 1e3).toISOString();
  emitStructuredLog("info", "dispatch_manual_request_received", {
    tag: "[DISPATCH]",
    message: `[DISPATCH] Admin manual dispatch request received`,
    dispatchAttemptId,
    orderId: params.orderId,
    riderId: params.riderId,
    adminUserId: params.adminActor.id,
    replacePendingOffers: Boolean(params.replacePendingOffers),
    allowDeclineOverride: Boolean(params.allowDeclineOverride),
    outOfTownTestingEnabled: runtimeConfig.outOfTownTestingEnabled,
    maxRadiusKm: runtimeConfig.maxRadiusKm
  });
  const order = await loadEligibleOrderForDispatch(db, params.orderId);
  const orderIsDemo = toBool(order.is_demo);
  const riderPre = await db.queryOne(
    `SELECT rp.id, rp.user_id, rp.full_name, rp.verification_status, rp.availability_status,
            rp.location_permission_granted, rp.is_demo,
            rll.latitude, rll.longitude, rll.accuracy_meters, rll.received_at,
            (SELECT COUNT(*)::int FROM delivery_requests dr WHERE dr.rider_id = rp.id AND dr.status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')) AS active_delivery_count,
            (SELECT COUNT(*)::int FROM delivery_offers df WHERE df.order_id = $1 AND df.rider_id = rp.id AND df.status = 'DECLINED') AS prior_declined_count
     FROM rider_profiles rp
     LEFT JOIN rider_latest_location rll ON rll.rider_id = rp.id
     WHERE rp.id = $2
     LIMIT 1`,
    [params.orderId, params.riderId]
  );
  if (!riderPre) {
    emitStructuredLog("warn", "dispatch_manual_rider_not_found", {
      tag: "[DISPATCH]",
      message: `[DISPATCH] Manual dispatch rejected \u2014 target rider not found`,
      dispatchAttemptId,
      orderId: params.orderId,
      riderId: params.riderId
    });
    throw new NotFoundError("Target rider profile not found.");
  }
  const evalPre = evaluateRiderDispatchEligibility(
    {
      riderId: riderPre.id,
      riderName: riderPre.full_name,
      verificationStatus: riderPre.verification_status,
      availabilityStatus: riderPre.availability_status,
      locationPermissionGranted: toBool(riderPre.location_permission_granted),
      isDemo: toBool(riderPre.is_demo),
      activeDeliveryCount: toInt(riderPre.active_delivery_count),
      latitude: riderPre.latitude !== null ? toNum(riderPre.latitude) : null,
      longitude: riderPre.longitude !== null ? toNum(riderPre.longitude) : null,
      accuracyMeters: riderPre.accuracy_meters !== null ? toNum(riderPre.accuracy_meters) : null,
      receivedAt: riderPre.received_at ? String(riderPre.received_at) : null,
      priorDeclinedCount: params.allowDeclineOverride ? 0 : toInt(riderPre.prior_declined_count)
    },
    {
      targetLat: toNum(order.business_lat),
      targetLng: toNum(order.business_lng),
      maxRadiusMeters,
      outOfTownTestingEnabled: runtimeConfig.outOfTownTestingEnabled,
      demoDataEnabled: demoEnabled,
      orderIsDemo,
      nowMs
    }
  );
  emitStructuredLog(evalPre.eligible ? "info" : "warn", "dispatch_manual_rider_evaluated", {
    tag: "[DISPATCH]",
    message: `[DISPATCH] Manual rider eligibility evaluated (${riderPre.full_name}: ${evalPre.eligible ? "ELIGIBLE" : evalPre.primaryReason})`,
    dispatchAttemptId,
    orderId: params.orderId,
    orderNumber: order.order_number,
    riderId: riderPre.id,
    userId: riderPre.user_id,
    eligible: evalPre.eligible,
    reasons: evalPre.reasons,
    distanceMeters: evalPre.straightLineMeters,
    appliedRadiusMeters: maxRadiusMeters,
    outOfTownTestingEnabled: runtimeConfig.outOfTownTestingEnabled,
    testingModeApplied: evalPre.testingModeApplied
  });
  if (!evalPre.eligible) {
    throw new ConflictError(
      `Cannot dispatch ${order.order_number} to ${riderPre.full_name}: ${evalPre.reasons.join("; ")}.`
    );
  }
  const etaMatrix = await estimatePickupEtaMatrix(
    [
      {
        riderId: riderPre.id,
        latitude: toNum(riderPre.latitude),
        longitude: toNum(riderPre.longitude)
      }
    ],
    toNum(order.business_lat),
    toNum(order.business_lng)
  );
  const route = etaMatrix.get(riderPre.id);
  const earningsKobo = computeRiderEarningsKobo(toInt(order.delivery_fee_kobo), false);
  const dropoff = resolveOsogboAreaCoordinates(order.delivery_area);
  emitStructuredLog("info", "dispatch_manual_persistence_started", {
    tag: "[DISPATCH]",
    message: `[DISPATCH] Manual delivery offer persistence started (${order.order_number} -> ${riderPre.full_name})`,
    dispatchAttemptId,
    orderId: params.orderId,
    riderId: params.riderId
  });
  let txResult;
  try {
    txResult = await runWithDispatchConstraintRecovery(
      () => withTransaction(async (tx) => {
        const lockedOrder = await tx.queryOne(
          "SELECT id, status, payment_status FROM orders WHERE id = $1 FOR UPDATE",
          [params.orderId]
        );
        if (!lockedOrder) throw new NotFoundError("Order not found for dispatch.");
        if (lockedOrder.payment_status !== "PAID") {
          throw new ConflictError("Order payment must be PAID before dispatching a rider.");
        }
        if (lockedOrder.status !== "READY" && lockedOrder.status !== "READY_FOR_DISPATCH") {
          throw new ConflictError(
            `Order status (${lockedOrder.status}) must be READY or READY_FOR_DISPATCH before rider assignment.`
          );
        }
        const lockedDelivery = await tx.queryOne(
          "SELECT id, rider_id, status FROM delivery_requests WHERE order_id = $1 FOR UPDATE",
          [params.orderId]
        );
        if (lockedDelivery && lockedDelivery.rider_id && lockedDelivery.status !== "ISSUE_REPORTED") {
          throw new ConflictError(`Order ${order.order_number} is already assigned to a rider.`);
        }
        const lockedRider = await tx.queryOne(
          `SELECT id, user_id, full_name, verification_status, availability_status, location_permission_granted, is_demo
           FROM rider_profiles WHERE id = $1 FOR UPDATE`,
          [params.riderId]
        );
        if (!lockedRider) throw new NotFoundError("Target rider profile not found.");
        const lockedLoc = await tx.queryOne("SELECT latitude, longitude, accuracy_meters, received_at FROM rider_latest_location WHERE rider_id = $1", [
          params.riderId
        ]);
        const activeBusy = await tx.queryOne(
          `SELECT COUNT(*)::int AS c FROM delivery_requests
           WHERE rider_id = $1 AND status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')`,
          [params.riderId]
        );
        const lockedDeclined = await tx.queryOne(
          `SELECT COUNT(*)::int AS c FROM delivery_offers
           WHERE order_id = $1 AND rider_id = $2 AND status = 'DECLINED'`,
          [params.orderId, params.riderId]
        );
        const evalLocked = evaluateRiderDispatchEligibility(
          {
            riderId: lockedRider.id,
            riderName: lockedRider.full_name,
            verificationStatus: lockedRider.verification_status,
            availabilityStatus: lockedRider.availability_status,
            locationPermissionGranted: toBool(lockedRider.location_permission_granted),
            isDemo: toBool(lockedRider.is_demo),
            activeDeliveryCount: toInt(activeBusy?.c),
            latitude: lockedLoc ? toNum(lockedLoc.latitude) : null,
            longitude: lockedLoc ? toNum(lockedLoc.longitude) : null,
            accuracyMeters: lockedLoc ? toNum(lockedLoc.accuracy_meters) : null,
            receivedAt: lockedLoc ? String(lockedLoc.received_at) : null,
            priorDeclinedCount: params.allowDeclineOverride ? 0 : toInt(lockedDeclined?.c)
          },
          {
            targetLat: toNum(order.business_lat),
            targetLng: toNum(order.business_lng),
            maxRadiusMeters,
            outOfTownTestingEnabled: runtimeConfig.outOfTownTestingEnabled,
            demoDataEnabled: demoEnabled,
            orderIsDemo,
            nowMs
          }
        );
        if (!evalLocked.eligible) {
          throw new ConflictError(
            `Rider ${lockedRider.full_name} became ineligible during dispatch: ${evalLocked.reasons.join("; ")}.`
          );
        }
        const activeOffersRes = await tx.query(
          `SELECT id, rider_id FROM delivery_offers
           WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()
           FOR UPDATE`,
          [params.orderId]
        );
        const sameRiderActive = activeOffersRes.rows.find((r) => r.rider_id === params.riderId);
        if (sameRiderActive) {
          throw new ConflictError(
            `An active pending offer already exists for ${lockedRider.full_name} on ${order.order_number}.`
          );
        }
        const cancelledRiderIds = [];
        if (activeOffersRes.rows.length > 0) {
          if (!params.replacePendingOffers) {
            throw new ConflictError(
              `Order ${order.order_number} already has ${activeOffersRes.rows.length} active pending offer(s) for another rider. Enable "Replace active offers" to reassign.`
            );
          }
          await tx.execute(
            `UPDATE delivery_offers
             SET status = 'CANCELLED', responded_at = $1
             WHERE order_id = $2 AND status = 'PENDING'`,
            [nowIso, params.orderId]
          );
          for (const row of activeOffersRes.rows) {
            cancelledRiderIds.push(row.rider_id);
            await tx.execute(
              `UPDATE rider_profiles
               SET operational_state = CASE WHEN operational_state = 'OFFER_RECEIVED' AND availability_status = 'ONLINE' THEN 'ONLINE_AVAILABLE' ELSE operational_state END,
                   updated_at = $1
               WHERE id = $2`,
              [nowIso, row.rider_id]
            );
          }
        }
        await tx.execute(
          `UPDATE delivery_offers
           SET status = 'EXPIRED', responded_at = COALESCE(responded_at, $1)
           WHERE order_id = $2 AND status = 'PENDING' AND expires_at <= NOW()`,
          [nowIso, params.orderId]
        );
        let cycle = await tx.queryOne(
          "SELECT id, current_wave, current_radius_meters FROM dispatch_cycles WHERE order_id = $1 FOR UPDATE",
          [params.orderId]
        );
        const targetWave = cycle ? Math.max(1, toInt(cycle.current_wave)) : 1;
        const appliedRadiusMeters = Math.max(
          cycle ? toInt(cycle.current_radius_meters) : 0,
          maxRadiusMeters,
          evalLocked.straightLineMeters
        );
        const candidateSnapshot = {
          riderId: lockedRider.id,
          riderName: lockedRider.full_name,
          straightLineMeters: evalLocked.straightLineMeters,
          roadEtaSeconds: route.durationSeconds,
          roadDistanceMeters: route.distanceMeters,
          routingProvider: route.provider,
          usedFallback: route.usedFallback,
          pickupEtaCost: Math.round(route.durationSeconds / 60 * 100) / 10,
          workloadPenalty: 0,
          reliabilityPenalty: 0,
          recentOfferPenalty: 0,
          idleTimeFairnessBonus: 0,
          candidateScore: 0,
          eligible: true
        };
        if (!cycle) {
          const cycleId = crypto16.randomUUID();
          await tx.execute(
            `INSERT INTO dispatch_cycles (
               id, order_id, current_wave, current_radius_meters, status, is_emergency_rescue, is_demo,
               next_wave_at, escalation_reason, candidates_snapshot_json, started_at, updated_at
             ) VALUES ($1, $2, $3, $4, 'SEARCHING', FALSE, $5, $6, NULL, $7::jsonb, $8, $8)`,
            [
              cycleId,
              params.orderId,
              targetWave,
              appliedRadiusMeters,
              orderIsDemo,
              expiresAtIso,
              JSON.stringify([candidateSnapshot]),
              nowIso
            ]
          );
          cycle = { id: cycleId, current_wave: targetWave, current_radius_meters: appliedRadiusMeters };
        } else {
          await tx.execute(
            `UPDATE dispatch_cycles
             SET current_wave = $1,
                 current_radius_meters = $2,
                 status = 'SEARCHING',
                 next_wave_at = $3,
                 escalation_reason = NULL,
                 candidates_snapshot_json = $4::jsonb,
                 updated_at = $5
             WHERE id = $6`,
            [
              targetWave,
              appliedRadiusMeters,
              expiresAtIso,
              JSON.stringify([candidateSnapshot]),
              nowIso,
              cycle.id
            ]
          );
        }
        const idempotencyKey = `manual:${cycle.id}:${params.riderId}:${dispatchAttemptId}`;
        const rankingSummary = `Manual Admin Dispatch (${params.adminActor.fullName}) \xB7 Road ETA ${Math.max(1, Math.round(route.durationSeconds / 60))}m (${route.provider})`;
        const persisted = await persistDeliveryOfferTx(tx, {
          dispatchAttemptId,
          dispatchCycleId: cycle.id,
          order,
          dropoff,
          riderId: params.riderId,
          dispatchWave: targetWave,
          dispatchSource: "MANUAL_ADMIN",
          dispatchedByAdminId: params.adminActor.id,
          estimatedPickupSeconds: route.durationSeconds,
          estimatedPickupDistanceMeters: route.distanceMeters,
          estimatedEarningsKobo: earningsKobo,
          isEmergencyRescue: false,
          rankingSummary,
          idempotencyKey,
          nowIso,
          expiresAtIso,
          onConflictDoNothing: false,
          auditEventType: "MANUAL_OFFER_SENT",
          auditDetails: {
            dispatchedByEmail: params.adminActor.email,
            straightLineMeters: evalLocked.straightLineMeters,
            appliedRadiusMeters,
            roadEtaSeconds: route.durationSeconds,
            outOfTownTestingEnabled: runtimeConfig.outOfTownTestingEnabled,
            replacedPendingOfferRiderIds: cancelledRiderIds
          }
        });
        if (!persisted.inserted) {
          throw new ConflictError("Failed to persist delivery offer in database (0 rows inserted).");
        }
        const activeRow = await tx.queryOne(
          `SELECT COUNT(*)::int AS c FROM delivery_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()`,
          [params.orderId]
        );
        return {
          offer: persisted.offer,
          cycleId: cycle.id,
          riderUserId: lockedRider.user_id,
          riderName: lockedRider.full_name,
          cancelledRiderIds,
          activePendingCount: toInt(activeRow?.c),
          distanceMeters: evalLocked.straightLineMeters,
          appliedRadiusMeters
        };
      })
    );
  } catch (err) {
    const pg = extractPgErrorDetails(err);
    emitStructuredLog("error", "dispatch_offer_persistence_failed", {
      tag: "[DISPATCH]",
      message: `[DISPATCH] Manual delivery offer persistence failed (${pg.code ? `PG_${pg.code}` : "ERROR"}): ${err instanceof Error ? err.message : String(err)}`,
      dispatchAttemptId,
      orderId: params.orderId,
      orderNumber: order.order_number,
      riderId: params.riderId,
      dispatchSource: "MANUAL_ADMIN",
      dispatchedByAdminId: params.adminActor.id,
      ...pg.code ? { dbCode: pg.code } : {},
      ...pg.constraint ? { constraint: pg.constraint } : {},
      ...pg.table ? { table: pg.table } : {},
      ...pg.column ? { column: pg.column } : {}
    });
    throw err;
  }
  emitStructuredLog("info", "dispatch_manual_offer_persisted", {
    tag: "[DISPATCH]",
    message: `[DISPATCH] Delivery offer successfully persisted (${txResult.offer.id} -> ${txResult.riderName})`,
    dispatchAttemptId,
    orderId: params.orderId,
    orderNumber: order.order_number,
    dispatchCycleId: txResult.cycleId,
    offerId: txResult.offer.id,
    riderId: params.riderId,
    userId: txResult.riderUserId,
    dispatchSource: "MANUAL_ADMIN",
    dispatchedByAdminId: params.adminActor.id,
    distanceMeters: txResult.distanceMeters,
    appliedRadiusMeters: txResult.appliedRadiusMeters
  });
  await createNotificationSafe({
    userId: txResult.riderUserId,
    title: `Assigned Delivery Offer: ${order.order_number}`,
    message: `Dispatch assigned pickup at ${order.business_name} (${Math.max(1, Math.round(txResult.offer.estimatedPickupSeconds / 60))} min ride) -> ${order.delivery_area}`,
    category: "ORDER"
  });
  emitStructuredLog("info", "dispatch_realtime_publication_started", {
    tag: "[DISPATCH]",
    message: `[DISPATCH] Realtime event publication started for manual offer ${txResult.offer.id}`,
    dispatchAttemptId,
    orderId: params.orderId,
    offerId: txResult.offer.id,
    riderId: params.riderId
  });
  const cancelPublishes = txResult.cancelledRiderIds.map(
    (rid) => publishRealtimeEvent(`rider:${rid}`, "offer:cancelled", {
      orderId: params.orderId,
      reason: "Dispatch reassigned this order."
    })
  );
  const riderPub = publishRealtimeEvent(`rider:${params.riderId}`, "offer:received", {
    offer: txResult.offer,
    dispatchAttemptId
  });
  const opsPub = publishRealtimeEvent("ops:dispatch", "dispatch:wave_sent", {
    orderId: params.orderId,
    orderNumber: order.order_number,
    wave: txResult.offer.dispatchWave,
    radiusMeters: txResult.appliedRadiusMeters,
    offersSent: 1,
    dispatchSource: "MANUAL_ADMIN"
  });
  const [riderPubRes] = await Promise.allSettled([riderPub, opsPub, ...cancelPublishes]);
  await flushRealtimeBroadcasts();
  const realtimeOk = riderPubRes.status === "fulfilled" && Boolean(riderPubRes.value);
  const warnings = [];
  if (!realtimeOk) {
    const warn = "Realtime push failed for rider; persisted PENDING offer remains retrievable via /api/rider/me and /jobs.";
    warnings.push(warn);
    emitStructuredLog("warn", "dispatch_realtime_publication_failed", {
      tag: "[DISPATCH]",
      message: `[DISPATCH] ${warn}`,
      dispatchAttemptId,
      orderId: params.orderId,
      offerId: txResult.offer.id,
      riderId: params.riderId
    });
  } else {
    emitStructuredLog("info", "dispatch_realtime_publication_completed", {
      tag: "[DISPATCH]",
      message: `[DISPATCH] Realtime event publication completed for manual offer ${txResult.offer.id}`,
      dispatchAttemptId,
      orderId: params.orderId,
      offerId: txResult.offer.id,
      riderId: params.riderId
    });
  }
  const cycleRecord = await getDispatchCycleByOrderId(params.orderId);
  return {
    dispatchAttemptId,
    orderId: params.orderId,
    orderNumber: order.order_number,
    outcome: "OFFERS_PERSISTED",
    dispatched: true,
    offersCreatedCount: 1,
    offersCreated: [txResult.offer],
    activePendingOffersCount: txResult.activePendingCount,
    dispatchSource: "MANUAL_ADMIN",
    realtimePublishedCount: realtimeOk ? 1 : 0,
    realtimeFailedCount: realtimeOk ? 0 : 1,
    warnings,
    failureReason: null,
    cycle: cycleRecord
  };
}
async function getDispatchCycleByOrderId(orderId) {
  const row = await getDb().queryOne(
    `SELECT dc.*, o.order_number, o.order_category, b.name AS business_name
     FROM dispatch_cycles dc
     JOIN orders o ON o.id = dc.order_id
     JOIN businesses b ON b.id = o.business_id
     WHERE dc.order_id = $1
     LIMIT 1`,
    [orderId]
  );
  if (!row) throw new NotFoundError("Dispatch cycle not found for this order.");
  const snapshot = typeof row.candidates_snapshot_json === "string" ? JSON.parse(row.candidates_snapshot_json) : row.candidates_snapshot_json || [];
  return {
    id: row.id,
    orderId: row.order_id,
    orderNumber: row.order_number,
    businessName: row.business_name,
    orderCategory: row.order_category,
    currentWave: toInt(row.current_wave),
    currentRadiusMeters: toInt(row.current_radius_meters),
    status: row.status,
    isEmergencyRescue: toBool(row.is_emergency_rescue),
    isDemo: toBool(row.is_demo),
    startedAt: String(row.started_at),
    nextWaveAt: row.next_wave_at ? String(row.next_wave_at) : null,
    assignedRiderId: row.assigned_rider_id,
    assignedAt: row.assigned_at ? String(row.assigned_at) : null,
    escalationReason: row.escalation_reason,
    candidatesSnapshot: snapshot
  };
}
async function listRiderPendingOffers(riderId) {
  const db = getDb();
  const res = await db.query(
    `SELECT df.*, o.order_number, o.order_category, o.delivery_area, o.delivery_address,
            b.name AS pickup_business_name, b.area AS pickup_business_area, b.address AS pickup_address,
            b.latitude AS pickup_lat, b.longitude AS pickup_lng
     FROM delivery_offers df
     JOIN orders o ON o.id = df.order_id
     JOIN businesses b ON b.id = o.business_id
     WHERE df.rider_id = $1 AND df.status = 'PENDING' AND df.expires_at > NOW()
     ORDER BY df.is_emergency_rescue DESC, df.created_at DESC`,
    [riderId]
  );
  return res.rows.map((r) => mapPendingOfferRow(r));
}
async function acceptDeliveryOffer(riderId, offerId) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const txResult = await withTransaction(async (tx) => {
    const rider = await tx.queryOne(
      "SELECT id, user_id, full_name, phone, verification_status, availability_status FROM rider_profiles WHERE id = $1 FOR UPDATE",
      [riderId]
    );
    if (!rider) throw new NotFoundError("Rider profile not found.");
    if (rider.verification_status !== "APPROVED") {
      throw new ForbiddenError("Only approved riders can accept delivery offers.");
    }
    const offer = await tx.queryOne("SELECT * FROM delivery_offers WHERE id = $1 FOR UPDATE", [offerId]);
    if (!offer) throw new NotFoundError("Delivery offer not found.");
    if (offer.rider_id !== riderId) {
      throw new ForbiddenError("This delivery offer was not issued to your rider account.");
    }
    if (offer.status === "ACCEPTED") {
      const existingReq = await tx.queryOne(
        "SELECT id FROM delivery_requests WHERE order_id = $1 AND rider_id = $2 LIMIT 1",
        [offer.order_id, riderId]
      );
      const ord = await tx.queryOne(
        "SELECT order_number FROM orders WHERE id = $1",
        [offer.order_id]
      );
      return {
        deliveryId: existingReq?.id || offer.order_id,
        orderId: offer.order_id,
        orderNumber: ord?.order_number || offer.order_id,
        alreadyAccepted: true,
        orderIsDemo: false,
        customerId: null,
        cancelledRiderIds: [],
        userId: rider.user_id,
        dispatchCycleId: offer.dispatch_cycle_id
      };
    }
    if (offer.status !== "PENDING") {
      emitStructuredLog("warn", "dispatch_accept_rejected_status", {
        tag: "[DISPATCH]",
        message: `[DISPATCH] Rider accept rejected \u2014 offer status is ${offer.status}`,
        offerId,
        orderId: offer.order_id,
        riderId,
        userId: rider.user_id,
        offerStatus: offer.status
      });
      throw new ConflictError(`This delivery is no longer available (offer status: ${offer.status}).`);
    }
    if (Date.parse(offer.expires_at) <= Date.now()) {
      await tx.execute(
        `UPDATE delivery_offers SET status = 'EXPIRED', responded_at = $1 WHERE id = $2 AND status = 'PENDING'`,
        [nowIso, offerId]
      );
      emitStructuredLog("warn", "dispatch_accept_rejected_expired", {
        tag: "[DISPATCH]",
        message: `[DISPATCH] Rider accept rejected \u2014 offer expired`,
        offerId,
        orderId: offer.order_id,
        riderId,
        userId: rider.user_id
      });
      throw new ConflictError("This delivery offer has expired.");
    }
    if (rider.availability_status !== "ONLINE") {
      throw new ConflictError("You must be online and available to accept a new delivery offer.");
    }
    const order = await tx.queryOne("SELECT id, order_number, customer_id, status, fulfilment_method, is_demo FROM orders WHERE id = $1 FOR UPDATE", [
      offer.order_id
    ]);
    if (!order) throw new NotFoundError("Order not found.");
    if (order.status === "CANCELLED" || order.status === "REJECTED" || order.status === "DELIVERED") {
      throw new ConflictError(`Order ${order.order_number} is ${order.status} and cannot be assigned.`);
    }
    const existingDelivery = await tx.queryOne(
      "SELECT id, rider_id, status FROM delivery_requests WHERE order_id = $1 FOR UPDATE",
      [offer.order_id]
    );
    if (existingDelivery && existingDelivery.rider_id && existingDelivery.rider_id !== riderId) {
      if (existingDelivery.status !== "ISSUE_REPORTED") {
        await tx.execute(
          `UPDATE delivery_offers SET status = 'CANCELLED', responded_at = $1 WHERE id = $2 AND status = 'PENDING'`,
          [nowIso, offerId]
        );
        emitStructuredLog("warn", "dispatch_accept_rejected_already_claimed", {
          tag: "[DISPATCH]",
          message: `[DISPATCH] Rider accept rejected \u2014 delivery already claimed by another rider`,
          offerId,
          orderId: offer.order_id,
          riderId,
          userId: rider.user_id
        });
        throw new ConflictError("Another rider already claimed this delivery.");
      }
    }
    const claimRes = await tx.execute(
      `UPDATE delivery_offers
       SET status = 'ACCEPTED', responded_at = $1, accepted_at = $1
       WHERE id = $2 AND rider_id = $3 AND status = 'PENDING' AND expires_at > NOW()`,
      [nowIso, offerId, riderId]
    );
    if (claimRes.rowCount === 0) {
      throw new ConflictError("This delivery offer is no longer available.");
    }
    const otherOffersRes = await tx.query(
      `SELECT rider_id FROM delivery_offers WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'`,
      [offer.order_id, offerId]
    );
    await tx.execute(
      `UPDATE delivery_offers
       SET status = 'CANCELLED', responded_at = $1
       WHERE order_id = $2 AND id <> $3 AND status = 'PENDING'`,
      [nowIso, offer.order_id, offerId]
    );
    let deliveryId = existingDelivery?.id;
    const estMinutes = Math.max(5, Math.ceil(toInt(offer.estimated_pickup_seconds, 300) / 60) + 10);
    const nextEmergencyStatus = toBool(offer.is_emergency_rescue) ? "RESCUE_ASSIGNED" : null;
    if (deliveryId) {
      await tx.execute(
        `UPDATE delivery_requests
         SET rider_id = $1, status = 'ASSIGNED', accepted_at = $2,
             estimated_minutes = $3, estimated_earnings_kobo = $4,
             emergency_status = $5, updated_at = $2
         WHERE id = $6`,
        [riderId, nowIso, estMinutes, offer.estimated_earnings_kobo, nextEmergencyStatus, deliveryId]
      );
    } else {
      deliveryId = crypto16.randomUUID();
      await tx.execute(
        `INSERT INTO delivery_requests (
           id, order_id, partner_id, rider_id, status, estimated_minutes,
           is_approaching_destination, accepted_at, estimated_earnings_kobo, emergency_status, created_at, updated_at
         ) VALUES ($1, $2, NULL, $3, 'ASSIGNED', $4, FALSE, $5, $6, $7, $5, $5)`,
        [deliveryId, offer.order_id, riderId, estMinutes, nowIso, offer.estimated_earnings_kobo, nextEmergencyStatus]
      );
    }
    await tx.execute(
      `UPDATE rider_profiles
       SET availability_status = 'ON_DELIVERY',
           operational_state = 'TRAVELLING_TO_PICKUP',
           idle_since_at = NULL,
           last_active_at = $1,
           updated_at = $1
       WHERE id = $2`,
      [nowIso, riderId]
    );
    await tx.execute(
      `UPDATE dispatch_cycles
       SET status = 'ASSIGNED', assigned_rider_id = $1, assigned_at = $2, next_wave_at = NULL, updated_at = $2
       WHERE id = $3`,
      [riderId, nowIso, offer.dispatch_cycle_id]
    );
    await tx.execute(
      `INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        crypto16.randomUUID(),
        offer.order_id,
        order.status,
        `Rider ${rider.full_name} accepted dispatch and is riding to pickup.`,
        rider.full_name,
        nowIso
      ]
    );
    await logDispatchAudit(tx, {
      dispatchCycleId: offer.dispatch_cycle_id,
      orderId: offer.order_id,
      eventType: "OFFER_ACCEPTED_ATOMIC",
      riderId,
      details: { deliveryId, offerId }
    });
    return {
      deliveryId,
      orderId: offer.order_id,
      orderNumber: order.order_number,
      alreadyAccepted: false,
      orderIsDemo: toBool(order.is_demo),
      customerId: order.customer_id,
      cancelledRiderIds: otherOffersRes.rows.map((r) => r.rider_id),
      userId: rider.user_id,
      dispatchCycleId: offer.dispatch_cycle_id
    };
  });
  if (!txResult.alreadyAccepted) {
    emitStructuredLog("info", "dispatch_rider_accepted_delivery", {
      tag: "[DISPATCH]",
      message: `[DISPATCH] Rider accepted delivery & assignment persisted`,
      orderId: txResult.orderId,
      orderNumber: txResult.orderNumber,
      deliveryId: txResult.deliveryId,
      dispatchCycleId: txResult.dispatchCycleId,
      offerId,
      riderId,
      userId: txResult.userId,
      deliveryStatus: "ASSIGNED"
    });
    if (txResult.customerId && !txResult.orderIsDemo) {
      await createNotificationSafe({
        userId: txResult.customerId,
        title: `Rider Assigned \xB7 ${txResult.orderNumber}`,
        message: "Your N\xEDt\xF2s\xED rider is heading to the business for pickup. Live tracking is now active.",
        category: "ORDER"
      });
    }
    const publishPromises = [];
    for (const cancelledRiderId of txResult.cancelledRiderIds) {
      publishPromises.push(
        publishRealtimeEvent(`rider:${cancelledRiderId}`, "offer:cancelled", {
          orderId: txResult.orderId,
          reason: "Another rider accepted this delivery."
        })
      );
    }
    publishPromises.push(
      publishRealtimeEvent(`rider:${riderId}`, "delivery:updated", {
        orderId: txResult.orderId,
        deliveryId: txResult.deliveryId,
        status: "ASSIGNED"
      }),
      publishRealtimeEvent(`order:${txResult.orderId}`, "delivery:assigned", {
        orderId: txResult.orderId,
        deliveryId: txResult.deliveryId,
        riderId
      }),
      publishRealtimeEvent("ops:dispatch", "dispatch:assigned", {
        orderId: txResult.orderId,
        orderNumber: txResult.orderNumber,
        riderId,
        deliveryId: txResult.deliveryId
      })
    );
    await Promise.allSettled(publishPromises);
    await flushRealtimeBroadcasts();
  }
  return {
    deliveryId: txResult.deliveryId,
    orderId: txResult.orderId,
    orderNumber: txResult.orderNumber,
    alreadyAccepted: txResult.alreadyAccepted
  };
}
async function declineDeliveryOffer(riderId, offerId, reason) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const { orderId, cycleId } = await withTransaction(async (tx) => {
    const offer = await tx.queryOne("SELECT * FROM delivery_offers WHERE id = $1 FOR UPDATE", [offerId]);
    if (!offer) throw new NotFoundError("Delivery offer not found.");
    if (offer.rider_id !== riderId) throw new ForbiddenError("Not authorized to decline this offer.");
    if (offer.status !== "PENDING") {
      throw new ConflictError(`Offer is already ${offer.status}.`);
    }
    await tx.execute(
      `UPDATE delivery_offers SET status = 'DECLINED', responded_at = $1, declined_at = $1 WHERE id = $2`,
      [nowIso, offerId]
    );
    await tx.execute(
      `UPDATE rider_profiles
       SET declined_offers_count = declined_offers_count + 1,
           operational_state = CASE WHEN availability_status = 'ONLINE' THEN 'ONLINE_AVAILABLE' ELSE operational_state END,
           updated_at = $1
       WHERE id = $2`,
      [nowIso, riderId]
    );
    await logDispatchAudit(tx, {
      dispatchCycleId: offer.dispatch_cycle_id,
      orderId: offer.order_id,
      eventType: "OFFER_DECLINED",
      dispatchWave: offer.dispatch_wave,
      riderId,
      details: { reason, offerId }
    });
    return { orderId: offer.order_id, cycleId: offer.dispatch_cycle_id };
  });
  emitStructuredLog("info", "dispatch_rider_declined_offer", {
    tag: "[DISPATCH]",
    message: `[DISPATCH] Rider declined offer`,
    orderId,
    dispatchCycleId: cycleId,
    offerId,
    riderId,
    reason
  });
  const remaining = await getDb().queryOne(
    `SELECT COUNT(*)::int AS c FROM delivery_offers WHERE dispatch_cycle_id = $1 AND status = 'PENDING'`,
    [cycleId]
  );
  let nextWaveTriggered = false;
  if (Number(remaining?.c ?? 0) === 0) {
    try {
      await dispatchOrderWave(orderId);
      nextWaveTriggered = true;
    } catch (err) {
      const pg = extractPgErrorDetails(err);
      emitStructuredLog("warn", "dispatch_wave_advance_after_decline_failed", {
        tag: "[DISPATCH]",
        orderId,
        dispatchCycleId: cycleId,
        ...pg.code ? { dbCode: pg.code } : {},
        ...pg.constraint ? { constraint: pg.constraint } : {},
        ...pg.table ? { table: pg.table } : {},
        ...pg.column ? { column: pg.column } : {},
        message: err instanceof Error ? err.message : String(err)
      });
    }
  }
  return { declined: true, nextWaveTriggered };
}
async function processExpiredDispatchOffers() {
  const db = getDb();
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const expiredRows = await withTransaction(async (tx) => {
    const res = await tx.query(
      `SELECT id, dispatch_cycle_id, order_id, rider_id, dispatch_wave
       FROM delivery_offers
       WHERE status = 'PENDING' AND expires_at <= NOW()
       LIMIT 50`
    );
    for (const r of res.rows) {
      await tx.execute(
        `UPDATE delivery_offers SET status = 'EXPIRED', responded_at = $1 WHERE id = $2 AND status = 'PENDING'`,
        [nowIso, r.id]
      );
      await tx.execute(
        `UPDATE rider_profiles
         SET expired_offers_count = expired_offers_count + 1,
             operational_state = CASE WHEN operational_state = 'OFFER_RECEIVED' AND availability_status = 'ONLINE' THEN 'ONLINE_AVAILABLE' ELSE operational_state END,
             updated_at = $1
         WHERE id = $2`,
        [nowIso, r.rider_id]
      );
      await logDispatchAudit(tx, {
        dispatchCycleId: r.dispatch_cycle_id,
        orderId: r.order_id,
        eventType: "OFFER_EXPIRED",
        dispatchWave: r.dispatch_wave,
        riderId: r.rider_id,
        details: { offerId: r.id }
      });
      emitStructuredLog("info", "dispatch_offer_expired", {
        tag: "[DISPATCH]",
        message: `[DISPATCH] Offer expired`,
        offerId: r.id,
        orderId: r.order_id,
        dispatchCycleId: r.dispatch_cycle_id,
        riderId: r.rider_id,
        dispatchWave: r.dispatch_wave
      });
    }
    return res.rows;
  });
  await Promise.allSettled(
    expiredRows.map(
      (exp) => publishRealtimeEvent(`rider:${exp.rider_id}`, "offer:expired", {
        offerId: exp.id,
        orderId: exp.order_id
      })
    )
  );
  const expiredCycleIds = Array.from(new Set(expiredRows.map((exp) => exp.dispatch_cycle_id)));
  const dueCycles = await db.query(
    `SELECT dc.id, dc.order_id, dc.is_emergency_rescue
     FROM dispatch_cycles dc
     WHERE dc.status IN ('SEARCHING', 'EMERGENCY_RESCUE', 'ESCALATED_TO_OPS')
       AND (
         (dc.next_wave_at IS NOT NULL AND dc.next_wave_at <= NOW())
         OR (dc.id = ANY($1::text[]) AND dc.status IN ('SEARCHING', 'EMERGENCY_RESCUE'))
         OR (dc.next_wave_at IS NULL AND dc.status IN ('SEARCHING', 'EMERGENCY_RESCUE') AND dc.updated_at <= NOW() - INTERVAL '30 seconds')
       )
       AND NOT EXISTS (
         SELECT 1 FROM delivery_offers df
         WHERE df.dispatch_cycle_id = dc.id AND df.status = 'PENDING'
       )
     LIMIT 20`,
    [expiredCycleIds]
  );
  let wavesAdvanced = 0;
  for (const c of dueCycles.rows) {
    try {
      await dispatchOrderWave(c.order_id, {
        isEmergencyRescue: toBool(c.is_emergency_rescue)
      });
      wavesAdvanced += 1;
    } catch (err) {
      const pg = extractPgErrorDetails(err);
      emitStructuredLog("warn", "dispatch_cycle_wave_advance_skipped", {
        tag: "[DISPATCH]",
        dispatchCycleId: c.id,
        orderId: c.order_id,
        ...pg.code ? { dbCode: pg.code } : {},
        ...pg.constraint ? { constraint: pg.constraint } : {},
        ...pg.table ? { table: pg.table } : {},
        ...pg.column ? { column: pg.column } : {},
        message: err instanceof Error ? err.message : String(err)
      });
    }
  }
  await flushRealtimeBroadcasts();
  return { expiredOffers: expiredRows.length, wavesAdvanced };
}
var OSOGBO_DISPATCH_CENTER, DEFAULT_DISPATCH_MAX_RADIUS_KM, MAX_TESTING_RADIUS_KM, DEFAULT_DISPATCH_CONFIG;
var init_dispatchService = __esm({
  "src/server/services/dispatchService.ts"() {
    init_demoConfig();
    init_env();
    init_client();
    init_migrations();
    init_reconcileDispatchConstraints();
    init_errorHandler();
    init_requestLogger();
    init_jobScheduler();
    init_realtimeService();
    init_routingService();
    init_locationService();
    init_stateMachines();
    OSOGBO_DISPATCH_CENTER = { lat: 7.7725, lng: 4.552 };
    DEFAULT_DISPATCH_MAX_RADIUS_KM = 10;
    MAX_TESTING_RADIUS_KM = 2e4;
    DEFAULT_DISPATCH_CONFIG = {
      waveRadiiMeters: [2e3, 4e3, 6e3, 1e4],
      waveResponseWindowSeconds: [45, 45, 60, 90],
      waveMaxOffers: [1, 2, 3, 4],
      weights: {
        pickupEtaPerMinute: 10,
        activeWorkloadPenalty: 35,
        reliabilityDeclinePenalty: 4,
        recentOfferPenalty: 12,
        idleFairnessBonusPerMinute: 0.4,
        maxIdleFairnessBonus: 12
      }
    };
  }
});

// src/server/services/jobScheduler.ts
import crypto17 from "node:crypto";
async function createNotificationSafe(params) {
  try {
    const db = getDb();
    await db.execute(
      "INSERT INTO notifications (id, user_id, title, message, category, is_read, created_at) VALUES ($1, $2, $3, $4, $5, FALSE, $6)",
      [crypto17.randomUUID(), params.userId, params.title, params.message, params.category, (/* @__PURE__ */ new Date()).toISOString()]
    );
  } catch (err) {
    logObservedError("notification_dispatch", err);
  }
}
async function expireOverdueEnquiries() {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const overdue = await withTransaction(async (tx) => {
    const res = await tx.query(
      `SELECT e.id, e.reference_code, e.customer_id, b.name AS business_name
       FROM availability_enquiries e
       JOIN businesses b ON b.id = e.business_id
       WHERE e.status IN ('PENDING', 'RESPONDED') AND e.expires_at <= $1`,
      [nowIso]
    );
    if (res.rows.length === 0) return [];
    for (const row of res.rows) {
      await tx.execute("UPDATE availability_enquiries SET status = 'EXPIRED', updated_at = $1 WHERE id = $2", [
        nowIso,
        row.id
      ]);
    }
    return res.rows;
  });
  for (const row of overdue) {
    await createNotificationSafe({
      userId: row.customer_id,
      title: `Enquiry ${row.reference_code} expired`,
      message: `${row.business_name} did not confirm within the response window. You may submit a fresh enquiry to another verified pharmacy.`,
      category: "ENQUIRY"
    });
  }
  return overdue.length;
}
async function runPendingBackgroundJobs() {
  const expiredCount = await expireOverdueEnquiries();
  const { processExpiredDispatchOffers: processExpiredDispatchOffers2 } = await Promise.resolve().then(() => (init_dispatchService(), dispatchService_exports));
  const { purgeExpiredLocationHistory: purgeExpiredLocationHistory2 } = await Promise.resolve().then(() => (init_locationService(), locationService_exports));
  const dispatchResult = await processExpiredDispatchOffers2().catch((err) => {
    logObservedError("dispatch_offer_expiry_tick", err);
    return { expiredOffers: 0, wavesAdvanced: 0 };
  });
  await purgeExpiredLocationHistory2().catch((err) => {
    logObservedError("location_history_purge", err);
    return 0;
  });
  const db = getDb();
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const jobsRes = await db.query(
    `SELECT id, job_type, payload_json, attempts
     FROM background_jobs
     WHERE status = 'PENDING' AND run_at <= $1
     ORDER BY run_at ASC
     LIMIT 25`,
    [nowIso]
  );
  let processed = 0;
  for (const job of jobsRes.rows) {
    try {
      const claimRes = await db.execute(
        "UPDATE background_jobs SET status = 'RUNNING', attempts = attempts + 1, updated_at = $1 WHERE id = $2 AND status = 'PENDING'",
        [nowIso, job.id]
      );
      if (claimRes.rowCount === 0) continue;
      const payload = parseJsonColumn(job.payload_json, {});
      if (job.job_type === "DISPATCH_NOTIFICATION" && typeof payload.userId === "string") {
        await createNotificationSafe({
          userId: payload.userId,
          title: String(payload.title || "N\xEDt\xF2s\xED Update"),
          message: String(payload.message || ""),
          category: payload.category || "SYSTEM"
        });
      }
      await db.execute("UPDATE background_jobs SET status = 'COMPLETED', updated_at = $1 WHERE id = $2", [
        nowIso,
        job.id
      ]);
      processed += 1;
    } catch (err) {
      const nextStatus = Number(job.attempts) + 1 >= 3 ? "FAILED" : "PENDING";
      await db.execute(
        "UPDATE background_jobs SET status = $1, last_error = $2, updated_at = $3 WHERE id = $4",
        [nextStatus, err instanceof Error ? err.message : String(err), nowIso, job.id]
      );
      logObservedError(`background_job:${job.job_type}`, err);
    }
  }
  return {
    processed,
    expiredCount,
    expiredOffers: dispatchResult.expiredOffers,
    wavesAdvanced: dispatchResult.wavesAdvanced
  };
}
async function runPendingBackgroundJobsThrottled(minIntervalMs = 4e3) {
  const now = Date.now();
  if (now - lastOpportunisticTickAtMs < minIntervalMs) {
    return;
  }
  if (inFlightOpportunisticTick) {
    await inFlightOpportunisticTick;
    return;
  }
  lastOpportunisticTickAtMs = now;
  inFlightOpportunisticTick = runPendingBackgroundJobs().then(() => {
  }).catch((err) => {
    logObservedError("serverless_opportunistic_tick", err);
  }).finally(() => {
    inFlightOpportunisticTick = null;
  });
  await inFlightOpportunisticTick;
}
var lastOpportunisticTickAtMs, inFlightOpportunisticTick;
var init_jobScheduler = __esm({
  "src/server/services/jobScheduler.ts"() {
    init_client();
    init_errorHandler();
    lastOpportunisticTickAtMs = 0;
    inFlightOpportunisticTick = null;
  }
});

// src/server/vercelHandler.ts
init_demoConfig();
init_env();
init_migrations();
init_errorHandler();
init_requestLogger();
import "dotenv/config";

// src/server/services/googleAuthService.ts
init_env();
init_client();
init_auth();
init_errorHandler();
init_jobScheduler();
init_analyticsService();
init_adminService();
import crypto18 from "node:crypto";
var ALLOWED_RETURN_ROUTES = /* @__PURE__ */ new Set([
  "home",
  "search",
  "pharmacies",
  "restaurants",
  "business-detail",
  "account"
]);
var ALLOWED_MOBILE_REDIRECT_SCHEMES = /* @__PURE__ */ new Set(["nitosi-rider:", "exp:", "exps:"]);
function normalizeSafeReturnRoute(raw) {
  if (raw && ALLOWED_RETURN_ROUTES.has(raw)) {
    return raw;
  }
  return "home";
}
function normalizeSafeMobileAppRedirect(raw) {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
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
function hashOAuthCode(code) {
  return crypto18.createHash("sha256").update(code).digest("hex");
}
function getGoogleOAuthDiagnostics() {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim() || "";
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim() || "";
  const missing = [];
  const warnings = [];
  if (!clientId || clientId === "MY_GOOGLE_CLIENT_ID") {
    missing.push("GOOGLE_CLIENT_ID");
  } else if (!clientId.endsWith(".apps.googleusercontent.com")) {
    warnings.push("GOOGLE_CLIENT_ID does not end with .apps.googleusercontent.com \u2014 verify Web application client ID.");
  }
  if (!clientSecret || clientSecret === "MY_GOOGLE_CLIENT_SECRET") {
    missing.push("GOOGLE_CLIENT_SECRET");
  }
  if (process.env.VITE_GOOGLE_CLIENT_SECRET) {
    warnings.push("Remove VITE_GOOGLE_CLIENT_SECRET immediately \u2014 OAuth secrets must remain strictly server-side.");
  }
  return {
    configured: missing.length === 0,
    missing,
    warnings
  };
}
function getGoogleOAuthCredentials() {
  const diag = getGoogleOAuthDiagnostics();
  if (!diag.configured) return null;
  return {
    clientId: process.env.GOOGLE_CLIENT_ID.trim(),
    clientSecret: process.env.GOOGLE_CLIENT_SECRET.trim()
  };
}
function logGoogleOAuthStartupDiagnostics() {
  const diag = getGoogleOAuthDiagnostics();
  const isProd = process.env.NODE_ENV === "production";
  const resolvedBaseUrl = getAppBaseUrl();
  if (!diag.configured) {
    const level = isProd ? console.warn : console.info;
    level(
      `[Nitosi Auth] Google Sign-In disabled cleanly: missing ${diag.missing.join(", ")}. Configure both Web OAuth 2.0 credentials on the server and add /api/auth/google/callback to Google Cloud Console Authorized Redirect URIs.`
    );
  } else {
    console.info(
      `[Nitosi Auth] Google Sign-In configured (callback path: /api/auth/google/callback${resolvedBaseUrl ? `, baseUrl: ${resolvedBaseUrl}` : ""}).`
    );
  }
  for (const w of diag.warnings) {
    console.warn(`[Nitosi Auth] Warning: ${w}`);
  }
}
function getGoogleRedirectUri(req) {
  const strictProd = isStrictProductionRuntime();
  const explicitRedirect = process.env.GOOGLE_REDIRECT_URI?.trim();
  if (explicitRedirect) {
    try {
      const parsed = new URL(explicitRedirect);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        const isLegacyVercelRedirect = strictProd && parsed.hostname.toLowerCase().endsWith(".vercel.app");
        if (!isLegacyVercelRedirect) {
          if (!parsed.pathname || parsed.pathname === "/") {
            return `${parsed.origin}/api/auth/google/callback`;
          }
          return parsed.toString();
        }
      }
    } catch {
    }
  }
  const forwardedProto = req.headers["x-forwarded-proto"]?.split(",")[0]?.trim();
  const forwardedHost = req.headers["x-forwarded-host"]?.split(",")[0]?.trim();
  const host = forwardedHost || req.get("host") || "";
  if (strictProd) {
    if (host && isTrustedOriginHost(host)) {
      const hostname = host.split(":")[0]?.toLowerCase() || "";
      if (!hostname.endsWith(".vercel.app")) {
        const canonicalBase2 = getAppBaseUrl();
        if (canonicalBase2) {
          return `${canonicalBase2}/api/auth/google/callback`;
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
    const isLocal = host.startsWith("127.0.0.1") || host.startsWith("localhost") || host.startsWith("10.0.2.2");
    const proto = forwardedProto || (isLocal ? req.protocol || "http" : "https");
    return `${proto}://${host}/api/auth/google/callback`;
  }
  const resolvedBaseUrl = getAppBaseUrl();
  if (resolvedBaseUrl) {
    return `${resolvedBaseUrl}/api/auth/google/callback`;
  }
  return "http://127.0.0.1:3000/api/auth/google/callback";
}
var GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
var cachedGoogleJwks = null;
async function fetchGoogleJwks(fetchFn, forceRefresh = false) {
  if (!forceRefresh && cachedGoogleJwks && Date.now() < cachedGoogleJwks.expiresAt) {
    return cachedGoogleJwks.keys;
  }
  const res = await fetchFn(GOOGLE_JWKS_URL, { method: "GET" });
  if (!res.ok) {
    throw new UnauthorizedError("Unable to retrieve Google public signing keys for token verification.");
  }
  const body = await res.json();
  if (!Array.isArray(body.keys) || body.keys.length === 0) {
    throw new UnauthorizedError("Google returned an empty JWKS keyset.");
  }
  let ttlMs = 60 * 60 * 1e3;
  const cc = res.headers.get("cache-control") || "";
  const maxAgeMatch = cc.match(/max-age=(\d+)/i);
  if (maxAgeMatch) {
    const secs = Number(maxAgeMatch[1]);
    if (Number.isFinite(secs) && secs > 0) {
      ttlMs = Math.min(secs * 1e3, 6 * 60 * 60 * 1e3);
    }
  }
  cachedGoogleJwks = { keys: body.keys, expiresAt: Date.now() + ttlMs };
  return body.keys;
}
function decodeJwtSegment(segment, label) {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  } catch {
    throw new UnauthorizedError(`Unable to parse Google identity token ${label}.`);
  }
}
async function verifyGoogleIdTokenWithJwks(idToken, expectedNonce, expectedClientId, fetchFn = fetch) {
  const parts = idToken.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new UnauthorizedError("Invalid Google identity token format received.");
  }
  const [headerB64, payloadB64, signatureB64] = parts;
  const header = decodeJwtSegment(headerB64, "header");
  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
    throw new UnauthorizedError("Unsupported Google identity token signing algorithm or missing key ID.");
  }
  let keys = await fetchGoogleJwks(fetchFn, false);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    keys = await fetchGoogleJwks(fetchFn, true);
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) {
    throw new UnauthorizedError("Google signing key for identity token could not be found.");
  }
  let signatureValid = false;
  try {
    const publicKey = crypto18.createPublicKey({ key: jwk, format: "jwk" });
    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "utf8");
    const signature = Buffer.from(signatureB64, "base64url");
    signatureValid = crypto18.verify("RSA-SHA256", signingInput, publicKey, signature);
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    throw new UnauthorizedError("Google identity token signature verification failed.");
  }
  const claims = decodeJwtSegment(payloadB64, "claims");
  const iss = String(claims.iss || "");
  if (iss !== "https://accounts.google.com" && iss !== "accounts.google.com") {
    throw new UnauthorizedError("Untrusted Google token issuer.");
  }
  const aud = String(claims.aud || "");
  if (aud !== expectedClientId) {
    throw new UnauthorizedError("Google token audience mismatch.");
  }
  const exp = Number(claims.exp || 0);
  if (!Number.isFinite(exp) || exp * 1e3 <= Date.now()) {
    throw new UnauthorizedError("Google identity token has expired.");
  }
  const nonce = String(claims.nonce || "");
  if (!nonce || nonce !== expectedNonce) {
    throw new UnauthorizedError("Google authentication nonce check failed.");
  }
  const sub = String(claims.sub || "").trim();
  const email = String(claims.email || "").trim().toLowerCase();
  const emailVerified = claims.email_verified === true || claims.email_verified === "true";
  if (!sub || !email) {
    throw new UnauthorizedError("Google account did not return a valid email identity.");
  }
  return {
    sub,
    email,
    emailVerified,
    name: String(claims.name || email.split("@")[0] || "N\xEDt\xF2s\xED Customer").trim(),
    picture: claims.picture ? String(claims.picture) : void 0
  };
}
async function createGoogleAuthUrl(params) {
  const diag = getGoogleOAuthDiagnostics();
  const creds = getGoogleOAuthCredentials();
  if (!creds) {
    throw new AppError(
      503,
      "GOOGLE_AUTH_UNCONFIGURED",
      `Google Sign-In is not configured (${diag.missing.join(", ")} missing on the server). Use email sign-in or configure server OAuth credentials.`
    );
  }
  const db = getDb();
  const state = crypto18.randomBytes(24).toString("base64url");
  const nonce = crypto18.randomBytes(24).toString("base64url");
  const codeVerifier = crypto18.randomBytes(32).toString("base64url");
  const codeChallenge = crypto18.createHash("sha256").update(codeVerifier).digest("base64url");
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAtIso = new Date(nowMs + 10 * 60 * 1e3).toISOString();
  const flowMode = params.flowMode === "redirect" ? "redirect" : "popup";
  const safeAppRedirect = flowMode === "redirect" ? normalizeSafeMobileAppRedirect(params.appRedirect ?? params.returnRoute) : null;
  const safeRoute = normalizeSafeReturnRoute(params.returnRoute);
  const persistedReturnTarget = safeAppRedirect ?? safeRoute;
  let validIntentId = null;
  if (params.intentId) {
    const intentRow = await db.queryOne("SELECT id FROM purchase_intents WHERE id = $1 LIMIT 1", [
      params.intentId
    ]);
    if (intentRow) validIntentId = intentRow.id;
  }
  await db.execute(
    `INSERT INTO oauth_states (
      state, nonce, code_verifier, redirect_uri, return_route, intent_id, flow_mode, expires_at, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [state, nonce, codeVerifier, params.redirectUri, persistedReturnTarget, validIntentId, flowMode, expiresAtIso, nowIso]
  );
  const authParams = new URLSearchParams({
    client_id: creds.clientId,
    redirect_uri: params.redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    prompt: "select_account"
  });
  return {
    url: `https://accounts.google.com/o/oauth2/v2/auth?${authParams.toString()}`,
    state
  };
}
async function handleGoogleCallback(query, deps = {}) {
  const db = getDb();
  const stateParam = typeof query.state === "string" ? query.state.trim() : "";
  if (!stateParam) {
    await recordAuditLogSafe({
      action: "GOOGLE_AUTH_FAILURE",
      entityType: "OAUTH",
      entityId: "missing_state",
      outcome: "FAILURE",
      requestId: deps.requestId,
      details: "Missing OAuth state parameter on callback."
    });
    return {
      status: "ERROR",
      intentId: null,
      returnRoute: "home",
      flowMode: "popup",
      message: "Missing OAuth state parameter. Please try signing in with Google again."
    };
  }
  const consumedState = await db.queryOne(
    `UPDATE oauth_states
     SET consumed_at = NOW()
     WHERE state = $1 AND consumed_at IS NULL AND expires_at > NOW()
     RETURNING state, nonce, code_verifier, redirect_uri, return_route, intent_id, flow_mode`,
    [stateParam]
  );
  if (!consumedState) {
    const existing = await db.queryOne(
      "SELECT consumed_at, expires_at, flow_mode, return_route FROM oauth_states WHERE state = $1 LIMIT 1",
      [stateParam]
    );
    const existingFlowMode = existing?.flow_mode === "redirect" ? "redirect" : "popup";
    const existingAppRedirect = existingFlowMode === "redirect" ? normalizeSafeMobileAppRedirect(existing?.return_route) : null;
    const isExpired = Boolean(existing && !existing.consumed_at && new Date(existing.expires_at).getTime() <= Date.now());
    await recordAuditLogSafe({
      action: "GOOGLE_AUTH_FAILURE",
      entityType: "OAUTH",
      entityId: existing ? isExpired ? "expired_state" : "replayed_state" : "invalid_state",
      outcome: "FAILURE",
      requestId: deps.requestId,
      details: isExpired ? "Google OAuth state expired before callback." : existing ? "Google OAuth state replay attempt blocked." : "Invalid or unknown Google OAuth state."
    });
    if (isExpired) {
      return {
        status: "ERROR",
        intentId: null,
        returnRoute: "home",
        appRedirectUrl: existingAppRedirect,
        flowMode: existingFlowMode,
        message: "Google sign-in timed out. Please try again."
      };
    }
    return {
      status: "ERROR",
      intentId: null,
      returnRoute: "home",
      appRedirectUrl: existingAppRedirect,
      flowMode: existingFlowMode,
      message: "This Google sign-in link has already been used or is invalid. Please try again."
    };
  }
  const flowMode = consumedState.flow_mode === "redirect" ? "redirect" : "popup";
  const appRedirectUrl = flowMode === "redirect" ? normalizeSafeMobileAppRedirect(consumedState.return_route) : null;
  const safeRoute = normalizeSafeReturnRoute(consumedState.return_route);
  if (query.error) {
    await recordAuditLogSafe({
      action: "GOOGLE_AUTH_FAILURE",
      entityType: "OAUTH",
      entityId: String(query.error),
      outcome: "FAILURE",
      requestId: deps.requestId,
      details: `Google returned OAuth error: ${query.error}`
    });
    if (query.error === "access_denied") {
      return {
        status: "CANCELLED",
        intentId: consumedState.intent_id,
        returnRoute: safeRoute,
        appRedirectUrl,
        flowMode,
        message: "Google sign-in was cancelled. Your selection is still right here."
      };
    }
    return {
      status: "ERROR",
      intentId: consumedState.intent_id,
      returnRoute: safeRoute,
      appRedirectUrl,
      flowMode,
      message: `Google sign-in could not complete (${query.error}).`
    };
  }
  const codeParam = typeof query.code === "string" ? query.code.trim() : "";
  if (!codeParam) {
    await recordAuditLogSafe({
      action: "GOOGLE_AUTH_FAILURE",
      entityType: "OAUTH",
      entityId: "missing_code",
      outcome: "FAILURE",
      requestId: deps.requestId,
      details: "Google authorization code missing on callback."
    });
    return {
      status: "ERROR",
      intentId: consumedState.intent_id,
      returnRoute: safeRoute,
      appRedirectUrl,
      flowMode,
      message: "Google authorization code missing."
    };
  }
  const creds = getGoogleOAuthCredentials();
  if (!creds) {
    return {
      status: "ERROR",
      intentId: consumedState.intent_id,
      returnRoute: safeRoute,
      appRedirectUrl,
      flowMode,
      message: "Google Sign-In credentials are not configured on the server."
    };
  }
  try {
    const fetchFn = deps.fetchFn || fetch;
    const tokenRes = await fetchFn("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: codeParam,
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        redirect_uri: consumedState.redirect_uri,
        grant_type: "authorization_code",
        code_verifier: consumedState.code_verifier
      }).toString()
    });
    const tokenJson = await tokenRes.json();
    if (!tokenRes.ok || !tokenJson.id_token) {
      if (tokenJson.error === "redirect_uri_mismatch") {
        throw new UnauthorizedError(
          `Google redirect URI mismatch (${consumedState.redirect_uri}). Add this exact callback URI to Google Cloud Console.`
        );
      }
      if (tokenJson.error === "invalid_client") {
        throw new UnauthorizedError(
          "Google OAuth client credentials were rejected. Verify GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET on the server."
        );
      }
      throw new UnauthorizedError(tokenJson.error_description || "Google rejected the authorization exchange.");
    }
    const identity = deps.verifyIdTokenFn ? await deps.verifyIdTokenFn(tokenJson.id_token, consumedState.nonce, creds.clientId) : await verifyGoogleIdTokenWithJwks(tokenJson.id_token, consumedState.nonce, creds.clientId, fetchFn);
    if (!identity.emailVerified) {
      throw new ForbiddenError("Please verify your Google email address before signing in to N\xEDt\xF2s\xED.");
    }
    const result = await withTransaction(async (tx) => {
      const txNow = (/* @__PURE__ */ new Date()).toISOString();
      let userId = null;
      let isNewAccount = false;
      let linkedExistingAccount = false;
      const existingOauth = await tx.queryOne(
        "SELECT id, user_id FROM oauth_accounts WHERE provider = 'GOOGLE' AND provider_subject = $1 LIMIT 1",
        [identity.sub]
      );
      if (existingOauth) {
        const userRow = await tx.queryOne(
          "SELECT id, is_suspended FROM users WHERE id = $1 LIMIT 1",
          [existingOauth.user_id]
        );
        if (!userRow || toBool(userRow.is_suspended)) {
          throw new ForbiddenError("This account has been suspended by N\xEDt\xF2s\xED Operations.");
        }
        userId = userRow.id;
        await tx.execute("UPDATE oauth_accounts SET email = $1, avatar_url = $2, updated_at = $3 WHERE id = $4", [
          identity.email,
          identity.picture || null,
          txNow,
          existingOauth.id
        ]);
      } else {
        const existingUser = await tx.queryOne(
          "SELECT id, role, is_suspended FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1",
          [identity.email]
        );
        if (existingUser) {
          if (toBool(existingUser.is_suspended)) {
            throw new ForbiddenError("This account has been suspended by N\xEDt\xF2s\xED Operations.");
          }
          const boundGoogle = await tx.queryOne(
            "SELECT provider_subject FROM oauth_accounts WHERE user_id = $1 AND provider = 'GOOGLE' LIMIT 1",
            [existingUser.id]
          );
          if (boundGoogle && boundGoogle.provider_subject !== identity.sub) {
            throw new ForbiddenError(
              "This account is already linked to a different Google identity. Sign in with that Google account or email password."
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
            [txNow, existingUser.id]
          );
          if (!boundGoogle) {
            await tx.execute(
              `INSERT INTO oauth_accounts (id, user_id, provider, provider_subject, email, email_verified, avatar_url, created_at, updated_at)
               VALUES ($1, $2, 'GOOGLE', $3, $4, TRUE, $5, $6, $7)`,
              [
                crypto18.randomUUID(),
                existingUser.id,
                identity.sub,
                identity.email,
                identity.picture || null,
                txNow,
                txNow
              ]
            );
          }
        } else {
          userId = crypto18.randomUUID();
          isNewAccount = true;
          await tx.execute(
            `INSERT INTO users (
              id, email, password_hash, full_name, phone, role, default_area, saved_address,
              email_verified, email_verified_at, created_at, updated_at
            ) VALUES ($1, $2, '!OAUTH_GOOGLE_ONLY!', $3, '', 'CUSTOMER', 'Oke-Fia', '', TRUE, $4, $4, $5)`,
            [userId, identity.email, identity.name, txNow, txNow]
          );
          await tx.execute(
            `INSERT INTO oauth_accounts (id, user_id, provider, provider_subject, email, email_verified, avatar_url, created_at, updated_at)
             VALUES ($1, $2, 'GOOGLE', $3, $4, TRUE, $5, $6, $7)`,
            [crypto18.randomUUID(), userId, identity.sub, identity.email, identity.picture || null, txNow, txNow]
          );
        }
      }
      if (consumedState.intent_id) {
        await tx.execute("UPDATE purchase_intents SET user_id = COALESCE(user_id, $1), updated_at = $2 WHERE id = $3", [
          userId,
          txNow,
          consumedState.intent_id
        ]);
      }
      const handoffCode = crypto18.randomBytes(32).toString("base64url");
      const codeHash = hashOAuthCode(handoffCode);
      const handoffExpires = new Date(Date.now() + 2 * 60 * 1e3).toISOString();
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
          txNow
        ]
      );
      return { handoffCode, userId, isNewAccount, linkedExistingAccount };
    });
    if (result.isNewAccount) {
      await createNotificationSafe({
        userId: result.userId,
        title: "Welcome to N\xEDt\xF2s\xED Osogbo",
        message: "Your Google account is ready. Add a phone number at checkout so riders and pharmacists can reach you.",
        category: "SYSTEM"
      });
    }
    await trackAnalyticsEvent("google_auth_completed", "CUSTOMER", {
      isNewAccount: result.isNewAccount,
      linkedExistingAccount: result.linkedExistingAccount
    });
    return {
      status: "SUCCESS",
      handoffCode: result.handoffCode,
      intentId: consumedState.intent_id,
      returnRoute: safeRoute,
      appRedirectUrl,
      flowMode
    };
  } catch (err) {
    await recordAuditLogSafe({
      action: "GOOGLE_AUTH_FAILURE",
      entityType: "OAUTH",
      entityId: consumedState.state,
      outcome: "FAILURE",
      requestId: deps.requestId,
      details: err instanceof AppError ? err.message : "Google token exchange failed."
    });
    const msg = err instanceof AppError ? err.message : "Unable to complete Google sign-in right now.";
    return {
      status: "ERROR",
      intentId: consumedState.intent_id,
      returnRoute: safeRoute,
      appRedirectUrl,
      flowMode,
      message: msg
    };
  }
}
async function exchangeGoogleHandoff(code, requestId) {
  const trimmed = code.trim();
  if (!trimmed) {
    throw new UnauthorizedError("Missing sign-in exchange code.");
  }
  const db = getDb();
  const codeHash = hashOAuthCode(trimmed);
  const consumed = await db.queryOne(
    `UPDATE oauth_handoffs
     SET consumed_at = NOW()
     WHERE code_hash = $1 AND consumed_at IS NULL AND expires_at > NOW()
     RETURNING code_hash, user_id, intent_id, return_route, is_new_account, linked_existing_account`,
    [codeHash]
  );
  if (!consumed) {
    const existing = await db.queryOne("SELECT user_id, consumed_at, expires_at FROM oauth_handoffs WHERE code_hash = $1 LIMIT 1", [codeHash]);
    const isExpired = Boolean(existing && !existing.consumed_at && new Date(existing.expires_at).getTime() <= Date.now());
    await recordAuditLogSafe({
      actorId: existing?.user_id || "anonymous",
      action: "GOOGLE_AUTH_FAILURE",
      entityType: "OAUTH_HANDOFF",
      entityId: isExpired ? "expired_handoff" : existing ? "replayed_handoff" : "invalid_handoff",
      outcome: "FAILURE",
      requestId,
      details: isExpired ? "OAuth handoff exchange expired before redemption." : existing ? "Duplicate or replayed OAuth handoff exchange blocked." : "Invalid OAuth handoff code rejected."
    });
    if (isExpired) {
      throw new ConflictError("Sign-in session expired. Please sign in with Google again.");
    }
    throw new UnauthorizedError("This sign-in code is invalid or has already been used.");
  }
  const user = await loadAuthUserById(consumed.user_id);
  if (!user) {
    throw new ForbiddenError("Unable to sign in: account is unavailable or suspended.");
  }
  const token = await signAuthToken(user.id, user.role);
  await recordAuditLogSafe({
    actor: user,
    action: "GOOGLE_AUTH_SUCCESS",
    entityType: "USER",
    entityId: user.id,
    outcome: "SUCCESS",
    requestId,
    details: toBool(consumed.is_new_account) ? "Google Sign-In completed (new account)" : toBool(consumed.linked_existing_account) ? "Google Sign-In completed (linked existing account)" : "Google Sign-In completed"
  });
  return {
    token,
    user,
    intentId: consumed.intent_id,
    returnRoute: normalizeSafeReturnRoute(consumed.return_route),
    isNewAccount: toBool(consumed.is_new_account),
    linkedExistingAccount: toBool(consumed.linked_existing_account)
  };
}

// src/server/app.ts
init_env();
init_auth();
init_errorHandler();
init_requestLogger();
init_verificationService();
import express4 from "express";
import crypto29 from "node:crypto";
import fs from "node:fs";
import path3 from "node:path";

// src/server/routes/authRoutes.ts
init_client();
init_auth();
import crypto19 from "node:crypto";
import { Router } from "express";
import { z as z2 } from "zod";

// src/server/middleware/rateLimit.ts
init_errorHandler();
var buckets = /* @__PURE__ */ new Map();
function rateLimit(options) {
  return (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const actor = req.authUser?.id ? `user:${req.authUser.id}` : ip;
    const key = `${options.keyPrefix}:${actor}`;
    const now = Date.now();
    const existing = buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + options.windowMs });
      next();
      return;
    }
    if (existing.count >= options.maxRequests) {
      const retryAfterSec = Math.ceil((existing.resetAt - now) / 1e3);
      res.setHeader("Retry-After", String(retryAfterSec));
      next(new AppError(429, "RATE_LIMITED", "Too many requests. Please pause briefly and try again."));
      return;
    }
    existing.count += 1;
    next();
  };
}

// src/server/routes/authRoutes.ts
init_errorHandler();
init_requestLogger();
init_demoConfig();

// src/shared/validation.ts
import { z } from "zod";
var OSOGBO_AREAS = [
  "All Osogbo",
  "Oke-Fia",
  "Olaiya",
  "Oja Oba",
  "Alekuwodo",
  "Dada Estate",
  "Ring Road / Lameco",
  "Osunjela"
];
var OSOGBO_OPERATING_AREAS = [
  "Oke-Fia",
  "Olaiya",
  "Oja Oba",
  "Alekuwodo",
  "Dada Estate",
  "Ring Road / Lameco",
  "Osunjela"
];
var ENTITY_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
var entityIdSchema = z.string().trim().min(1, "Identifier is required").max(128, "Identifier is too long").regex(ENTITY_ID_REGEX, "Invalid identifier format");
var optionalEntityIdSchema = z.preprocess(
  (val) => typeof val === "string" && val.trim() === "" ? void 0 : val,
  entityIdSchema.optional()
);
var nullableEntityIdSchema = z.preprocess(
  (val) => val === null || typeof val === "string" && val.trim() === "" ? null : val,
  entityIdSchema.nullable().optional()
);
var registerCustomerSchema = z.object({
  fullName: z.string().trim().min(2, "Enter your full name").max(100),
  email: z.string().trim().email("Enter a valid email address"),
  phone: z.string().trim().min(10, "Enter a valid Nigerian phone number").max(20),
  password: z.string().min(8, "Password must be at least 8 characters").max(128),
  defaultArea: z.string().trim().min(2).max(60).default("Oke-Fia"),
  savedAddress: z.string().trim().max(240).optional().default("")
});
var registerMerchantSchema = z.object({
  fullName: z.string().trim().min(2).max(100),
  email: z.string().trim().email(),
  phone: z.string().trim().min(10).max(20),
  password: z.string().min(8).max(128),
  businessName: z.string().trim().min(2, "Enter business name").max(120),
  businessType: z.enum(["PHARMACY", "RESTAURANT", "LOCAL_BUSINESS"]).default("RESTAURANT"),
  area: z.string().trim().min(2).max(60).optional().default("Oke-Fia"),
  address: z.string().trim().min(3).max(240).optional().default("Osogbo"),
  landmark: z.string().trim().max(160).optional().default(""),
  pcnLicenseRef: z.string().trim().max(80).optional().default(""),
  superintendentPharmacist: z.string().trim().max(100).optional().default("")
});
function normalizeCollapsedWhitespace(value) {
  return value.trim().replace(/\s+/g, " ");
}
function isValidNigerianPhoneNumber(value) {
  const normalized = normalizeCollapsedWhitespace(value);
  const digits = normalized.replace(/[^\d]/g, "");
  return normalized.length <= 24 && digits.length >= 10 && digits.length <= 15;
}
function optionalTrimmedStringWhenPresent(schema) {
  return z.preprocess(
    (val) => {
      if (val === void 0 || val === null) return void 0;
      if (typeof val === "string") {
        const trimmed = val.trim();
        return trimmed === "" ? void 0 : trimmed;
      }
      return val;
    },
    schema.optional()
  );
}
var optionalRiderPhoneWhenPresent = z.preprocess(
  (val) => {
    if (val === void 0 || val === null) return void 0;
    if (typeof val === "string") {
      const normalized = normalizeCollapsedWhitespace(val);
      return normalized === "" ? void 0 : normalized;
    }
    return val;
  },
  z.string().refine(isValidNigerianPhoneNumber, {
    message: "Enter a valid 10\u201315 digit emergency contact phone number."
  }).optional()
);
var registerRiderSchema = z.object({
  fullName: z.string().trim().min(2, "Enter your full legal name").max(100),
  email: z.string().trim().email("Enter a valid email address").max(160),
  phone: z.string().trim().transform((v) => v.replace(/\s+/g, " ")).pipe(
    z.string().refine(isValidNigerianPhoneNumber, {
      message: "Enter a valid Nigerian phone number (10\u201315 digits)."
    })
  ),
  password: z.string().min(8, "Password must be at least 8 characters").max(128).optional(),
  residentialAddress: z.string().trim().max(240).optional().default(""),
  operatingArea: z.string().trim().min(2, "Select your preferred Osogbo operating area").max(60).optional().default("Oke-Fia"),
  vehicleType: z.literal("MOTORCYCLE").default("MOTORCYCLE"),
  plateNumber: z.string().trim().max(24).optional().default(""),
  vehicleModel: z.string().trim().max(80).optional().default("Motorcycle"),
  emergencyContactName: z.string().trim().max(100).optional().default(""),
  emergencyContactPhone: z.string().trim().max(24).optional().default("")
});
var updateRiderProfileSchema = z.object({
  fullName: z.string().trim().min(2, "Enter your full legal name (at least 2 characters).").max(100, "Full name must be 100 characters or fewer.").optional(),
  phone: z.string().trim().transform(normalizeCollapsedWhitespace).pipe(
    z.string().refine(isValidNigerianPhoneNumber, {
      message: "Enter a valid Nigerian phone number (10\u201315 digits)."
    })
  ).optional(),
  residentialAddress: optionalTrimmedStringWhenPresent(
    z.string().min(5, "Residential address must be at least 5 characters.").max(240, "Residential address must be 240 characters or fewer.")
  ),
  operatingArea: z.string().trim().refine(
    (val) => OSOGBO_OPERATING_AREAS.includes(val),
    { message: "Select a valid Osogbo operating area." }
  ).optional(),
  plateNumber: optionalTrimmedStringWhenPresent(
    z.string().min(4, "Plate number must be at least 4 characters.").max(24, "Plate number must be 24 characters or fewer.")
  ),
  vehicleModel: z.string().trim().min(2, "Enter your motorcycle model (at least 2 characters).").max(80, "Motorcycle model must be 80 characters or fewer.").optional(),
  emergencyContactName: optionalTrimmedStringWhenPresent(
    z.string().min(2, "Emergency contact name must be at least 2 characters.").max(100, "Emergency contact name must be 100 characters or fewer.")
  ),
  emergencyContactPhone: optionalRiderPhoneWhenPresent
});
var riderLocationUpdateSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracyMeters: z.number().min(0).max(5e3).default(15),
  headingDegrees: z.number().min(0).max(360).nullable().optional().default(null),
  speedMps: z.number().min(0).max(80).nullable().optional().default(null),
  recordedAt: z.string().datetime().optional(),
  activeDeliveryId: nullableEntityIdSchema
});
var riderOnlineSchema = z.object({
  locationPermissionGranted: z.boolean(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  accuracyMeters: z.number().min(0).max(5e3).optional()
});
var riderOfferDeclineSchema = z.object({
  reason: z.string().trim().max(240).optional().default("Rider declined offer")
});
var riderDeliveryActionSchema = z.object({
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  proofNote: z.string().trim().max(240).optional(),
  confirmationCode: z.string().trim().max(24).optional()
});
var riderIssueReportSchema = z.object({
  issueType: z.enum([
    "MERCHANT_NOT_READY",
    "CUSTOMER_UNAVAILABLE",
    "INCORRECT_ADDRESS",
    "VEHICLE_ISSUE",
    "OTHER"
  ]),
  details: z.string().trim().min(4, "Describe the delivery issue").max(400)
});
var riderEmergencySchema = z.object({
  incidentType: z.enum([
    "ACCIDENT",
    "MEDICAL",
    "VEHICLE_BREAKDOWN",
    "SECURITY_THREAT",
    "PHARMACY_URGENT_ISSUE"
  ]),
  severity: z.enum(["HIGH", "CRITICAL"]).default("CRITICAL"),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  description: z.string().trim().min(4, "Provide a brief emergency note").max(500),
  deliveryId: nullableEntityIdSchema
});
var adminReviewRiderSchema = z.object({
  decision: z.enum(["APPROVED", "REJECTED", "SUSPENDED"]),
  reason: z.string().trim().min(3, "Provide a review or audit reason").max(300)
});
var loginSchema = z.object({
  email: z.string().trim().email("Enter a valid email address"),
  password: z.string().min(1, "Password is required")
});
var updateProfileSchema = z.object({
  fullName: z.string().trim().min(2).max(100),
  phone: z.union([z.literal(""), z.string().trim().min(10, "Enter a valid Nigerian phone number").max(20)]),
  defaultArea: z.string().trim().min(2).max(60),
  savedAddress: z.string().trim().max(240),
  notifySms: z.boolean(),
  notifyEmail: z.boolean()
});
var createEnquirySchema = z.object({
  businessId: entityIdSchema,
  pharmacyProductId: nullableEntityIdSchema,
  requestedQuery: z.string().trim().min(2, "Specify the product name or formulation").max(160),
  quantityRequested: z.number().int().min(1).max(20),
  customerNote: z.string().trim().max(320).optional().default(""),
  fulfilmentPreference: z.enum(["COLLECTION", "DELIVERY"])
});
var respondEnquirySchema = z.object({
  status: z.enum(["CONFIRMED_AVAILABLE", "UNAVAILABLE", "RESPONDED"]),
  quotedPriceNaira: z.number().min(0).max(2e6).nullable().optional(),
  collectionReadyText: z.string().trim().max(120).optional().default("Ready within 15 minutes at counter"),
  eligibleForLocalDelivery: z.boolean().default(false),
  pharmacistNote: z.string().trim().min(2, "Add a short confirmation note").max(400)
});
var createOrderSchema = z.object({
  businessId: entityIdSchema,
  orderCategory: z.enum(["PHARMACY", "RESTAURANT"]).optional(),
  fulfilmentMethod: z.enum(["DELIVERY", "COLLECTION"]),
  deliveryArea: z.string().trim().min(2).max(60),
  deliveryAddress: z.string().trim().min(4, "Enter your delivery address or collection note").max(240),
  deliveryInstructions: z.string().trim().max(240).optional().default(""),
  prescriptionReference: z.string().trim().max(160).optional().default(""),
  customerPhone: z.string().trim().min(10, "Enter a valid Nigerian phone number").max(20).optional(),
  idempotencyKey: z.string().trim().min(8).max(100).optional(),
  intentId: optionalEntityIdSchema,
  paymentProvider: z.enum(["FLUTTERWAVE", "PAYSTACK"]).default("FLUTTERWAVE"),
  items: z.array(
    z.object({
      menuItemId: optionalEntityIdSchema,
      pharmacyProductId: optionalEntityIdSchema,
      quantity: z.number().int().min(1).max(25)
    }).refine((item) => Boolean(item.menuItemId || item.pharmacyProductId), {
      message: "Each order item must reference a menu item or pharmacy product"
    })
  ).min(1, "Add at least one item to your order")
});
var updateOrderStatusSchema = z.object({
  nextStatus: z.enum([
    "AWAITING_PHARMACY_CONFIRMATION",
    "AWAITING_PRESCRIPTION_VERIFICATION",
    "ACCEPTED",
    "PREPARING",
    "READY",
    "READY_FOR_COLLECTION",
    "READY_FOR_DISPATCH",
    "OUT_FOR_DELIVERY",
    "DELIVERED",
    "REJECTED",
    "CANCELLED",
    "REFUND_PENDING",
    "REFUNDED"
  ]),
  note: z.string().trim().max(240).optional().default(""),
  verifyPrescription: z.boolean().optional()
});
var createPharmacyProductSchema = z.object({
  name: z.string().trim().min(2).max(140),
  brand: z.string().trim().max(100).optional().default(""),
  genericName: z.string().trim().max(140).optional().default(""),
  description: z.string().trim().max(400).optional().default(""),
  strengthOrPack: z.string().trim().min(1).max(80),
  category: z.string().trim().min(2).max(80),
  requiresPharmacistReview: z.boolean().default(false),
  availabilityConfidence: z.enum([
    "PROVIDER_CONFIRMED",
    "AWAITING_CONFIRMATION",
    "UNVERIFIED",
    "UNAVAILABLE"
  ]),
  indicativePriceNaira: z.number().min(50).max(2e6).nullable().optional(),
  stockQuantity: z.number().int().min(0).max(5e3).default(10),
  notes: z.string().trim().max(240).optional().default("")
});
var adminClassifyProductSchema = z.object({
  regulatoryClassification: z.enum([
    "ELIGIBLE_ORDINARY",
    "REQUIRES_PHARMACIST_REVIEW",
    "REQUIRES_PRESCRIPTION",
    "PROHIBITED_CONTROLLED",
    "NOT_APPROVED"
  ]),
  listingStatus: z.enum(["ACTIVE", "PAUSED", "PENDING_ADMIN_APPROVAL"]),
  reason: z.string().trim().min(3).max(240)
});
var createMenuItemSchema = z.object({
  menuCategory: z.string().trim().min(2).max(60),
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().min(4).max(280),
  priceNaira: z.number().min(100).max(5e5),
  prepTimeMinutes: z.number().int().min(5).max(180).default(20),
  isAvailable: z.boolean().default(true),
  dietaryNote: z.string().trim().max(80).optional().default("")
});
var updateBusinessProfileSchema = z.object({
  tagline: z.string().trim().min(4).max(160),
  description: z.string().trim().min(10).max(600),
  phone: z.string().trim().min(10).max(20),
  address: z.string().trim().min(5).max(240),
  landmark: z.string().trim().max(160),
  area: z.string().trim().min(2).max(60)
});
var updateBusinessHoursSchema = z.object({
  hours: z.array(
    z.object({
      dayOfWeek: z.number().int().min(0).max(6),
      openTime: z.string().regex(/^\d{2}:\d{2}$/),
      closeTime: z.string().regex(/^\d{2}:\d{2}$/),
      isClosed: z.boolean()
    })
  ).length(7)
});
var createSupportTicketSchema = z.object({
  subject: z.string().trim().min(4).max(140),
  category: z.enum(["ENQUIRY_ISSUE", "ORDER_DELIVERY", "VERIFICATION", "PAYMENT", "GENERAL"]),
  description: z.string().trim().min(10).max(800)
});
var submitBusinessVerificationSchema = z.object({
  businessName: z.string().trim().min(2, "Enter your business name").max(120),
  businessCategory: z.enum(["PHARMACY", "RESTAURANT", "RETAIL", "OTHER_LOCAL_BUSINESS"]),
  address: z.string().trim().min(5, "Enter your street address or operating location").max(240),
  area: z.string().trim().min(2, "Select your Osogbo operating area").max(60).default("Oke-Fia"),
  phone: z.string().trim().min(10, "Enter a valid business phone number").max(20),
  photoIds: z.array(entityIdSchema).min(1, "Upload at least one photograph of your physical business premises").max(5, "Attach up to 5 photographs"),
  pcnLicenseRef: z.string().trim().max(80).optional().default(""),
  superintendentPharmacist: z.string().trim().max(100).optional().default("")
});
var adminVerifyBusinessSchema = z.object({
  verificationStatus: z.enum([
    "VERIFIED",
    "PENDING",
    "PENDING_REVIEW",
    "UNVERIFIED",
    "REJECTED",
    "RESUBMISSION_REQUIRED",
    "SUSPENDED"
  ]),
  hoursVerified: z.boolean().default(true),
  reviewNote: z.string().trim().min(3, "Enter a review note for audit history").max(300)
});
var createPurchaseIntentSchema = z.object({
  intentType: z.enum(["DIRECT_CHECKOUT", "CART_CHECKOUT", "PHARMACY_ENQUIRY"]),
  returnRoute: z.enum(["home", "search", "pharmacies", "restaurants", "business-detail", "account"]).default("business-detail"),
  businessId: entityIdSchema,
  businessSlug: z.string().trim().min(2).max(160),
  fulfilmentMethod: z.enum(["DELIVERY", "COLLECTION"]).default("DELIVERY"),
  deliveryArea: z.string().trim().max(60).optional(),
  deliveryAddress: z.string().trim().max(240).optional(),
  deliveryInstructions: z.string().trim().max(240).optional(),
  prescriptionReference: z.string().trim().max(160).optional(),
  paymentProvider: z.enum(["FLUTTERWAVE", "PAYSTACK"]).optional(),
  items: z.array(
    z.object({
      kind: z.enum(["MENU_ITEM", "PHARMACY_PRODUCT"]),
      id: entityIdSchema,
      name: z.string().trim().min(1).max(160),
      subtitle: z.string().trim().max(160).optional(),
      unitPriceKobo: z.number().int().min(0),
      quantity: z.number().int().min(1).max(25),
      imageUrl: z.string().trim().max(400).nullable().optional()
    })
  ).optional(),
  enquiry: z.object({
    pharmacyProductId: nullableEntityIdSchema,
    requestedQuery: z.string().trim().min(2).max(160),
    quantityRequested: z.number().int().min(1).max(20),
    customerNote: z.string().trim().max(320).default(""),
    fulfilmentPreference: z.enum(["COLLECTION", "DELIVERY"])
  }).optional()
});
var otpCodeSchema = z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit verification code sent to your email");
var verifyEmailOtpSchema = z.object({
  email: z.string().trim().email("Enter a valid email address"),
  code: otpCodeSchema
});
var resendVerificationOtpSchema = z.object({
  email: z.string().trim().email("Enter a valid email address")
});
var forgotPasswordRequestSchema = z.object({
  email: z.string().trim().email("Enter a valid email address")
});
var forgotPasswordVerifySchema = z.object({
  email: z.string().trim().email("Enter a valid email address"),
  code: otpCodeSchema
});
var forgotPasswordResetSchema = z.object({
  email: z.string().trim().email("Enter a valid email address"),
  code: otpCodeSchema,
  newPassword: z.string().min(8, "New password must be at least 8 characters").max(128)
});

// src/server/routes/authRoutes.ts
init_jobScheduler();
init_adminService();
init_betterAuthBridge();
init_emailService();
init_otpAuthService();
var authRouter = Router();
var authLimiter = rateLimit({ keyPrefix: "auth", windowMs: 6e4, maxRequests: 30 });
authRouter.post(
  "/register",
  authLimiter,
  asyncHandler(async (req, res) => {
    rejectIfAuthenticated(req, "register a new customer account");
    const input = registerCustomerSchema.parse(req.body);
    const normalizedEmail = input.email.toLowerCase();
    const requestIp = req.ip || req.socket.remoteAddress || null;
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    const userId = await withTransaction(async (tx) => {
      const existing = await tx.queryOne(
        "SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1",
        [normalizedEmail]
      );
      if (existing) {
        throw new ConflictError("An account with this email already exists.");
      }
      const id = crypto19.randomUUID();
      await tx.execute(
        `INSERT INTO users (
          id, email, password_hash, full_name, phone, role, default_area, saved_address,
          email_verified, email_verified_at, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, 'CUSTOMER', $6, $7, FALSE, NULL, $8, $9)`,
        [
          id,
          normalizedEmail,
          hashPassword(input.password),
          input.fullName,
          input.phone,
          input.defaultArea,
          input.savedAddress,
          nowIso,
          nowIso
        ]
      );
      const { code } = await issueOtpCodeRecord(tx, {
        userId: id,
        email: normalizedEmail,
        purpose: "EMAIL_VERIFY",
        ip: requestIp,
        requestId: req.requestId,
        skipCooldown: true
      });
      await sendEmailVerificationOtp({
        to: normalizedEmail,
        fullName: input.fullName,
        code,
        accountTypeLabel: formatRoleAccountLabel("CUSTOMER"),
        expiresMinutes: OTP_TTL_MINUTES,
        requestId: req.requestId
      });
      return id;
    });
    await recordAuditLogSafe({
      actorId: userId,
      actorEmail: normalizedEmail,
      actorRole: "CUSTOMER",
      action: "USER_REGISTERED_PENDING_VERIFICATION",
      entityType: "USER",
      entityId: userId,
      outcome: "SUCCESS",
      requestId: req.requestId,
      details: "Customer account created; awaiting email OTP verification",
      metadata: { role: "CUSTOMER", area: input.defaultArea }
    });
    const payload = {
      requiresEmailVerification: true,
      email: normalizedEmail,
      role: "CUSTOMER",
      expiresInSeconds: OTP_TTL_SECONDS,
      resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
      message: `We sent a 6-digit verification code to ${normalizedEmail}. Verify your email to activate your account.`
    };
    res.status(201).json(payload);
  })
);
authRouter.post(
  "/register-merchant",
  authLimiter,
  asyncHandler(async (req, res) => {
    rejectIfAuthenticated(req, "register a new business account");
    const input = registerMerchantSchema.parse(req.body);
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    const normalizedEmail = input.email.toLowerCase();
    const requestIp = req.ip || req.socket.remoteAddress || null;
    const { userId, bizId } = await withTransaction(async (tx) => {
      const existing = await tx.queryOne(
        "SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1",
        [normalizedEmail]
      );
      if (existing) {
        throw new ConflictError("An account with this email already exists.");
      }
      const newUserId = crypto19.randomUUID();
      const orgId = crypto19.randomUUID();
      const newBizId = crypto19.randomUUID();
      const baseSlug = input.businessName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
      const slug = `${baseSlug || "business"}-${crypto19.randomInt(100, 999)}`;
      await tx.execute(
        `INSERT INTO users (
          id, email, password_hash, full_name, phone, role, default_area, saved_address,
          email_verified, email_verified_at, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, 'MERCHANT_OWNER', $6, '', FALSE, NULL, $7, $8)`,
        [newUserId, normalizedEmail, hashPassword(input.password), input.fullName, input.phone, input.area, nowIso, nowIso]
      );
      await tx.execute("INSERT INTO organisations (id, name, slug, created_at) VALUES ($1, $2, $3, $4)", [
        orgId,
        input.businessName,
        `${slug}-org`,
        nowIso
      ]);
      await tx.execute(
        "INSERT INTO organisation_memberships (id, organisation_id, user_id, role, created_at) VALUES ($1, $2, $3, 'MERCHANT_OWNER', $4)",
        [crypto19.randomUUID(), orgId, newUserId, nowIso]
      );
      const defaultHero = input.businessType === "PHARMACY" ? "/images/pharm_oluyole_store.jpg" : input.businessType === "RESTAURANT" ? "/images/rest_oriolokun_dining.jpg" : "/images/local_odua_botanical.jpg";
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
          input.businessType === "PHARMACY" ? "Community Pharmacy" : input.businessType === "RESTAURANT" ? "Independent Kitchen" : "Local Business",
          "Newly registered Osogbo business awaiting verification.",
          "Complete business verification from your dashboard to go live in public discovery.",
          input.pcnLicenseRef || null,
          input.superintendentPharmacist || null,
          input.area,
          input.address,
          input.landmark,
          input.phone,
          normalizedEmail,
          defaultHero,
          nowIso,
          nowIso
        ]
      );
      for (let day = 0; day < 7; day++) {
        await tx.execute(
          "INSERT INTO business_hours (id, business_id, day_of_week, open_time, close_time, is_closed) VALUES ($1, $2, $3, $4, $5, FALSE)",
          [crypto19.randomUUID(), newBizId, day, "08:30", "20:30"]
        );
      }
      const { code } = await issueOtpCodeRecord(tx, {
        userId: newUserId,
        email: normalizedEmail,
        purpose: "EMAIL_VERIFY",
        ip: requestIp,
        requestId: req.requestId,
        skipCooldown: true
      });
      await sendEmailVerificationOtp({
        to: normalizedEmail,
        fullName: input.fullName,
        code,
        accountTypeLabel: formatRoleAccountLabel("MERCHANT_OWNER"),
        expiresMinutes: OTP_TTL_MINUTES,
        requestId: req.requestId
      });
      return { userId: newUserId, bizId: newBizId };
    });
    await recordAuditLogSafe({
      actorId: userId,
      actorEmail: normalizedEmail,
      actorRole: "MERCHANT_OWNER",
      action: "USER_REGISTERED_PENDING_VERIFICATION",
      entityType: "USER",
      entityId: userId,
      outcome: "SUCCESS",
      requestId: req.requestId,
      details: "Merchant owner account created; awaiting email OTP verification"
    });
    await recordAuditLogSafe({
      actorId: userId,
      actorEmail: normalizedEmail,
      actorRole: "MERCHANT_OWNER",
      action: "BUSINESS_REGISTERED",
      entityType: "BUSINESS",
      entityId: bizId,
      outcome: "SUCCESS",
      requestId: req.requestId,
      details: `Registered ${input.businessName} (${input.businessType})`,
      metadata: { businessType: input.businessType, area: input.area }
    });
    const payload = {
      requiresEmailVerification: true,
      email: normalizedEmail,
      role: "MERCHANT_OWNER",
      expiresInSeconds: OTP_TTL_SECONDS,
      resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
      message: `We sent a 6-digit verification code to ${normalizedEmail}. Verify your email to access your business portal.`
    };
    res.status(201).json(payload);
  })
);
authRouter.post(
  "/verify-email-otp",
  authLimiter,
  asyncHandler(async (req, res) => {
    rejectIfAuthenticated(req, "verify a different account");
    const input = verifyEmailOtpSchema.parse(req.body);
    const normalizedEmail = input.email.toLowerCase();
    const { userId } = await verifyOtpCode({
      email: normalizedEmail,
      code: input.code,
      purpose: "EMAIL_VERIFY",
      consumeOnSuccess: true,
      requestId: req.requestId
    });
    const db = getDb();
    await db.execute(
      `UPDATE users
       SET email_verified = TRUE,
           email_verified_at = COALESCE(email_verified_at, NOW()),
           updated_at = NOW()
       WHERE id = $1`,
      [userId]
    );
    const user = await loadAuthUserById(userId);
    if (!user) {
      throw new ForbiddenError("Unable to activate account. Please contact N\xEDt\xF2s\xED support.");
    }
    if (user.role === "RIDER") {
      await createNotificationSafe({
        userId: user.id,
        title: "Rider Profile Created",
        message: "Upload a clear photograph of your motorcycle to submit for N\xEDt\xF2s\xED verification.",
        category: "SYSTEM"
      });
    } else if (user.role === "CUSTOMER") {
      await createNotificationSafe({
        userId: user.id,
        title: "Welcome to N\xEDt\xF2s\xED Osogbo",
        message: "Your email is verified. You can now track pharmacy orders, availability enquiries, and neighbourhood kitchen deliveries.",
        category: "SYSTEM"
      });
    }
    const token = await signAuthToken(user.id, user.role);
    setSessionCookie(req, res, token);
    await recordAuditLogSafe({
      actor: user,
      action: "EMAIL_VERIFIED",
      entityType: "USER",
      entityId: user.id,
      outcome: "SUCCESS",
      requestId: req.requestId,
      details: `Email verified via 6-digit OTP (${user.role})`
    });
    res.json({ token, user });
  })
);
authRouter.post(
  "/resend-verification-otp",
  authLimiter,
  asyncHandler(async (req, res) => {
    const input = resendVerificationOtpSchema.parse(req.body);
    const normalizedEmail = input.email.toLowerCase();
    const requestIp = req.ip || req.socket.remoteAddress || null;
    const db = getDb();
    const userRow = await db.queryOne(
      "SELECT id, full_name, role, email_verified, is_suspended FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1",
      [normalizedEmail]
    );
    if (userRow && !toBool(userRow.email_verified) && !toBool(userRow.is_suspended)) {
      await withTransaction(async (tx) => {
        const { code } = await issueOtpCodeRecord(tx, {
          userId: userRow.id,
          email: normalizedEmail,
          purpose: "EMAIL_VERIFY",
          ip: requestIp,
          requestId: req.requestId
        });
        await sendEmailVerificationOtp({
          to: normalizedEmail,
          fullName: userRow.full_name,
          code,
          accountTypeLabel: formatRoleAccountLabel(userRow.role),
          expiresMinutes: OTP_TTL_MINUTES,
          requestId: req.requestId
        });
      });
    }
    res.json({
      ok: true,
      resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
      message: "If your account is awaiting verification, a new 6-digit code has been sent."
    });
  })
);
authRouter.post(
  "/forgot-password/request",
  authLimiter,
  asyncHandler(async (req, res) => {
    const input = forgotPasswordRequestSchema.parse(req.body);
    const normalizedEmail = input.email.toLowerCase();
    const requestIp = req.ip || req.socket.remoteAddress || null;
    const db = getDb();
    const genericMessage = "If an account matches that email address, we sent a 6-digit verification code to reset your password.";
    const userRow = await db.queryOne(
      `SELECT id, full_name, role, password_hash, is_suspended, is_ussd_guest
       FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
      [normalizedEmail]
    );
    if (userRow && !toBool(userRow.is_suspended) && !toBool(userRow.is_ussd_guest)) {
      if (userRow.password_hash === "!OAUTH_GOOGLE_ONLY!" || !userRow.password_hash) {
        try {
          await sendGoogleOAuthResetNotice({
            to: normalizedEmail,
            fullName: userRow.full_name,
            requestId: req.requestId
          });
        } catch (err) {
          emitStructuredLog("warn", "oauth_reset_notice_failed", {
            requestId: req.requestId,
            message: err instanceof Error ? err.message : String(err)
          });
        }
      } else {
        await withTransaction(async (tx) => {
          const { code } = await issueOtpCodeRecord(tx, {
            userId: userRow.id,
            email: normalizedEmail,
            purpose: "PASSWORD_RESET",
            ip: requestIp,
            requestId: req.requestId
          });
          await sendPasswordResetOtp({
            to: normalizedEmail,
            fullName: userRow.full_name,
            code,
            accountTypeLabel: formatRoleAccountLabel(userRow.role),
            expiresMinutes: OTP_TTL_MINUTES,
            requestId: req.requestId
          });
        });
        await recordAuditLogSafe({
          actorId: userRow.id,
          actorEmail: normalizedEmail,
          actorRole: userRow.role,
          action: "PASSWORD_RESET_OTP_SENT",
          entityType: "USER",
          entityId: userRow.id,
          outcome: "SUCCESS",
          requestId: req.requestId,
          details: "Password reset OTP requested and dispatched"
        });
      }
    }
    res.json({
      ok: true,
      resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
      expiresInSeconds: OTP_TTL_SECONDS,
      message: genericMessage
    });
  })
);
authRouter.post(
  "/forgot-password/verify",
  authLimiter,
  asyncHandler(async (req, res) => {
    const input = forgotPasswordVerifySchema.parse(req.body);
    await verifyOtpCode({
      email: input.email.toLowerCase(),
      code: input.code,
      purpose: "PASSWORD_RESET",
      consumeOnSuccess: false,
      requestId: req.requestId
    });
    res.json({
      valid: true,
      message: "Code verified. Choose a strong new password."
    });
  })
);
authRouter.post(
  "/forgot-password/reset",
  authLimiter,
  asyncHandler(async (req, res) => {
    const input = forgotPasswordResetSchema.parse(req.body);
    const normalizedEmail = input.email.toLowerCase();
    const { userId } = await verifyOtpCode({
      email: normalizedEmail,
      code: input.code,
      purpose: "PASSWORD_RESET",
      consumeOnSuccess: true,
      requestId: req.requestId
    });
    const db = getDb();
    const userRow = await db.queryOne(
      "SELECT id, role, is_suspended FROM users WHERE id = $1 LIMIT 1",
      [userId]
    );
    if (!userRow || toBool(userRow.is_suspended)) {
      throw new ForbiddenError("This account cannot be reset right now.");
    }
    await db.execute("UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2", [
      hashPassword(input.newPassword),
      userRow.id
    ]);
    await invalidateBetterAuthSessionsForUser(userRow.id);
    clearSessionCookie(req, res);
    await createNotificationSafe({
      userId: userRow.id,
      title: "Password updated",
      message: "Your N\xEDt\xF2s\xED password was reset and previous sessions were signed out.",
      category: "SYSTEM"
    });
    await recordAuditLogSafe({
      actorId: userRow.id,
      actorEmail: normalizedEmail,
      actorRole: userRow.role,
      action: "PASSWORD_RESET_COMPLETED",
      entityType: "USER",
      entityId: userRow.id,
      outcome: "SUCCESS",
      requestId: req.requestId,
      details: "Password reset verified by email OTP; all prior sessions revoked"
    });
    res.json({
      ok: true,
      message: "Your password has been updated. All previous sessions have been signed out - sign in with your new password."
    });
  })
);
authRouter.post(
  "/login",
  authLimiter,
  asyncHandler(async (req, res) => {
    rejectIfAuthenticated(req, "sign into a different account");
    const input = loginSchema.parse(req.body);
    const normalizedEmail = input.email.toLowerCase();
    const requestIp = req.ip || req.socket.remoteAddress || null;
    const db = getDb();
    const row = await db.queryOne(
      "SELECT id, full_name, role, password_hash, email_verified, is_suspended FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1",
      [normalizedEmail]
    );
    if (!row || !row.password_hash || !verifyPassword(input.password, row.password_hash)) {
      emitStructuredLog("warn", "login_failed", {
        requestId: req.requestId,
        route: "/api/auth/login",
        errorCategory: "INVALID_CREDENTIALS"
      });
      await recordAuditLogSafe({
        actorId: row?.id || "anonymous",
        actorEmail: normalizedEmail,
        actorRole: "USER",
        action: "LOGIN_FAILURE",
        entityType: "AUTH",
        entityId: "password_login",
        outcome: "FAILURE",
        requestId: req.requestId,
        details: "Invalid email or password sign-in attempt"
      });
      throw new UnauthorizedError("Invalid email or password.");
    }
    if (toBool(row.is_suspended)) {
      await recordAuditLogSafe({
        actorId: row.id,
        actorEmail: normalizedEmail,
        actorRole: "USER",
        action: "LOGIN_FAILURE",
        entityType: "AUTH",
        entityId: row.id,
        outcome: "FAILURE",
        requestId: req.requestId,
        details: "Suspended account login blocked"
      });
      throw new ForbiddenError("This account has been suspended by N\xEDt\xF2s\xED Operations.");
    }
    if (!toBool(row.email_verified)) {
      try {
        await withTransaction(async (tx) => {
          const { code } = await issueOtpCodeRecord(tx, {
            userId: row.id,
            email: normalizedEmail,
            purpose: "EMAIL_VERIFY",
            ip: requestIp,
            requestId: req.requestId
          });
          await sendEmailVerificationOtp({
            to: normalizedEmail,
            fullName: row.full_name,
            code,
            accountTypeLabel: formatRoleAccountLabel(row.role),
            expiresMinutes: OTP_TTL_MINUTES,
            requestId: req.requestId
          });
        });
      } catch {
      }
      throw new AppError(
        403,
        "EMAIL_NOT_VERIFIED",
        "Please verify your email address with the 6-digit code sent to your inbox before signing in.",
        {
          email: normalizedEmail,
          requiresEmailVerification: true,
          resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS
        }
      );
    }
    const user = await loadAuthUserById(row.id);
    if (!user) throw new UnauthorizedError("Unable to load account.");
    const token = await signAuthToken(user.id, user.role);
    setSessionCookie(req, res, token);
    await recordAuditLogSafe({
      actor: user,
      action: "LOGIN_SUCCESS",
      entityType: "USER",
      entityId: user.id,
      outcome: "SUCCESS",
      requestId: req.requestId,
      details: "Password sign-in succeeded"
    });
    res.json({ token, user });
  })
);
authRouter.get(
  "/admin/status",
  asyncHandler(async (req, res) => {
    const startedAt = Date.now();
    const db = getDb();
    const countRow = await db.queryOne("SELECT COUNT(*)::int AS c FROM users WHERE role = 'ADMIN'");
    const hasClaimedAdmin = toInt(countRow?.c ?? 0) > 0;
    const passcodeConfigured = Boolean(process.env.NITOSI_ADMIN_PASSCODE?.trim());
    const demoDataEnabled = isDemoDataEnabled();
    emitStructuredLog("info", "admin_status_checked", {
      requestId: req.requestId,
      route: "/api/auth/admin/status",
      hasClaimedAdmin,
      passcodeConfigured,
      demoDataEnabled,
      durationMs: Date.now() - startedAt
    });
    res.json({
      hasClaimedAdmin,
      passcodeConfigured,
      demoDataEnabled
    });
  })
);
var adminClaimOrLoginSchema = z2.object({
  email: z2.string().trim().email(),
  fullName: z2.string().trim().min(2).max(100).optional(),
  password: z2.string().min(1).max(128)
});
authRouter.post(
  "/admin/claim",
  authLimiter,
  asyncHandler(async (req, res) => {
    const startedAt = Date.now();
    rejectIfAuthenticated(req, "sign into operations admin");
    const input = adminClaimOrLoginSchema.parse(req.body);
    const normalizedEmail = input.email.toLowerCase();
    const envPasscode = process.env.NITOSI_ADMIN_PASSCODE?.trim();
    const claimMode = envPasscode ? "passcode" : "password";
    emitStructuredLog("info", "admin_claim_attempt", {
      requestId: req.requestId,
      route: "/api/auth/admin/claim",
      claimMode
    });
    if (envPasscode) {
      const passBuf = Buffer.from(input.password, "utf8");
      const envBuf = Buffer.from(envPasscode, "utf8");
      if (passBuf.length !== envBuf.length || !crypto19.timingSafeEqual(passBuf, envBuf)) {
        emitStructuredLog("warn", "admin_claim_failed", {
          requestId: req.requestId,
          route: "/api/auth/admin/claim",
          claimMode,
          errorCategory: "INVALID_PASSCODE",
          durationMs: Date.now() - startedAt
        });
        await recordAuditLogSafe({
          actorEmail: normalizedEmail,
          actorRole: "ADMIN",
          action: "LOGIN_FAILURE",
          entityType: "ADMIN_AUTH",
          entityId: "passcode_claim",
          outcome: "FAILURE",
          requestId: req.requestId,
          details: "Invalid operations passcode attempt"
        });
        throw new UnauthorizedError("Invalid operations passcode.");
      }
      const adminId = await withTransaction(async (tx) => {
        const existingByEmail = await tx.queryOne(
          "SELECT id, role, is_suspended FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1",
          [normalizedEmail]
        );
        if (existingByEmail) {
          if (existingByEmail.role !== "ADMIN") {
            throw new ConflictError(
              "This email is already registered as a customer or business account. Use a dedicated operations email not already registered as a customer or merchant."
            );
          }
          if (toBool(existingByEmail.is_suspended)) {
            throw new ForbiddenError("This administrator account has been suspended by N\xEDt\xF2s\xED Operations.");
          }
          return existingByEmail.id;
        }
        const id = crypto19.randomUUID();
        const nowIso = (/* @__PURE__ */ new Date()).toISOString();
        await tx.execute(
          `INSERT INTO users (id, email, password_hash, full_name, phone, role, default_area, saved_address, created_at, updated_at)
           VALUES ($1, $2, $3, $4, '+234 800 000 0000', 'ADMIN', 'Oke-Fia', '', $5, $6)`,
          [id, normalizedEmail, hashPassword(input.password), input.fullName || "N\xEDt\xF2s\xED Operations Lead", nowIso, nowIso]
        );
        return id;
      });
      const user2 = await loadAuthUserById(adminId);
      if (!user2) {
        throw new ForbiddenError("This administrator account is suspended or unavailable.");
      }
      const token2 = await signAuthToken(user2.id, user2.role);
      setSessionCookie(req, res, token2);
      await recordAuditLogSafe({
        actor: user2,
        action: "LOGIN_SUCCESS",
        entityType: "ADMIN_AUTH",
        entityId: user2.id,
        outcome: "SUCCESS",
        requestId: req.requestId,
        details: "Operations console sign-in via passcode"
      });
      emitStructuredLog("info", "admin_claim_succeeded", {
        requestId: req.requestId,
        route: "/api/auth/admin/claim",
        claimMode,
        userId: user2.id,
        durationMs: Date.now() - startedAt
      });
      res.json({ token: token2, user: user2 });
      return;
    }
    if (input.password.length < 8) {
      throw new UnauthorizedError("Password must be at least 8 characters.");
    }
    const userId = await withTransaction(async (tx) => {
      const adminCountRow = await tx.queryOne(
        "SELECT COUNT(*)::int AS c FROM users WHERE role = 'ADMIN'"
      );
      const hasAnyAdmin = toInt(adminCountRow?.c ?? 0) > 0;
      if (hasAnyAdmin) {
        const matchedAdmin = await tx.queryOne(
          "SELECT id, email, password_hash, is_suspended FROM users WHERE role = 'ADMIN' AND LOWER(email) = LOWER($1) LIMIT 1",
          [normalizedEmail]
        );
        if (!matchedAdmin || !matchedAdmin.password_hash || !verifyPassword(input.password, matchedAdmin.password_hash)) {
          emitStructuredLog("warn", "admin_claim_failed", {
            requestId: req.requestId,
            route: "/api/auth/admin/claim",
            claimMode,
            existingAdmin: true,
            errorCategory: "INVALID_ADMIN_CREDENTIALS",
            durationMs: Date.now() - startedAt
          });
          throw new UnauthorizedError("Operations console already claimed. Sign in with the claimed administrator credentials.");
        }
        if (toBool(matchedAdmin.is_suspended)) {
          throw new ForbiddenError("This administrator account has been suspended by N\xEDt\xF2s\xED Operations.");
        }
        return matchedAdmin.id;
      }
      const emailConflict = await tx.queryOne(
        "SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1",
        [normalizedEmail]
      );
      if (emailConflict) {
        throw new ConflictError("Use a dedicated operations email not already registered as a customer or merchant.");
      }
      const id = crypto19.randomUUID();
      const nowIso = (/* @__PURE__ */ new Date()).toISOString();
      await tx.execute(
        `INSERT INTO users (id, email, password_hash, full_name, phone, role, default_area, saved_address, created_at, updated_at)
         VALUES ($1, $2, $3, $4, '+234 800 000 0000', 'ADMIN', 'Oke-Fia', '', $5, $6)`,
        [
          id,
          normalizedEmail,
          hashPassword(input.password),
          input.fullName || "N\xEDt\xF2s\xED Operations Administrator",
          nowIso,
          nowIso
        ]
      );
      return id;
    });
    const user = await loadAuthUserById(userId);
    if (!user) {
      throw new ForbiddenError("This administrator account is suspended or unavailable.");
    }
    const token = await signAuthToken(user.id, user.role);
    setSessionCookie(req, res, token);
    await recordAuditLogSafe({
      actor: user,
      action: "LOGIN_SUCCESS",
      entityType: "ADMIN_AUTH",
      entityId: user.id,
      outcome: "SUCCESS",
      requestId: req.requestId,
      details: "Operations administrator sign-in succeeded"
    });
    emitStructuredLog("info", "admin_claim_succeeded", {
      requestId: req.requestId,
      route: "/api/auth/admin/claim",
      claimMode,
      userId: user.id,
      durationMs: Date.now() - startedAt
    });
    res.json({ token, user });
  })
);
authRouter.get("/session", (req, res) => {
  res.json({
    authenticated: Boolean(req.authUser),
    user: req.authUser ?? null
  });
});
authRouter.post(
  "/logout",
  asyncHandler(async (req, res) => {
    const prevUser = req.authUser;
    const prevSessionId = req.authSessionId;
    await revokeAuthSession(prevSessionId);
    clearSessionCookie(req, res);
    await recordAuditLogSafe({
      actor: prevUser ?? null,
      actorId: prevUser?.id || "anonymous",
      actorRole: prevUser?.role || "USER",
      action: "LOGOUT",
      entityType: "SESSION",
      entityId: prevSessionId || "none",
      outcome: "SUCCESS",
      requestId: req.requestId,
      details: "User logged out and server session revoked"
    });
    res.json({ ok: true });
  })
);
authRouter.get("/me", requireAuth, (req, res) => {
  res.json({ user: req.authUser });
});
authRouter.patch(
  "/me",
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
        (/* @__PURE__ */ new Date()).toISOString(),
        req.authUser.id
      ]
    );
    res.json({ user: await loadAuthUserById(req.authUser.id) });
  })
);
authRouter.get(
  "/notifications",
  requireAuth,
  asyncHandler(async (req, res) => {
    const db = getDb();
    const resRows = await db.query(
      "SELECT id, title, message, category, is_read, created_at FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 30",
      [req.authUser.id]
    );
    res.json({
      notifications: resRows.rows.map((r) => ({
        id: r.id,
        title: r.title,
        message: r.message,
        category: r.category,
        isRead: toBool(r.is_read),
        createdAt: toIso(r.created_at)
      }))
    });
  })
);
authRouter.post(
  "/notifications/read-all",
  requireAuth,
  asyncHandler(async (req, res) => {
    const db = getDb();
    await db.execute("UPDATE notifications SET is_read = TRUE WHERE user_id = $1", [req.authUser.id]);
    res.json({ ok: true });
  })
);
authRouter.get(
  "/support-tickets",
  requireAuth,
  asyncHandler(async (req, res) => {
    const db = getDb();
    const rowsRes = await db.query("SELECT * FROM support_tickets WHERE user_id = $1 ORDER BY created_at DESC", [
      req.authUser.id
    ]);
    res.json({ tickets: rowsRes.rows });
  })
);
authRouter.post(
  "/support-tickets",
  requireAuth,
  asyncHandler(async (req, res) => {
    const input = createSupportTicketSchema.parse(req.body);
    const db = getDb();
    const id = crypto19.randomUUID();
    const ref = `TKT-OSG-${crypto19.randomInt(1e3, 9999)}`;
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    await db.execute(
      `INSERT INTO support_tickets (id, reference_code, user_id, subject, category, description, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'OPEN', $7, $8)`,
      [id, ref, req.authUser.id, input.subject, input.category, input.description, nowIso, nowIso]
    );
    res.status(201).json({
      ticket: {
        id,
        referenceCode: ref,
        subject: input.subject,
        category: input.category,
        description: input.description,
        status: "OPEN",
        createdAt: nowIso
      }
    });
  })
);
authRouter.get("/google/status", (req, res) => {
  const diag = getGoogleOAuthDiagnostics();
  res.json({
    configured: diag.configured,
    callbackPath: "/api/auth/google/callback",
    redirectUri: getGoogleRedirectUri(req),
    missing: diag.missing,
    warnings: diag.warnings
  });
});
authRouter.get(
  "/google/url",
  authLimiter,
  asyncHandler(async (req, res) => {
    rejectIfAuthenticated(req, "sign in with Google");
    const returnRoute = typeof req.query.returnRoute === "string" ? req.query.returnRoute : "home";
    const appRedirect = typeof req.query.appRedirect === "string" ? req.query.appRedirect : null;
    const intentId = typeof req.query.intentId === "string" ? req.query.intentId : null;
    const flowMode = req.query.flowMode === "redirect" ? "redirect" : "popup";
    const redirectUri = getGoogleRedirectUri(req);
    const data = await createGoogleAuthUrl({
      redirectUri,
      returnRoute,
      appRedirect,
      intentId,
      flowMode
    });
    res.json(data);
  })
);
function buildMobileAppRedirectUrl(baseUrl, params) {
  const target = new URL(baseUrl);
  for (const [key, value] of Object.entries(params)) {
    target.searchParams.set(key, value);
  }
  return target.toString();
}
function renderGoogleCallbackHtml(payload, fallbackRelativeUrl) {
  const safePayload = JSON.stringify(payload).replace(/</g, "\\u003c");
  const safeFallback = JSON.stringify(fallbackRelativeUrl).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Signing in to N\xEDt\xF2s\xED...</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; background: #EDE9DF; color: #22221F; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 24px; text-align: center; }
      .card { max-width: 380px; border: 1px solid rgba(34,34,31,.2); background: #F5F2EA; padding: 24px; }
    </style>
  </head>
  <body>
    <div class="card">
      <p>Completing Google sign-in for N\xEDt\xF2s\xED...</p>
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
  ["/google/callback", "/google/callback/"],
  asyncHandler(async (req, res) => {
    const outcome = await handleGoogleCallback(
      {
        code: typeof req.query.code === "string" ? req.query.code : void 0,
        state: typeof req.query.state === "string" ? req.query.state : void 0,
        error: typeof req.query.error === "string" ? req.query.error : void 0
      },
      { requestId: req.requestId }
    );
    if (outcome.status === "SUCCESS") {
      if (outcome.appRedirectUrl) {
        res.redirect(
          302,
          buildMobileAppRedirectUrl(outcome.appRedirectUrl, {
            google_auth_code: outcome.handoffCode,
            ...outcome.intentId ? { intent: outcome.intentId } : {}
          })
        );
        return;
      }
      const qs2 = new URLSearchParams({
        google_auth_code: outcome.handoffCode,
        view: outcome.returnRoute
      });
      if (outcome.intentId) qs2.set("intent", outcome.intentId);
      res.status(200).type("html").send(
        renderGoogleCallbackHtml(
          {
            type: "NITOSI_GOOGLE_AUTH_SUCCESS",
            code: outcome.handoffCode,
            intentId: outcome.intentId,
            returnRoute: outcome.returnRoute
          },
          `/?${qs2.toString()}`
        )
      );
      return;
    }
    if (outcome.status === "CANCELLED") {
      if (outcome.appRedirectUrl) {
        res.redirect(
          302,
          buildMobileAppRedirectUrl(outcome.appRedirectUrl, {
            google_auth_cancelled: "1",
            ...outcome.intentId ? { intent: outcome.intentId } : {}
          })
        );
        return;
      }
      const qs2 = new URLSearchParams({
        google_auth_cancelled: "1",
        view: outcome.returnRoute
      });
      if (outcome.intentId) qs2.set("intent", outcome.intentId);
      res.status(200).type("html").send(
        renderGoogleCallbackHtml(
          {
            type: "NITOSI_GOOGLE_AUTH_CANCELLED",
            intentId: outcome.intentId,
            returnRoute: outcome.returnRoute,
            message: outcome.message
          },
          `/?${qs2.toString()}`
        )
      );
      return;
    }
    if (outcome.appRedirectUrl) {
      res.redirect(
        302,
        buildMobileAppRedirectUrl(outcome.appRedirectUrl, {
          google_auth_error: outcome.message,
          ...outcome.intentId ? { intent: outcome.intentId } : {}
        })
      );
      return;
    }
    const qs = new URLSearchParams({
      google_auth_error: outcome.message,
      view: outcome.returnRoute
    });
    if (outcome.intentId) qs.set("intent", outcome.intentId);
    res.status(200).type("html").send(
      renderGoogleCallbackHtml(
        {
          type: "NITOSI_GOOGLE_AUTH_ERROR",
          intentId: outcome.intentId,
          returnRoute: outcome.returnRoute,
          message: outcome.message
        },
        `/?${qs.toString()}`
      )
    );
  })
);
var exchangeSchema = z2.object({
  code: z2.string().trim().min(4).max(4096)
});
authRouter.post(
  "/google/exchange",
  authLimiter,
  asyncHandler(async (req, res) => {
    rejectIfAuthenticated(req, "complete another Google sign-in");
    const { code } = exchangeSchema.parse(req.body);
    const result = await exchangeGoogleHandoff(code, req.requestId);
    setSessionCookie(req, res, result.token);
    res.json(result);
  })
);

// src/server/routes/publicRoutes.ts
init_client();
init_searchService();
init_errorHandler();
import { Router as Router2 } from "express";
var publicRouter = Router2();
publicRouter.get(
  "/health",
  asyncHandler(async (_req, res) => {
    const dbHealth = await checkDatabaseHealth();
    res.json({
      status: "ok",
      ok: dbHealth.ok,
      database: "postgresql",
      latencyMs: dbHealth.latencyMs,
      service: "nitosi-monolith",
      market: "Osogbo, Osun State"
    });
  })
);
publicRouter.get(
  "/search",
  asyncHandler(async (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q : "";
    const area = typeof req.query.area === "string" ? req.query.area : "All Osogbo";
    const category = typeof req.query.category === "string" ? req.query.category : "ALL";
    const verifiedOnly = req.query.verifiedOnly === "true";
    const openNowOnly = req.query.openNowOnly === "true";
    const results = await universalSearch({
      query: q,
      area,
      category,
      verifiedOnly,
      openNowOnly,
      actorRole: req.authUser?.role ?? null
    });
    res.json(results);
  })
);
var VALID_BUSINESS_TYPES = /* @__PURE__ */ new Set(["PHARMACY", "RESTAURANT", "LOCAL_BUSINESS"]);
publicRouter.get(
  "/businesses",
  asyncHandler(async (req, res) => {
    const rawType = typeof req.query.type === "string" ? req.query.type : void 0;
    const type = rawType && VALID_BUSINESS_TYPES.has(rawType) ? rawType : void 0;
    const area = typeof req.query.area === "string" ? req.query.area : void 0;
    const verifiedOnly = req.query.verifiedOnly === "true";
    const openNowOnly = req.query.openNowOnly === "true";
    const cursor = typeof req.query.cursor === "string" && req.query.cursor.trim() ? req.query.cursor.trim() : null;
    const parsedLimit = typeof req.query.limit === "string" && req.query.limit.trim() !== "" ? Number.parseInt(req.query.limit, 10) : DEFAULT_DISCOVERY_LIMIT;
    const result = await listBusinessesPaginated({
      type,
      area,
      verifiedOnly,
      openNowOnly,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : DEFAULT_DISCOVERY_LIMIT,
      cursor
    });
    res.json(result);
  })
);
publicRouter.get(
  "/businesses/:slugOrId",
  asyncHandler(async (req, res) => {
    const details = await getBusinessBySlugOrId(String(req.params.slugOrId));
    if (!details) {
      throw new NotFoundError("Business profile not found.");
    }
    res.json(details);
  })
);

// src/server/routes/enquiryRoutes.ts
init_auth();
init_errorHandler();
import { Router as Router3 } from "express";

// src/server/services/pharmacyService.ts
init_client();
init_stateMachines();
init_errorHandler();
init_jobScheduler();
init_analyticsService();
import crypto20 from "node:crypto";
async function getConfiguredExpiryMinutes() {
  const db = getDb();
  const row = await db.queryOne(
    "SELECT value FROM system_configurations WHERE key = 'enquiry_expiry_minutes' LIMIT 1"
  );
  const parsed = row ? Number(row.value) : 120;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 120;
}
async function hydrateEnquiries(rows) {
  if (rows.length === 0) return [];
  const db = getDb();
  const enquiryIds = rows.map((r) => String(r.id));
  const respRes = await db.query(
    "SELECT * FROM enquiry_responses WHERE enquiry_id = ANY($1::text[])",
    [enquiryIds]
  );
  const respMap = /* @__PURE__ */ new Map();
  for (const r of respRes.rows) {
    respMap.set(String(r.enquiry_id), r);
  }
  return rows.map((r) => {
    const respRow = respMap.get(String(r.id));
    const response = respRow ? {
      id: String(respRow.id),
      enquiryId: String(respRow.enquiry_id),
      responderName: String(respRow.responder_name),
      statusSet: respRow.status_set,
      availabilityConfidence: respRow.availability_confidence,
      quotedPriceKobo: respRow.quoted_price_kobo !== null && respRow.quoted_price_kobo !== void 0 ? toInt(respRow.quoted_price_kobo) : null,
      collectionReadyText: respRow.collection_ready_text ? String(respRow.collection_ready_text) : null,
      eligibleForLocalDelivery: toBool(respRow.eligible_for_local_delivery),
      pharmacistNote: String(respRow.pharmacist_note),
      createdAt: toIso(respRow.created_at)
    } : null;
    return {
      id: String(r.id),
      referenceCode: String(r.reference_code),
      customerId: String(r.customer_id),
      customerName: String(r.customer_name),
      customerPhone: String(r.customer_phone),
      businessId: String(r.business_id),
      businessName: String(r.business_name),
      businessSlug: String(r.business_slug),
      businessPhone: String(r.business_phone),
      businessArea: String(r.business_area),
      pharmacyProductId: r.pharmacy_product_id ? String(r.pharmacy_product_id) : null,
      requestedQuery: String(r.requested_query),
      quantityRequested: toInt(r.quantity_requested),
      customerNote: String(r.customer_note || ""),
      fulfilmentPreference: r.fulfilment_preference,
      status: r.status,
      expiresAt: toIso(r.expires_at),
      respondedAt: toIsoOrNull(r.responded_at),
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
      response
    };
  });
}
async function createAvailabilityEnquiry(customer, input) {
  const expiryMins = await getConfiguredExpiryMinutes();
  const now = /* @__PURE__ */ new Date();
  const nowIso = now.toISOString();
  const expiresAtIso = new Date(now.getTime() + expiryMins * 60 * 1e3).toISOString();
  const id = crypto20.randomUUID();
  const referenceCode = `ENQ-OSG-${crypto20.randomInt(1e3, 9999)}`;
  const { createdRow, staffIds } = await withTransaction(async (tx) => {
    const biz = await tx.queryOne(
      "SELECT id, name, organisation_id, type, verification_status FROM businesses WHERE id = $1 AND type = 'PHARMACY' LIMIT 1",
      [input.businessId]
    );
    if (!biz) {
      throw new NotFoundError("Participating pharmacy not found.");
    }
    if (biz.verification_status === "SUSPENDED") {
      throw new ConflictError("This pharmacy listing is currently suspended.");
    }
    if (input.pharmacyProductId) {
      const prod = await tx.queryOne("SELECT id FROM pharmacy_products WHERE id = $1 AND business_id = $2 LIMIT 1", [
        input.pharmacyProductId,
        biz.id
      ]);
      if (!prod) {
        throw new NotFoundError("Referenced pharmacy product does not belong to this pharmacy.");
      }
    }
    await tx.execute(
      `INSERT INTO availability_enquiries (
        id, reference_code, customer_id, business_id, pharmacy_product_id,
        requested_query, quantity_requested, customer_note, fulfilment_preference,
        status, expires_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING', $10, $11, $12)`,
      [
        id,
        referenceCode,
        customer.id,
        biz.id,
        input.pharmacyProductId ?? null,
        input.requestedQuery,
        input.quantityRequested,
        input.customerNote,
        input.fulfilmentPreference,
        expiresAtIso,
        nowIso,
        nowIso
      ]
    );
    const row = await tx.queryOne(
      `SELECT e.*, u.full_name AS customer_name, u.phone AS customer_phone,
              b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
       FROM availability_enquiries e
       JOIN users u ON u.id = e.customer_id
       JOIN businesses b ON b.id = e.business_id
       WHERE e.id = $1`,
      [id]
    );
    const staffRes = await tx.query(
      "SELECT user_id FROM organisation_memberships WHERE organisation_id = $1",
      [biz.organisation_id]
    );
    return { createdRow: row, staffIds: staffRes.rows.map((s) => s.user_id) };
  });
  for (const userId of staffIds) {
    await createNotificationSafe({
      userId,
      title: `New enquiry ${referenceCode}`,
      message: `A customer submitted an availability enquiry (${input.fulfilmentPreference.toLowerCase()}).`,
      category: "ENQUIRY"
    });
  }
  await trackAnalyticsEvent("enquiry_submitted", customer.role, {
    fulfilmentPreference: input.fulfilmentPreference,
    businessId: input.businessId
  });
  return (await hydrateEnquiries([createdRow]))[0];
}
async function listCustomerEnquiries(customerId) {
  await expireOverdueEnquiries();
  const db = getDb();
  const rowsRes = await db.query(
    `SELECT e.*, u.full_name AS customer_name, u.phone AS customer_phone,
            b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
     FROM availability_enquiries e
     JOIN users u ON u.id = e.customer_id
     JOIN businesses b ON b.id = e.business_id
     WHERE e.customer_id = $1
     ORDER BY e.created_at DESC`,
    [customerId]
  );
  return hydrateEnquiries(rowsRes.rows);
}
async function listMerchantEnquiries(organisationId) {
  await expireOverdueEnquiries();
  const db = getDb();
  const rowsRes = await db.query(
    `SELECT e.*, u.full_name AS customer_name, u.phone AS customer_phone,
            b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
     FROM availability_enquiries e
     JOIN users u ON u.id = e.customer_id
     JOIN businesses b ON b.id = e.business_id
     WHERE b.organisation_id = $1
     ORDER BY CASE WHEN e.status = 'PENDING' THEN 0 ELSE 1 END, e.created_at DESC`,
    [organisationId]
  );
  return hydrateEnquiries(rowsRes.rows);
}
async function respondToEnquiry(merchantUser, organisationId, enquiryId, input) {
  await expireOverdueEnquiries();
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const { fullRow, notifyCustomerId, referenceCode, businessName } = await withTransaction(async (tx) => {
    const row = await tx.queryOne(
      `SELECT e.*, b.organisation_id, b.name AS business_name
       FROM availability_enquiries e
       JOIN businesses b ON b.id = e.business_id
       WHERE e.id = $1 LIMIT 1`,
      [enquiryId]
    );
    if (!row) {
      throw new NotFoundError("Availability enquiry not found.");
    }
    if (row.organisation_id !== organisationId) {
      throw new ForbiddenError("Cannot respond to another pharmacy organisation\u2019s enquiry.");
    }
    if (!canTransitionEnquiry(row.status, input.status)) {
      throw new ConflictError(`Cannot transition enquiry from ${row.status} to ${input.status}.`);
    }
    const confidence = input.status === "CONFIRMED_AVAILABLE" ? "PROVIDER_CONFIRMED" : input.status === "UNAVAILABLE" ? "UNAVAILABLE" : "AWAITING_CONFIRMATION";
    const quotedPriceKobo = typeof input.quotedPriceNaira === "number" ? Math.round(input.quotedPriceNaira * 100) : null;
    await tx.execute(
      `UPDATE availability_enquiries
       SET status = $1, responded_at = $2, updated_at = $3
       WHERE id = $4`,
      [input.status, nowIso, nowIso, enquiryId]
    );
    await tx.execute(
      `INSERT INTO enquiry_responses (
        id, enquiry_id, responder_user_id, responder_name, status_set,
        availability_confidence, quoted_price_kobo, collection_ready_text,
        eligible_for_local_delivery, pharmacist_note, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      ON CONFLICT(enquiry_id) DO UPDATE SET
        responder_user_id = excluded.responder_user_id,
        responder_name = excluded.responder_name,
        status_set = excluded.status_set,
        availability_confidence = excluded.availability_confidence,
        quoted_price_kobo = excluded.quoted_price_kobo,
        collection_ready_text = excluded.collection_ready_text,
        eligible_for_local_delivery = excluded.eligible_for_local_delivery,
        pharmacist_note = excluded.pharmacist_note,
        created_at = excluded.created_at`,
      [
        crypto20.randomUUID(),
        enquiryId,
        merchantUser.id,
        merchantUser.fullName,
        input.status,
        confidence,
        quotedPriceKobo,
        input.collectionReadyText,
        Boolean(input.eligibleForLocalDelivery),
        input.pharmacistNote,
        nowIso
      ]
    );
    if (row.pharmacy_product_id && (input.status === "CONFIRMED_AVAILABLE" || input.status === "UNAVAILABLE")) {
      await tx.execute(
        `UPDATE pharmacy_products
         SET availability_confidence = $1, last_confirmed_at = $2, updated_at = $3
         WHERE id = $4`,
        [confidence, nowIso, nowIso, row.pharmacy_product_id]
      );
    }
    const updatedRow = await tx.queryOne(
      `SELECT e.*, u.full_name AS customer_name, u.phone AS customer_phone,
              b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
       FROM availability_enquiries e
       JOIN users u ON u.id = e.customer_id
       JOIN businesses b ON b.id = e.business_id
       WHERE e.id = $1`,
      [enquiryId]
    );
    return {
      fullRow: updatedRow,
      notifyCustomerId: row.customer_id,
      referenceCode: row.reference_code,
      businessName: row.business_name
    };
  });
  await createNotificationSafe({
    userId: notifyCustomerId,
    title: `Pharmacy update on ${referenceCode}`,
    message: `${businessName} marked your enquiry as ${input.status.replace("_", " ").toLowerCase()}.`,
    category: "ENQUIRY"
  });
  await trackAnalyticsEvent("enquiry_responded", merchantUser.role, {
    status: input.status
  });
  return (await hydrateEnquiries([fullRow]))[0];
}
async function cancelCustomerEnquiry(customerId, enquiryId) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const fullRow = await withTransaction(async (tx) => {
    const existing = await tx.queryOne(
      "SELECT id, customer_id, status FROM availability_enquiries WHERE id = $1 LIMIT 1",
      [enquiryId]
    );
    if (!existing) throw new NotFoundError("Enquiry not found.");
    if (existing.customer_id !== customerId) throw new ForbiddenError("Not authorised to cancel this enquiry.");
    if (!canTransitionEnquiry(existing.status, "CANCELLED")) {
      throw new ConflictError(`Cannot cancel enquiry in ${existing.status} state.`);
    }
    await tx.execute("UPDATE availability_enquiries SET status = 'CANCELLED', updated_at = $1 WHERE id = $2", [
      nowIso,
      enquiryId
    ]);
    return await tx.queryOne(
      `SELECT e.*, u.full_name AS customer_name, u.phone AS customer_phone,
              b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
       FROM availability_enquiries e
       JOIN users u ON u.id = e.customer_id
       JOIN businesses b ON b.id = e.business_id
       WHERE e.id = $1`,
      [enquiryId]
    );
  });
  return (await hydrateEnquiries([fullRow]))[0];
}

// src/server/routes/enquiryRoutes.ts
var enquiryRouter = Router3();
var enquiryLimiter = rateLimit({ keyPrefix: "enquiry", windowMs: 6e4, maxRequests: 20 });
enquiryRouter.get(
  "/mine",
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const enquiries = await listCustomerEnquiries(req.authUser.id);
    res.json({ enquiries });
  })
);
enquiryRouter.post(
  "/",
  requireRole("CUSTOMER"),
  enquiryLimiter,
  asyncHandler(async (req, res) => {
    const input = createEnquirySchema.parse(req.body);
    const enquiry = await createAvailabilityEnquiry(req.authUser, {
      businessId: input.businessId,
      pharmacyProductId: input.pharmacyProductId,
      requestedQuery: input.requestedQuery,
      quantityRequested: input.quantityRequested,
      customerNote: input.customerNote,
      fulfilmentPreference: input.fulfilmentPreference
    });
    res.status(201).json({ enquiry });
  })
);
enquiryRouter.post(
  "/:id/cancel",
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const enquiry = await cancelCustomerEnquiry(req.authUser.id, String(req.params.id));
    res.json({ enquiry });
  })
);

// src/server/routes/orderRoutes.ts
init_auth();
init_errorHandler();
import { Router as Router4 } from "express";
init_orderService();

// src/server/services/adminDispatchOverviewService.ts
init_demoConfig();
init_client();
init_migrations();
init_errorHandler();
import crypto22 from "node:crypto";

// src/server/services/emergencyService.ts
init_demoConfig();
init_client();
init_errorHandler();
init_jobScheduler();
init_adminService();
init_realtimeService();
init_dispatchService();
import crypto21 from "node:crypto";
function mapEmergencyRow(r) {
  return {
    id: String(r.id),
    riderId: String(r.rider_id),
    riderName: String(r.rider_name || "Rider"),
    riderPhone: String(r.rider_phone || ""),
    deliveryId: r.delivery_id ? String(r.delivery_id) : null,
    orderId: r.order_id ? String(r.order_id) : null,
    orderNumber: r.order_number ? String(r.order_number) : null,
    incidentType: r.incident_type,
    severity: r.severity,
    status: r.status,
    latitude: toNum(r.latitude),
    longitude: toNum(r.longitude),
    description: String(r.description),
    rescueDispatchTriggered: toBool(r.rescue_dispatch_triggered),
    rescueOfferId: r.rescue_offer_id ? String(r.rescue_offer_id) : null,
    acknowledgedBy: r.acknowledged_by ? String(r.acknowledged_by) : null,
    acknowledgedAt: r.acknowledged_at ? String(r.acknowledged_at) : null,
    resolvedBy: r.resolved_by ? String(r.resolved_by) : null,
    resolvedAt: r.resolved_at ? String(r.resolved_at) : null,
    resolutionNote: r.resolution_note ? String(r.resolution_note) : null,
    isDemo: toBool(r.is_demo),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at)
  };
}
async function reportRiderEmergency(riderId, userId, input) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const incidentId = crypto21.randomUUID();
  const txData = await withTransaction(async (tx) => {
    const rider = await tx.queryOne(
      "SELECT id, full_name, phone, emergency_contact_name, emergency_contact_phone, is_demo FROM rider_profiles WHERE id = $1 LIMIT 1",
      [riderId]
    );
    if (!rider) throw new NotFoundError("Rider profile not found.");
    const activeDelivery = await tx.queryOne(
      input.deliveryId ? `SELECT dr.id AS delivery_id, dr.order_id, o.order_number, o.customer_id,
                  o.status AS order_status, dr.status AS delivery_status, o.is_demo AS order_is_demo
           FROM delivery_requests dr
           JOIN orders o ON o.id = dr.order_id
           WHERE dr.id = $1 AND dr.rider_id = $2 LIMIT 1` : `SELECT dr.id AS delivery_id, dr.order_id, o.order_number, o.customer_id,
                  o.status AS order_status, dr.status AS delivery_status, o.is_demo AS order_is_demo
           FROM delivery_requests dr
           JOIN orders o ON o.id = dr.order_id
           WHERE dr.rider_id = $1 AND dr.status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')
           ORDER BY dr.updated_at DESC LIMIT 1`,
      input.deliveryId ? [input.deliveryId, riderId] : [riderId]
    );
    if (input.deliveryId && !activeDelivery) {
      throw new ForbiddenError("Delivery not found or not assigned to this rider.");
    }
    const isDemo = Boolean(input.isDemo || toBool(rider.is_demo) || toBool(activeDelivery?.order_is_demo));
    const shouldTriggerRescue = Boolean(
      activeDelivery && (activeDelivery.delivery_status === "ASSIGNED" || activeDelivery.delivery_status === "PICKED_UP" || activeDelivery.delivery_status === "IN_TRANSIT")
    );
    await tx.execute(
      `INSERT INTO emergency_incidents (
         id, rider_id, delivery_id, order_id, incident_type, severity, status,
         latitude, longitude, description, rescue_dispatch_triggered, is_demo, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13)`,
      [
        incidentId,
        riderId,
        activeDelivery?.delivery_id ?? null,
        activeDelivery?.order_id ?? null,
        input.incidentType,
        input.severity,
        shouldTriggerRescue ? "RESCUE_DISPATCHED" : "OPEN",
        input.latitude,
        input.longitude,
        input.description,
        shouldTriggerRescue,
        isDemo,
        nowIso
      ]
    );
    await tx.execute(
      `INSERT INTO rider_latest_location (
         rider_id, latitude, longitude, accuracy_meters, recorded_at, received_at, active_delivery_id
       ) VALUES ($1, $2, $3, 10, $4, $4, $5)
       ON CONFLICT (rider_id) DO UPDATE SET
         latitude = EXCLUDED.latitude,
         longitude = EXCLUDED.longitude,
         recorded_at = EXCLUDED.recorded_at,
         received_at = EXCLUDED.received_at`,
      [riderId, input.latitude, input.longitude, nowIso, activeDelivery?.delivery_id ?? null]
    );
    await tx.execute(
      `UPDATE rider_profiles
       SET availability_status = 'OFFLINE',
           operational_state = 'OFFLINE',
           updated_at = $1
       WHERE id = $2`,
      [nowIso, riderId]
    );
    await tx.execute(
      `UPDATE delivery_offers
       SET status = 'CANCELLED', responded_at = $1
       WHERE rider_id = $2 AND status = 'PENDING'`,
      [nowIso, riderId]
    );
    if (activeDelivery) {
      await tx.execute(
        `UPDATE delivery_requests
         SET status = 'ISSUE_REPORTED',
             emergency_status = $1,
             issue_report = $2,
             updated_at = $3
         WHERE id = $4`,
        [
          `${input.incidentType}:${input.severity}`,
          `SOS Emergency (${input.incidentType}): ${input.description}`,
          nowIso,
          activeDelivery.delivery_id
        ]
      );
      await tx.execute(
        `INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          crypto21.randomUUID(),
          activeDelivery.order_id,
          activeDelivery.order_status,
          `Rider reported ${input.incidentType.toLowerCase().replace(/_/g, " ")}; N\xEDt\xF2s\xED emergency rescue dispatch initiated.`,
          rider.full_name,
          nowIso
        ]
      );
    }
    return {
      rider,
      activeDelivery,
      shouldTriggerRescue,
      isDemo
    };
  });
  if (txData.shouldTriggerRescue && txData.activeDelivery) {
    try {
      await dispatchOrderWave(txData.activeDelivery.order_id, {
        forceWave: 2,
        isEmergencyRescue: true,
        excludeRiderId: riderId
      });
    } catch {
      await getDb().execute(
        `UPDATE dispatch_cycles
         SET status = 'EMERGENCY_RESCUE', is_emergency_rescue = TRUE, updated_at = $1
         WHERE order_id = $2`,
        [nowIso, txData.activeDelivery.order_id]
      );
    }
    if (!txData.isDemo) {
      await createNotificationSafe({
        userId: txData.activeDelivery.customer_id,
        title: `Delivery Rescue In Progress \xB7 ${txData.activeDelivery.order_number}`,
        message: "Your assigned rider experienced an operational issue. A nearby backup N\xEDt\xF2s\xED rider is being urgently dispatched to complete your delivery.",
        category: "ORDER"
      });
    }
    publishRealtimeEvent(`order:${txData.activeDelivery.order_id}`, "delivery:emergency_rescue", {
      orderId: txData.activeDelivery.order_id,
      incidentId,
      incidentType: input.incidentType
    });
  }
  await recordAuditLogSafe({
    actorId: userId,
    actorRole: "RIDER",
    action: "RIDER_SOS_EMERGENCY",
    entityType: "EMERGENCY_INCIDENT",
    entityId: incidentId,
    details: `${input.severity} ${input.incidentType} at (${input.latitude.toFixed(5)}, ${input.longitude.toFixed(5)}): ${input.description}`
  });
  const incident = await getEmergencyIncidentById(incidentId);
  publishRealtimeEvent("ops:dispatch", "emergency:created", { incident });
  publishRealtimeEvent(`rider:${riderId}`, "emergency:acknowledged_by_server", { incident });
  return {
    incident,
    rescueDispatchTriggered: txData.shouldTriggerRescue
  };
}
async function getEmergencyIncidentById(incidentId) {
  const row = await getDb().queryOne(
    `SELECT ei.*, rp.full_name AS rider_name, rp.phone AS rider_phone, o.order_number
     FROM emergency_incidents ei
     JOIN rider_profiles rp ON rp.id = ei.rider_id
     LEFT JOIN orders o ON o.id = ei.order_id
     WHERE ei.id = $1 LIMIT 1`,
    [incidentId]
  );
  if (!row) throw new NotFoundError("Emergency incident not found.");
  return mapEmergencyRow(row);
}
async function listEmergencyIncidents() {
  const demoFilter = isDemoDataEnabled() ? "" : "WHERE ei.is_demo = FALSE";
  const res = await getDb().query(
    `SELECT ei.*, rp.full_name AS rider_name, rp.phone AS rider_phone, o.order_number
     FROM emergency_incidents ei
     JOIN rider_profiles rp ON rp.id = ei.rider_id
     LEFT JOIN orders o ON o.id = ei.order_id
     ${demoFilter}
     ORDER BY CASE WHEN ei.status IN ('OPEN', 'RESCUE_DISPATCHED') THEN 0 ELSE 1 END, ei.created_at DESC
     LIMIT 50`
  );
  return res.rows.map(mapEmergencyRow);
}
async function acknowledgeEmergencyIncident(admin, incidentId, requestId) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const res = await getDb().execute(
    `UPDATE emergency_incidents
     SET status = CASE WHEN status IN ('OPEN', 'RESCUE_DISPATCHED') THEN 'ACKNOWLEDGED' ELSE status END,
         acknowledged_by = COALESCE(acknowledged_by, $1),
         acknowledged_at = COALESCE(acknowledged_at, $2),
         updated_at = $2
     WHERE id = $3`,
    [admin.id, nowIso, incidentId]
  );
  if (res.rowCount === 0) throw new NotFoundError("Emergency incident not found.");
  await recordAuditLogSafe({
    actor: admin,
    action: "EMERGENCY_ACKNOWLEDGED",
    entityType: "EMERGENCY_INCIDENT",
    entityId: incidentId,
    requestId,
    details: "Operations acknowledged rider SOS incident."
  });
  const incident = await getEmergencyIncidentById(incidentId);
  publishRealtimeEvent("ops:dispatch", "emergency:updated", { incident });
  publishRealtimeEvent(`rider:${incident.riderId}`, "emergency:updated", { incident });
  return incident;
}
async function resolveEmergencyIncident(admin, incidentId, resolutionNote, requestId) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const existing = await getEmergencyIncidentById(incidentId);
  if (existing.status === "RESOLVED") {
    throw new ConflictError("Emergency incident is already resolved.");
  }
  await getDb().execute(
    `UPDATE emergency_incidents
     SET status = 'RESOLVED',
         resolved_by = $1,
         resolved_at = $2,
         resolution_note = $3,
         updated_at = $2
     WHERE id = $4`,
    [admin.id, nowIso, resolutionNote, incidentId]
  );
  await recordAuditLogSafe({
    actor: admin,
    action: "EMERGENCY_RESOLVED",
    entityType: "EMERGENCY_INCIDENT",
    entityId: incidentId,
    requestId,
    details: `Resolved SOS incident: ${resolutionNote}`
  });
  const incident = await getEmergencyIncidentById(incidentId);
  publishRealtimeEvent("ops:dispatch", "emergency:updated", { incident });
  publishRealtimeEvent(`rider:${incident.riderId}`, "emergency:updated", { incident });
  return incident;
}

// src/server/services/adminDispatchOverviewService.ts
init_dispatchService();
init_riderService();
init_locationService();
init_routingService();
init_realtimeService();
init_stateMachines();
async function getAdminDispatchOverview() {
  const db = getDb();
  const [postGisEnabled2, fleetEligibility] = await Promise.all([
    isPostGisEnabled(db),
    evaluateFleetDispatchEligibility()
  ]);
  const demoEnabled = isDemoDataEnabled();
  const nowMs = Date.now();
  const ridersRes = await db.query(
    `SELECT rp.*, u.email,
            rll.latitude AS loc_lat, rll.longitude AS loc_lng,
            rll.accuracy_meters AS loc_acc, rll.heading_degrees AS loc_heading,
            rll.speed_mps AS loc_speed, rll.recorded_at AS loc_recorded_at,
            rll.received_at AS loc_received_at, rll.active_delivery_id AS loc_delivery_id
     FROM rider_profiles rp
     JOIN users u ON u.id = rp.user_id
     LEFT JOIN rider_latest_location rll ON rll.rider_id = rp.id
     ${demoEnabled ? "" : "WHERE rp.is_demo = FALSE"}
     ORDER BY CASE rp.verification_status
       WHEN 'PENDING_REVIEW' THEN 0
       WHEN 'APPROVED' THEN 1
       WHEN 'REJECTED' THEN 2
       WHEN 'SUSPENDED' THEN 3
       ELSE 4 END,
       rp.updated_at DESC`
  );
  const docsRes = await db.query(
    `SELECT id, rider_id, document_type, original_filename, mime_type, size_bytes, verification_status, rejection_reason, created_at
     FROM rider_verification_documents
     ORDER BY created_at DESC`
  );
  const docsByRider = /* @__PURE__ */ new Map();
  for (const d of docsRes.rows) {
    const rid = String(d.rider_id);
    if (!docsByRider.has(rid)) docsByRider.set(rid, []);
    docsByRider.get(rid).push({
      id: String(d.id),
      riderId: rid,
      documentType: String(d.document_type),
      originalFilename: String(d.original_filename),
      mimeType: String(d.mime_type),
      sizeBytes: toInt(d.size_bytes),
      verificationStatus: String(d.verification_status),
      rejectionReason: d.rejection_reason ? String(d.rejection_reason) : null,
      createdAt: String(d.created_at)
    });
  }
  const activeDeliveriesRes = await db.query(
    `SELECT dr.id AS delivery_id, dr.order_id, dr.rider_id, dr.status AS delivery_status,
            dr.estimated_minutes, o.order_number, o.delivery_area, o.delivery_address,
            b.name AS business_name, b.latitude AS pickup_lat, b.longitude AS pickup_lng
     FROM delivery_requests dr
     JOIN orders o ON o.id = dr.order_id
     JOIN businesses b ON b.id = o.business_id
     WHERE dr.rider_id IS NOT NULL
       AND dr.status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')
       ${demoEnabled ? "" : "AND o.is_demo = FALSE"}`
  );
  const activeDeliveryByRider = /* @__PURE__ */ new Map();
  for (const ad of activeDeliveriesRes.rows) {
    const dropoff = resolveOsogboAreaCoordinates(String(ad.delivery_area));
    activeDeliveryByRider.set(String(ad.rider_id), {
      deliveryId: String(ad.delivery_id),
      orderId: String(ad.order_id),
      orderNumber: String(ad.order_number),
      deliveryStatus: String(ad.delivery_status),
      estimatedMinutes: toInt(ad.estimated_minutes),
      businessName: String(ad.business_name),
      pickupLat: toNum(ad.pickup_lat),
      pickupLng: toNum(ad.pickup_lng),
      deliveryArea: String(ad.delivery_area),
      deliveryAddress: String(ad.delivery_address),
      dropoffLat: dropoff.lat,
      dropoffLng: dropoff.lng
    });
  }
  const riders = ridersRes.rows.map((r) => {
    const profile = mapRiderProfileRow(r);
    const hasLoc = r.loc_lat !== null && r.loc_lng !== null && r.loc_received_at;
    const isStale = hasLoc ? nowMs - Date.parse(String(r.loc_received_at)) > RIDER_LOCATION_STALE_THRESHOLD_MS : true;
    return {
      ...profile,
      latestLocation: hasLoc ? {
        riderId: profile.id,
        latitude: toNum(r.loc_lat),
        longitude: toNum(r.loc_lng),
        accuracyMeters: toNum(r.loc_acc, 15),
        headingDegrees: r.loc_heading !== null ? toNum(r.loc_heading) : null,
        speedMps: r.loc_speed !== null ? toNum(r.loc_speed) : null,
        recordedAt: String(r.loc_recorded_at),
        receivedAt: String(r.loc_received_at),
        activeDeliveryId: r.loc_delivery_id ? String(r.loc_delivery_id) : null,
        isStale
      } : null,
      documents: docsByRider.get(profile.id) || [],
      activeDelivery: activeDeliveryByRider.get(profile.id) || null,
      dispatchEligibility: fleetEligibility.eligibilityByRiderId.get(profile.id)
    };
  });
  const cyclesRes = await db.query(
    `SELECT dc.*, o.order_number, o.order_category, o.delivery_area, o.delivery_address,
            o.is_demo AS order_is_demo,
            b.name AS business_name, b.latitude AS pickup_lat, b.longitude AS pickup_lng
     FROM dispatch_cycles dc
     JOIN orders o ON o.id = dc.order_id
     JOIN businesses b ON b.id = o.business_id
     ${demoEnabled ? "" : "WHERE dc.is_demo = FALSE AND o.is_demo = FALSE"}
     ORDER BY CASE WHEN dc.status IN ('EMERGENCY_RESCUE', 'ESCALATED_TO_OPS', 'SEARCHING') THEN 0 ELSE 1 END,
              dc.updated_at DESC
     LIMIT 25`
  );
  const offersRes = await db.query(
    `SELECT df.*, rp.full_name AS rider_name
     FROM delivery_offers df
     JOIN rider_profiles rp ON rp.id = df.rider_id
     ORDER BY df.created_at DESC
     LIMIT 80`
  );
  const offersByCycle = /* @__PURE__ */ new Map();
  for (const o of offersRes.rows) {
    const cid = String(o.dispatch_cycle_id);
    if (!offersByCycle.has(cid)) offersByCycle.set(cid, []);
    offersByCycle.get(cid).push({
      id: String(o.id),
      riderId: String(o.rider_id),
      riderName: String(o.rider_name),
      dispatchWave: toInt(o.dispatch_wave),
      dispatchSource: o.dispatch_source ? String(o.dispatch_source) : "AUTO_WAVE",
      dispatchedByAdminId: o.dispatched_by_admin_id ? String(o.dispatched_by_admin_id) : null,
      status: String(o.status),
      estimatedPickupSeconds: toInt(o.estimated_pickup_seconds),
      estimatedPickupDistanceMeters: toInt(o.estimated_pickup_distance_meters),
      estimatedEarningsKobo: toInt(o.estimated_earnings_kobo, 6e4),
      isEmergencyRescue: toBool(o.is_emergency_rescue),
      rankingSummary: String(o.ranking_summary || ""),
      expiresAt: String(o.expires_at),
      createdAt: String(o.created_at)
    });
  }
  const cycles = cyclesRes.rows.map((c) => {
    const dropoff = resolveOsogboAreaCoordinates(String(c.delivery_area));
    const snapshot = typeof c.candidates_snapshot_json === "string" ? JSON.parse(c.candidates_snapshot_json) : c.candidates_snapshot_json || [];
    return {
      id: String(c.id),
      orderId: String(c.order_id),
      orderNumber: String(c.order_number),
      orderCategory: String(c.order_category),
      businessName: String(c.business_name),
      pickupLat: toNum(c.pickup_lat),
      pickupLng: toNum(c.pickup_lng),
      deliveryArea: String(c.delivery_area),
      deliveryAddress: String(c.delivery_address),
      dropoffLat: dropoff.lat,
      dropoffLng: dropoff.lng,
      currentWave: toInt(c.current_wave),
      currentRadiusMeters: toInt(c.current_radius_meters),
      status: String(c.status),
      isEmergencyRescue: toBool(c.is_emergency_rescue),
      isDemo: toBool(c.is_demo) || toBool(c.order_is_demo),
      startedAt: String(c.started_at),
      nextWaveAt: c.next_wave_at ? String(c.next_wave_at) : null,
      assignedRiderId: c.assigned_rider_id ? String(c.assigned_rider_id) : null,
      assignedAt: c.assigned_at ? String(c.assigned_at) : null,
      escalationReason: c.escalation_reason ? String(c.escalation_reason) : null,
      candidatesSnapshot: snapshot,
      offers: offersByCycle.get(String(c.id)) || []
    };
  });
  const auditRes = await db.query(
    `SELECT dae.*, o.order_number, rp.full_name AS rider_name
     FROM dispatch_audit_events dae
     LEFT JOIN orders o ON o.id = dae.order_id
     LEFT JOIN rider_profiles rp ON rp.id = dae.rider_id
     ${demoEnabled ? "" : "WHERE COALESCE(o.is_demo, FALSE) = FALSE AND COALESCE(rp.is_demo, FALSE) = FALSE"}
     ORDER BY dae.created_at DESC
     LIMIT 50`
  );
  const businessesRes = await db.query(
    `SELECT id, name, type, area, address, latitude, longitude, phone, is_demo
     FROM businesses
     WHERE verification_status = 'VERIFIED'
       ${demoEnabled ? "" : "AND is_demo = FALSE"}
     ORDER BY name ASC`
  );
  const ordersRes = await db.query(
    `SELECT o.id, o.order_number, o.order_category, o.status, o.payment_status,
            o.fulfilment_method, o.delivery_area, o.delivery_address,
            o.requires_prescription_validation, o.prescription_verified, o.is_demo,
            b.name AS business_name, b.area AS business_area,
            dr.id AS delivery_id, dr.rider_id, dr.status AS delivery_status,
            dc.status AS cycle_status
     FROM orders o
     JOIN businesses b ON b.id = o.business_id
     LEFT JOIN delivery_requests dr ON dr.order_id = o.id
     LEFT JOIN dispatch_cycles dc ON dc.order_id = o.id
     WHERE o.fulfilment_method = 'DELIVERY'
       ${demoEnabled ? "" : "AND o.is_demo = FALSE"}
     ORDER BY o.created_at DESC
     LIMIT 25`
  );
  const activePendingOffersRes = await db.query(
    `SELECT df.order_id, rp.full_name AS rider_name
     FROM delivery_offers df
     JOIN rider_profiles rp ON rp.id = df.rider_id
     WHERE df.status = 'PENDING'
       AND df.expires_at > $1
     ORDER BY df.created_at DESC`,
    [(/* @__PURE__ */ new Date()).toISOString()]
  );
  const pendingRiderNamesByOrder = /* @__PURE__ */ new Map();
  for (const row of activePendingOffersRes.rows) {
    const oid = String(row.order_id);
    if (!pendingRiderNamesByOrder.has(oid)) pendingRiderNamesByOrder.set(oid, []);
    pendingRiderNamesByOrder.get(oid).push(String(row.rider_name));
  }
  const [emergencies, realtimeDiagnostics] = await Promise.all([
    listEmergencyIncidents(),
    getRealtimeServerDiagnosticsWithRls(db)
  ]);
  return {
    demoDataEnabled: demoEnabled,
    postGisEnabled: postGisEnabled2,
    dispatchConfig: fleetEligibility.runtimeConfig,
    realtimeDiagnostics,
    routingProvider: process.env.VALHALLA_URL?.trim() ? "VALHALLA" : process.env.OSRM_URL?.trim() ? "OSRM" : "OSOGBO_FALLBACK",
    riders,
    cycles,
    emergencies,
    auditEvents: auditRes.rows.map((a) => ({
      id: String(a.id),
      orderId: String(a.order_id),
      orderNumber: a.order_number ? String(a.order_number) : null,
      eventType: String(a.event_type),
      dispatchWave: a.dispatch_wave !== null ? toInt(a.dispatch_wave) : null,
      riderId: a.rider_id ? String(a.rider_id) : null,
      riderName: a.rider_name ? String(a.rider_name) : null,
      details: typeof a.details_json === "string" ? JSON.parse(a.details_json) : a.details_json || {},
      createdAt: String(a.created_at)
    })),
    businesses: businessesRes.rows.map((b) => ({
      id: String(b.id),
      name: String(b.name),
      type: String(b.type),
      area: String(b.area),
      address: String(b.address),
      latitude: toNum(b.latitude),
      longitude: toNum(b.longitude),
      phone: String(b.phone),
      isDemo: toBool(b.is_demo)
    })),
    orders: ordersRes.rows.map((o) => {
      const orderId = String(o.id);
      const pendingRiderNames = pendingRiderNamesByOrder.get(orderId) || [];
      return {
        id: orderId,
        orderNumber: String(o.order_number),
        orderCategory: String(o.order_category),
        status: String(o.status),
        paymentStatus: String(o.payment_status),
        businessName: String(o.business_name),
        businessArea: String(o.business_area),
        deliveryArea: String(o.delivery_area),
        deliveryAddress: String(o.delivery_address),
        requiresPrescriptionValidation: toBool(o.requires_prescription_validation),
        prescriptionVerified: toBool(o.prescription_verified),
        deliveryId: o.delivery_id ? String(o.delivery_id) : null,
        riderId: o.rider_id ? String(o.rider_id) : null,
        deliveryStatus: o.delivery_status ? String(o.delivery_status) : null,
        cycleStatus: o.cycle_status ? String(o.cycle_status) : null,
        pendingOffersCount: pendingRiderNames.length,
        activeOfferRiderNames: pendingRiderNames,
        isDemo: toBool(o.is_demo)
      };
    })
  };
}
async function getAuthorizedOrderTracking(actor, orderId) {
  const allowed = await canSubscribeToChannel(actor, `order:${orderId}`);
  if (!allowed) {
    throw new ForbiddenError("You do not have permission to track this order.");
  }
  const db = getDb();
  const row = await db.queryOne(
    `SELECT o.id, o.order_number, o.order_category, o.status, o.delivery_area, o.delivery_address,
            b.name AS business_name, b.latitude AS pickup_lat, b.longitude AS pickup_lng,
            dr.id AS delivery_id, dr.status AS delivery_status, dr.estimated_minutes,
            rp.id AS rider_id, rp.full_name AS rider_name, rp.phone AS rider_phone,
            rp.vehicle_model, rp.plate_number,
            rll.latitude AS rider_lat, rll.longitude AS rider_lng,
            rll.heading_degrees, rll.recorded_at AS loc_recorded_at
     FROM orders o
     JOIN businesses b ON b.id = o.business_id
     LEFT JOIN delivery_requests dr ON dr.order_id = o.id
     LEFT JOIN rider_profiles rp ON rp.id = dr.rider_id
     LEFT JOIN rider_latest_location rll ON rll.rider_id = rp.id
     WHERE o.id = $1 LIMIT 1`,
    [orderId]
  );
  if (!row) throw new NotFoundError("Order not found.");
  const dropoff = resolveOsogboAreaCoordinates(row.delivery_area);
  const pickupLat = toNum(row.pickup_lat);
  const pickupLng = toNum(row.pickup_lng);
  const hasRiderLoc = row.rider_lat !== null && row.rider_lng !== null;
  const route = hasRiderLoc ? await estimateMotorcycleRoute(
    toNum(row.rider_lat),
    toNum(row.rider_lng),
    row.delivery_status === "ASSIGNED" ? pickupLat : dropoff.lat,
    row.delivery_status === "ASSIGNED" ? pickupLng : dropoff.lng
  ) : await estimateMotorcycleRoute(pickupLat, pickupLng, dropoff.lat, dropoff.lng);
  return {
    orderId: row.id,
    orderNumber: row.order_number,
    orderCategory: row.order_category,
    orderStatus: row.status,
    deliveryStatus: row.delivery_status,
    estimatedMinutes: row.estimated_minutes !== null ? toInt(row.estimated_minutes) : Math.ceil(route.durationSeconds / 60),
    pickup: {
      businessName: row.business_name,
      latitude: pickupLat,
      longitude: pickupLng
    },
    dropoff: {
      area: row.delivery_area,
      address: row.delivery_address,
      latitude: dropoff.lat,
      longitude: dropoff.lng
    },
    assignedRider: row.rider_id ? {
      riderId: row.rider_id,
      fullName: row.rider_name,
      phone: row.rider_phone,
      vehicleModel: row.vehicle_model,
      plateNumber: row.plate_number,
      location: hasRiderLoc ? {
        latitude: toNum(row.rider_lat),
        longitude: toNum(row.rider_lng),
        headingDegrees: row.heading_degrees !== null ? toNum(row.heading_degrees) : null,
        recordedAt: row.loc_recorded_at
      } : null
    } : null,
    route
  };
}
async function simulateReadyOrderDispatch(params) {
  if (!isDemoDataEnabled()) {
    throw new ForbiddenError("Simulated dispatch orders require ENABLE_DEMO_DATA=true.");
  }
  const targetPool = params.targetPool === "LIVE" ? "LIVE" : "DEMO";
  const orderIsDemo = targetPool !== "LIVE";
  const db = getDb();
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const customer = await db.queryOne(
    orderIsDemo ? "SELECT id FROM users WHERE role = 'CUSTOMER' ORDER BY is_demo DESC, created_at ASC LIMIT 1" : "SELECT id FROM users WHERE role = 'CUSTOMER' ORDER BY is_demo ASC, created_at ASC LIMIT 1"
  );
  if (!customer) throw new NotFoundError("No customer record found in database.");
  const business = await db.queryOne(
    orderIsDemo ? `SELECT id, name FROM businesses
         WHERE type = $1 AND verification_status = 'VERIFIED'
         ORDER BY is_demo DESC, is_featured DESC, created_at ASC LIMIT 1` : `SELECT id, name FROM businesses
         WHERE type = $1 AND verification_status = 'VERIFIED'
         ORDER BY is_demo ASC, is_featured DESC, created_at ASC LIMIT 1`,
    [params.category === "PHARMACY" ? "PHARMACY" : "RESTAURANT"]
  );
  if (!business) throw new NotFoundError(`No verified ${params.category} found.`);
  const orderId = crypto22.randomUUID();
  const orderNumber = `ORD-OPS-${crypto22.randomInt(1e3, 9999)}`;
  const paymentRef = `SIM-${crypto22.randomUUID().slice(0, 10).toUpperCase()}`;
  if (params.category === "PHARMACY") {
    const product = await db.queryOne(
      `SELECT id, name, COALESCE(indicative_price_kobo, 180000) AS indicative_price_kobo
       FROM pharmacy_products
       WHERE business_id = $1 AND regulatory_classification <> 'PROHIBITED_CONTROLLED'
       ORDER BY CASE WHEN regulatory_classification = 'ELIGIBLE_ORDINARY' THEN 0 ELSE 1 END LIMIT 1`,
      [business.id]
    );
    if (!product) throw new NotFoundError("No eligible pharmacy product found.");
    const price = toInt(product.indicative_price_kobo, 18e4);
    await db.execute(
      `INSERT INTO orders (
         id, order_number, order_category, customer_id, business_id, fulfilment_method,
         delivery_area, delivery_address, delivery_instructions,
         requires_pharmacist_confirmation, requires_prescription_validation, prescription_verified,
         subtotal_kobo, delivery_fee_kobo, service_fee_kobo, total_kobo,
         status, payment_status, payment_provider, payment_reference, is_demo, created_at, updated_at
       ) VALUES ($1, $2, 'PHARMACY', $3, $4, 'DELIVERY', $5, $6, $7, TRUE, FALSE, TRUE, $8, 85000, 4500, $9, 'READY_FOR_DISPATCH', 'PAID', 'PAYSTACK', $10, $11, $12, $12)`,
      [
        orderId,
        orderNumber,
        customer.id,
        business.id,
        params.deliveryArea,
        `Plot 18, ${params.deliveryArea} Junction, Osogbo`,
        "Seal pharmacy pack intact; call recipient on arrival.",
        price,
        price + 89500,
        paymentRef,
        orderIsDemo,
        nowIso
      ]
    );
    await db.execute(
      `INSERT INTO order_items (id, order_id, menu_item_id, pharmacy_product_id, item_name, unit_price_kobo, quantity, line_total_kobo)
       VALUES ($1, $2, NULL, $3, $4, $5, 1, $5)`,
      [crypto22.randomUUID(), orderId, product.id, product.name, price]
    );
  } else {
    const menuItem = await db.queryOne(
      "SELECT id, name, price_kobo FROM menu_items WHERE business_id = $1 AND is_available = TRUE LIMIT 1",
      [business.id]
    );
    if (!menuItem) throw new NotFoundError("No available restaurant menu item found.");
    const price = toInt(menuItem.price_kobo, 45e4);
    await db.execute(
      `INSERT INTO orders (
         id, order_number, order_category, customer_id, business_id, fulfilment_method,
         delivery_area, delivery_address, delivery_instructions,
         requires_pharmacist_confirmation, requires_prescription_validation, prescription_verified,
         subtotal_kobo, delivery_fee_kobo, service_fee_kobo, total_kobo,
         status, payment_status, payment_provider, payment_reference, is_demo, created_at, updated_at
       ) VALUES ($1, $2, 'RESTAURANT', $3, $4, 'DELIVERY', $5, $6, $7, FALSE, FALSE, FALSE, $8, 80000, 4500, $9, 'READY', 'PAID', 'FLUTTERWAVE', $10, $11, $12, $12)`,
      [
        orderId,
        orderNumber,
        customer.id,
        business.id,
        params.deliveryArea,
        `Suite 4, ${params.deliveryArea} Axis, Osogbo`,
        "Hot meal \u2014 deliver promptly.",
        price,
        price + 84500,
        paymentRef,
        orderIsDemo,
        nowIso
      ]
    );
    await db.execute(
      `INSERT INTO order_items (id, order_id, menu_item_id, pharmacy_product_id, item_name, unit_price_kobo, quantity, line_total_kobo)
       VALUES ($1, $2, $3, NULL, $4, $5, 1, $5)`,
      [crypto22.randomUUID(), orderId, menuItem.id, menuItem.name, price]
    );
  }
  const dispatchResult = await dispatchOrderWaveDetailed(orderId, { dispatchSource: "AUTO_WAVE" });
  return { isDemo: orderIsDemo, targetPool, ...dispatchResult };
}
async function triggerEmergencyRescueDrill(incidentType) {
  if (!isDemoDataEnabled()) {
    throw new ForbiddenError("Simulated SOS rescue drills require ENABLE_DEMO_DATA=true.");
  }
  const db = getDb();
  let active = await db.queryOne(
    `SELECT dr.id AS delivery_id, rp.id AS rider_id, rp.user_id, rll.latitude, rll.longitude
     FROM delivery_requests dr
     JOIN orders o ON o.id = dr.order_id
     JOIN rider_profiles rp ON rp.id = dr.rider_id
     LEFT JOIN rider_latest_location rll ON rll.rider_id = rp.id
     WHERE dr.rider_id IS NOT NULL
       AND dr.status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')
       AND (rp.is_demo = TRUE OR o.is_demo = TRUE)
     ORDER BY dr.updated_at DESC LIMIT 1`
  );
  if (!active) {
    const sim = await simulateReadyOrderDispatch({ category: "RESTAURANT", deliveryArea: "Dada Estate", targetPool: "DEMO" });
    const pendingOffer = await db.queryOne(
      "SELECT id, rider_id FROM delivery_offers WHERE order_id = $1 AND status = 'PENDING' ORDER BY created_at DESC LIMIT 1",
      [sim.orderId]
    );
    if (!pendingOffer) {
      throw new ConflictError("Need at least 2 approved online demo riders to demonstrate SOS rescue reassignment.");
    }
    const accepted = await acceptDeliveryOffer(pendingOffer.rider_id, pendingOffer.id);
    const loc = await db.queryOne(
      "SELECT latitude, longitude FROM rider_latest_location WHERE rider_id = $1",
      [pendingOffer.rider_id]
    );
    const rp = await db.queryOne(
      "SELECT user_id FROM rider_profiles WHERE id = $1",
      [pendingOffer.rider_id]
    );
    active = {
      delivery_id: accepted.deliveryId,
      rider_id: pendingOffer.rider_id,
      user_id: rp.user_id,
      latitude: loc ? toNum(loc.latitude) : 7.7725,
      longitude: loc ? toNum(loc.longitude) : 4.552
    };
  }
  return reportRiderEmergency(active.rider_id, active.user_id, {
    incidentType,
    severity: "CRITICAL",
    latitude: active.latitude ?? 7.7725,
    longitude: active.longitude ?? 4.552,
    description: incidentType === "VEHICLE_BREAKDOWN" ? "Motorcycle chain failure near Olaiya Flyover \u2014 parcel intact, requesting immediate backup rider." : "Rider SOS beacon activated near Gbongan Road corridor \u2014 urgent backup dispatch requested.",
    deliveryId: active.delivery_id,
    isDemo: true
  });
}

// src/server/routes/orderRoutes.ts
var orderRouter = Router4();
var orderLimiter = rateLimit({ keyPrefix: "order", windowMs: 6e4, maxRequests: 20 });
orderRouter.get(
  "/mine",
  requireRole("CUSTOMER"),
  asyncHandler(async (req, res) => {
    const orders = await listCustomerOrders(req.authUser.id);
    res.json({ orders });
  })
);
orderRouter.get(
  "/:id/tracking",
  requireAuth,
  asyncHandler(async (req, res) => {
    const tracking = await getAuthorizedOrderTracking(req.authUser, String(req.params.id));
    res.json(tracking);
  })
);
orderRouter.post(
  "/",
  requireRole("CUSTOMER"),
  orderLimiter,
  asyncHandler(async (req, res) => {
    const input = createOrderSchema.parse(req.body);
    const order = await createOrder(
      req.authUser,
      {
        businessId: input.businessId,
        fulfilmentMethod: input.fulfilmentMethod,
        deliveryArea: input.deliveryArea,
        deliveryAddress: input.deliveryAddress,
        deliveryInstructions: input.deliveryInstructions,
        prescriptionReference: input.prescriptionReference,
        customerPhone: input.customerPhone,
        idempotencyKey: input.idempotencyKey,
        intentId: input.intentId,
        paymentProvider: input.paymentProvider,
        items: input.items.map((i) => ({
          menuItemId: i.menuItemId,
          pharmacyProductId: i.pharmacyProductId,
          quantity: i.quantity
        }))
      },
      req.requestId
    );
    res.status(201).json({ order });
  })
);

// src/server/routes/paymentRoutes.ts
import { Router as Router5 } from "express";
import { z as z3 } from "zod";
init_env();
init_auth();
init_errorHandler();
init_paymentService();
var paymentRouter = Router5();
var paymentLimiter = rateLimit({ keyPrefix: "payment", windowMs: 6e4, maxRequests: 30 });
function resolveTrustedRequestOrigin(req) {
  const forwardedProto = req.headers["x-forwarded-proto"]?.split(",")[0]?.trim();
  const forwardedHost = req.headers["x-forwarded-host"]?.split(",")[0]?.trim();
  const host = forwardedHost || req.get("host") || "";
  if (!host || !isTrustedOriginHost(host)) return void 0;
  const hostname = host.split(":")[0]?.toLowerCase() || "";
  const isLocal = hostname === "localhost" || hostname === "127.0.0.1";
  const proto = forwardedProto === "https" || forwardedProto === "http" ? forwardedProto : isLocal ? req.protocol || "http" : "https";
  return `${proto}://${host}`;
}
var initSchema = z3.object({
  orderId: entityIdSchema,
  paymentProvider: z3.enum(["FLUTTERWAVE", "PAYSTACK"]).optional()
});
paymentRouter.post(
  "/initialize",
  requireAuth,
  paymentLimiter,
  asyncHandler(async (req, res) => {
    const { orderId, paymentProvider } = initSchema.parse(req.body);
    const result = await initializeOrderPayment(req.authUser, orderId, paymentProvider, req.requestId, {
      requestOrigin: resolveTrustedRequestOrigin(req)
    });
    res.json(result);
  })
);
var verifySchema = z3.object({
  reference: z3.string().trim().min(3).max(160),
  orderId: optionalEntityIdSchema,
  provider: z3.enum(["FLUTTERWAVE", "PAYSTACK"]).optional(),
  transactionId: z3.string().trim().max(120).optional(),
  gatewayStatus: z3.string().trim().max(40).optional()
});
paymentRouter.post(
  "/verify",
  requireAuth,
  paymentLimiter,
  asyncHandler(async (req, res) => {
    const body = verifySchema.parse(req.body);
    const result = await verifyOrderPaymentWithGateway(req.authUser, body, req.requestId);
    res.json(result);
  })
);
var normalizedWebhookSchema = z3.object({
  provider: z3.enum(["FLUTTERWAVE", "PAYSTACK"]),
  eventId: z3.string().min(3),
  reference: z3.string().min(3),
  amountKobo: z3.number().int().nonnegative(),
  currency: z3.string().trim().min(3).max(12).optional(),
  gatewayTransactionId: z3.string().min(2),
  status: z3.enum(["successful", "failed"])
});
var nativeGatewayWebhookSchema = z3.object({
  event: z3.string().min(3),
  data: z3.object({
    id: z3.union([z3.string(), z3.number()]),
    reference: z3.string().min(3).optional(),
    tx_ref: z3.string().min(3).optional(),
    amount: z3.number().nonnegative(),
    charged_amount: z3.number().nonnegative().optional(),
    currency: z3.string().optional(),
    status: z3.string().optional()
  })
});
function parseWebhookPayload(req) {
  const normalized = normalizedWebhookSchema.safeParse(req.body);
  if (normalized.success) {
    return normalized.data;
  }
  const native = nativeGatewayWebhookSchema.safeParse(req.body);
  if (!native.success) {
    throw normalized.error;
  }
  const { event, data } = native.data;
  const hasPaystackSig = typeof req.headers["x-paystack-signature"] === "string";
  const hasFlwSig = typeof req.headers["verif-hash"] === "string";
  const isPaystack = hasPaystackSig && !hasFlwSig || !hasFlwSig && Boolean(data.reference) && !data.tx_ref || event === "charge.success" || event === "charge.failed";
  const provider = isPaystack ? "PAYSTACK" : "FLUTTERWAVE";
  const reference = provider === "PAYSTACK" ? data.reference || data.tx_ref : data.tx_ref || data.reference;
  if (!reference) {
    throw new AppError(400, "VALIDATION_ERROR", "Missing transaction reference in webhook payload.");
  }
  const rawStatus = (data.status || "").toLowerCase();
  const status = event === "charge.success" || rawStatus === "success" || rawStatus === "successful" ? "successful" : "failed";
  const amountKobo = provider === "PAYSTACK" ? Math.round(data.amount) : Math.round((data.charged_amount ?? data.amount) * 100);
  return {
    provider,
    eventId: `native:${provider}:${event}:${data.id}:${reference}`,
    reference,
    amountKobo,
    currency: data.currency,
    gatewayTransactionId: String(data.id),
    status
  };
}
paymentRouter.post(
  "/webhook",
  paymentLimiter,
  asyncHandler(async (req, res) => {
    const body = parseWebhookPayload(req);
    const hasLiveSig = typeof req.headers["verif-hash"] === "string" || typeof req.headers["x-paystack-signature"] === "string";
    if (req.headers["x-nitosi-sandbox-sig"] && !hasLiveSig) {
      throw new UnauthorizedError("Sandbox signatures are not accepted on the live webhook endpoint.");
    }
    const signatureHeader = body.provider === "FLUTTERWAVE" ? req.headers["verif-hash"] : req.headers["x-paystack-signature"];
    const rawBody = req.rawBody;
    const result = await verifyAndProcessPaymentWebhook({
      provider: body.provider,
      eventId: body.eventId,
      reference: body.reference,
      amountKobo: body.amountKobo,
      currency: body.currency,
      gatewayTransactionId: body.gatewayTransactionId,
      status: body.status,
      signatureHeader,
      rawBody,
      requestId: req.requestId
    });
    res.json(result);
  })
);
var sandboxCompleteSchema = z3.object({
  provider: z3.enum(["FLUTTERWAVE", "PAYSTACK"]),
  eventId: z3.string().min(3),
  reference: z3.string().min(3),
  amountKobo: z3.number().int().positive(),
  gatewayTransactionId: z3.string().min(2),
  status: z3.enum(["successful", "failed"])
});
paymentRouter.post(
  "/sandbox/complete",
  paymentLimiter,
  asyncHandler(async (req, res) => {
    const body = sandboxCompleteSchema.parse(req.body);
    const sandboxSignatureHeader = req.headers["x-nitosi-sandbox-sig"];
    const result = await completeSandboxPayment({
      provider: body.provider,
      eventId: body.eventId,
      reference: body.reference,
      amountKobo: body.amountKobo,
      gatewayTransactionId: body.gatewayTransactionId,
      status: body.status,
      sandboxSignatureHeader,
      actor: req.authUser ?? void 0,
      requestId: req.requestId
    });
    res.json(result);
  })
);

// src/server/routes/merchantRoutes.ts
init_auth();
import express, { Router as Router6 } from "express";
import { z as z4 } from "zod";
init_errorHandler();

// src/server/services/merchantService.ts
init_client();
init_errorHandler();
init_searchService();
init_verificationService();
init_adminService();
import crypto23 from "node:crypto";
async function getMerchantBusiness(organisationId) {
  const db = getDb();
  const row = await db.queryOne(
    "SELECT id FROM businesses WHERE organisation_id = $1 LIMIT 1",
    [organisationId]
  );
  if (!row) throw new NotFoundError("No business profile found for your organisation.");
  const details = await getBusinessBySlugOrId(row.id, { includeUnverified: true });
  if (!details) throw new NotFoundError("Business profile unavailable.");
  const enqStats = await db.queryOne(
    `SELECT COUNT(*)::int AS total,
            COALESCE(SUM(CASE WHEN status = 'CONFIRMED_AVAILABLE' THEN 1 ELSE 0 END), 0)::int AS confirmed,
            COALESCE(SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END), 0)::int AS pending
     FROM availability_enquiries WHERE business_id = $1`,
    [row.id]
  );
  const ordStats = await db.queryOne(
    `SELECT COUNT(*)::int AS total,
            COALESCE(SUM(CASE WHEN payment_status = 'PAID' THEN subtotal_kobo ELSE 0 END), 0)::bigint AS revenue
     FROM orders WHERE business_id = $1`,
    [row.id]
  );
  const verification = await getMerchantVerificationWorkspace(organisationId);
  return {
    business: details.business,
    pharmacyProducts: details.pharmacyProducts,
    menuItems: details.menuItems,
    verification,
    analytics: {
      totalEnquiries: Number(enqStats?.total ?? 0),
      confirmedEnquiries: Number(enqStats?.confirmed ?? 0),
      pendingEnquiries: Number(enqStats?.pending ?? 0),
      totalOrders: Number(ordStats?.total ?? 0),
      revenueKobo: Number(ordStats?.revenue ?? 0)
    }
  };
}
async function updateMerchantBusinessProfile(organisationId, input) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const bizId = await withTransaction(async (tx) => {
    const biz = await tx.queryOne(
      "SELECT id FROM businesses WHERE organisation_id = $1 LIMIT 1",
      [organisationId]
    );
    if (!biz) throw new NotFoundError("Business not found.");
    await tx.execute(
      `UPDATE businesses
       SET tagline = $1, description = $2, phone = $3, address = $4, landmark = $5, area = $6, updated_at = $7
       WHERE id = $8`,
      [input.tagline, input.description, input.phone, input.address, input.landmark, input.area, nowIso, biz.id]
    );
    return biz.id;
  });
  return (await getBusinessBySlugOrId(bizId, { includeUnverified: true })).business;
}
async function updateMerchantBusinessHours(organisationId, hours) {
  const bizId = await withTransaction(async (tx) => {
    const biz = await tx.queryOne(
      "SELECT id FROM businesses WHERE organisation_id = $1 LIMIT 1",
      [organisationId]
    );
    if (!biz) throw new NotFoundError("Business not found.");
    for (const h of hours) {
      await tx.execute(
        `INSERT INTO business_hours (id, business_id, day_of_week, open_time, close_time, is_closed)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT(business_id, day_of_week) DO UPDATE SET
           open_time = excluded.open_time,
           close_time = excluded.close_time,
           is_closed = excluded.is_closed`,
        [crypto23.randomUUID(), biz.id, h.dayOfWeek, h.openTime, h.closeTime, Boolean(h.isClosed)]
      );
    }
    await tx.execute("UPDATE businesses SET hours_verified = TRUE, updated_at = $1 WHERE id = $2", [
      (/* @__PURE__ */ new Date()).toISOString(),
      biz.id
    ]);
    return biz.id;
  });
  return (await getBusinessBySlugOrId(bizId, { includeUnverified: true })).business;
}
async function upsertMerchantPharmacyProduct(organisationId, input, actor, requestId) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const product = await withTransaction(async (tx) => {
    const biz = await tx.queryOne(
      "SELECT id, name, slug, area, type, verification_status FROM businesses WHERE organisation_id = $1 LIMIT 1",
      [organisationId]
    );
    if (!biz) throw new NotFoundError("Business not found.");
    if (biz.type !== "PHARMACY") {
      throw new ForbiddenError("Only pharmacy accounts may manage pharmaceutical catalogue entries.");
    }
    const id = crypto23.randomUUID();
    const priceKobo = typeof input.indicativePriceNaira === "number" ? Math.round(input.indicativePriceNaira * 100) : null;
    const confirmedAt = input.availabilityConfidence === "PROVIDER_CONFIRMED" || input.availabilityConfidence === "UNAVAILABLE" ? nowIso : null;
    const stockQty = typeof input.stockQuantity === "number" ? Math.max(0, input.stockQuantity) : 10;
    await tx.execute(
      `INSERT INTO pharmacy_products (
        id, business_id, name, brand, generic_name, description, image_url,
        strength_or_pack, category, requires_pharmacist_review, requires_prescription,
        regulatory_classification, listing_status, availability_confidence,
        indicative_price_kobo, stock_quantity, last_confirmed_at, notes, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, FALSE, 'NOT_APPROVED', 'PENDING_ADMIN_APPROVAL', $11, $12, $13, $14, $15, $16, $17)`,
      [
        id,
        biz.id,
        input.name,
        input.brand || "",
        input.genericName,
        input.description || input.notes || "",
        "/images/pharm_alafia_counter.jpg",
        input.strengthOrPack,
        input.category,
        Boolean(input.requiresPharmacistReview),
        input.availabilityConfidence,
        priceKobo,
        stockQty,
        confirmedAt,
        input.notes,
        nowIso,
        nowIso
      ]
    );
    const row = await tx.queryOne("SELECT * FROM pharmacy_products WHERE id = $1", [id]);
    return mapPharmacyProductRow(row, {
      id: biz.id,
      name: biz.name,
      slug: biz.slug,
      area: biz.area,
      verificationStatus: biz.verification_status
    });
  });
  await recordAuditLogSafe({
    actor: actor ?? null,
    actorId: actor?.id || organisationId,
    actorRole: actor?.role || "MERCHANT_OWNER",
    action: "PRODUCT_CREATED",
    entityType: "PHARMACY_PRODUCT",
    entityId: product.id,
    requestId,
    details: `Created pharmacy product ${product.name}`
  });
  return product;
}
async function updatePharmacyProductConfidence(organisationId, productId, confidence, stockQuantity, actor, requestId) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  await withTransaction(async (tx) => {
    const row = await tx.queryOne(
      `SELECT p.id, b.organisation_id
       FROM pharmacy_products p
       JOIN businesses b ON b.id = p.business_id
       WHERE p.id = $1 LIMIT 1`,
      [productId]
    );
    if (!row) throw new NotFoundError("Product not found.");
    if (row.organisation_id !== organisationId) throw new ForbiddenError("Tenant access denied.");
    const confirmedAt = confidence === "PROVIDER_CONFIRMED" || confidence === "UNAVAILABLE" ? nowIso : null;
    await tx.execute(
      `UPDATE pharmacy_products
       SET availability_confidence = $1,
           stock_quantity = COALESCE($2, stock_quantity),
           last_confirmed_at = COALESCE($3, last_confirmed_at),
           updated_at = $4
       WHERE id = $5`,
      [confidence, stockQuantity ?? null, confirmedAt, nowIso, productId]
    );
  });
  await recordAuditLogSafe({
    actor: actor ?? null,
    actorId: actor?.id || organisationId,
    actorRole: actor?.role || "MERCHANT_OWNER",
    action: "PRODUCT_MODIFIED",
    entityType: "PHARMACY_PRODUCT",
    entityId: productId,
    requestId,
    details: `Updated product availability confidence to ${confidence}`
  });
}
async function createMerchantMenuItem(organisationId, input, actor, requestId) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const item = await withTransaction(async (tx) => {
    const biz = await tx.queryOne(
      "SELECT id, type FROM businesses WHERE organisation_id = $1 LIMIT 1",
      [organisationId]
    );
    if (!biz) throw new NotFoundError("Business not found.");
    if (biz.type === "PHARMACY") {
      throw new ForbiddenError("Pharmacies manage items through the pharmaceutical catalogue rather than food menus.");
    }
    const id = crypto23.randomUUID();
    const priceKobo = Math.round(input.priceNaira * 100);
    await tx.execute(
      `INSERT INTO menu_items (
        id, business_id, menu_category, name, description, price_kobo, prep_time_minutes,
        is_available, dietary_note, image_url, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        id,
        biz.id,
        input.menuCategory,
        input.name,
        input.description,
        priceKobo,
        input.prepTimeMinutes,
        Boolean(input.isAvailable),
        input.dietaryNote || null,
        "/images/menu_jollof_goat.jpg",
        nowIso,
        nowIso
      ]
    );
    return {
      id,
      businessId: biz.id,
      menuCategory: input.menuCategory,
      name: input.name,
      description: input.description,
      priceKobo,
      prepTimeMinutes: input.prepTimeMinutes,
      isAvailable: input.isAvailable,
      dietaryNote: input.dietaryNote || null,
      imageUrl: "/images/menu_jollof_goat.jpg"
    };
  });
  await recordAuditLogSafe({
    actor: actor ?? null,
    actorId: actor?.id || organisationId,
    actorRole: actor?.role || "MERCHANT_OWNER",
    action: "PRODUCT_CREATED",
    entityType: "MENU_ITEM",
    entityId: item.id,
    requestId,
    details: `Created menu item ${item.name}`
  });
  return item;
}
async function toggleMenuItemAvailability(organisationId, menuItemId, isAvailable, actor, requestId) {
  await withTransaction(async (tx) => {
    const row = await tx.queryOne(
      `SELECT m.id, b.organisation_id
       FROM menu_items m
       JOIN businesses b ON b.id = m.business_id
       WHERE m.id = $1 LIMIT 1`,
      [menuItemId]
    );
    if (!row) throw new NotFoundError("Menu item not found.");
    if (row.organisation_id !== organisationId) throw new ForbiddenError("Tenant access denied.");
    await tx.execute("UPDATE menu_items SET is_available = $1, updated_at = $2 WHERE id = $3", [
      Boolean(isAvailable),
      (/* @__PURE__ */ new Date()).toISOString(),
      menuItemId
    ]);
  });
  await recordAuditLogSafe({
    actor: actor ?? null,
    actorId: actor?.id || organisationId,
    actorRole: actor?.role || "MERCHANT_OWNER",
    action: "PRODUCT_MODIFIED",
    entityType: "MENU_ITEM",
    entityId: menuItemId,
    requestId,
    details: `Menu item availability set to ${isAvailable}`
  });
}

// src/server/routes/merchantRoutes.ts
init_orderService();

// src/server/services/deliveryService.ts
init_client();
init_errorHandler();
init_jobScheduler();
async function updateDeliveryProgress(actor, orderId, input) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const notification = await withTransaction(async (tx) => {
    const reqRow = await tx.queryOne(
      `SELECT d.id, o.customer_id, o.order_number, o.status AS order_status, b.organisation_id
       FROM delivery_requests d
       JOIN orders o ON o.id = d.order_id
       JOIN businesses b ON b.id = o.business_id
       WHERE d.order_id = $1 LIMIT 1`,
      [orderId]
    );
    if (!reqRow) throw new NotFoundError("Delivery request not found for this order.");
    if (actor.role !== "ADMIN" && reqRow.organisation_id !== actor.organisationId) {
      throw new ForbiddenError("Not authorised to update this delivery.");
    }
    if (input.isApproachingDestination && input.status !== "IN_TRANSIT") {
      throw new ConflictError("Approaching destination can only be marked while delivery is in transit.");
    }
    const approaching = input.status === "IN_TRANSIT" && Boolean(input.isApproachingDestination);
    await tx.execute(
      `UPDATE delivery_requests
       SET status = $1,
           is_approaching_destination = $2,
           estimated_minutes = CASE WHEN $3 THEN 4 ELSE estimated_minutes END,
           proof_note = COALESCE($4, proof_note),
           issue_report = COALESCE($5, issue_report),
           updated_at = $6
       WHERE id = $7`,
      [input.status, approaching, approaching, input.proofNote ?? null, input.issueReport ?? null, nowIso, reqRow.id]
    );
    if (input.status === "IN_TRANSIT" && reqRow.order_status !== "OUT_FOR_DELIVERY") {
      await tx.execute("UPDATE orders SET status = 'OUT_FOR_DELIVERY', updated_at = $1 WHERE id = $2", [
        nowIso,
        orderId
      ]);
    }
    if (input.status === "DELIVERED") {
      await tx.execute("UPDATE orders SET status = 'DELIVERED', updated_at = $1 WHERE id = $2", [nowIso, orderId]);
    }
    return {
      userId: reqRow.customer_id,
      title: `Delivery update for ${reqRow.order_number}`,
      message: input.issueReport ? `Delivery issue noted: ${input.issueReport}` : approaching ? `Your order ${reqRow.order_number} w\xE0 n\xEDt\xF2s\xED! Rider is nearly at your drop-off point.` : input.status === "IN_TRANSIT" ? "Your order is on its way!" : `Partner delivery status: ${input.status.replace(/_/g, " ").toLowerCase()}.`
    };
  });
  await createNotificationSafe({
    ...notification,
    category: "ORDER"
  });
}

// src/server/routes/merchantRoutes.ts
init_verificationService();
init_storageService();
var merchantRouter = Router6();
var verificationWriteLimiter = rateLimit({
  keyPrefix: "merchant-verify",
  windowMs: 6e4,
  maxRequests: 25
});
merchantRouter.get(
  "/workspace",
  asyncHandler(async (req, res) => {
    const { organisationId } = requireMerchantTenant(req);
    const [workspace, enquiries, orders] = await Promise.all([
      getMerchantBusiness(organisationId),
      listMerchantEnquiries(organisationId),
      listMerchantOrders(organisationId)
    ]);
    res.json({ ...workspace, enquiries, orders });
  })
);
merchantRouter.get(
  "/verification",
  asyncHandler(async (req, res) => {
    const { organisationId } = requireMerchantTenant(req);
    res.json(await getMerchantVerificationWorkspace(organisationId));
  })
);
merchantRouter.post(
  "/verification/photos",
  verificationWriteLimiter,
  express.raw({
    type: ["image/jpeg", "image/png", "image/webp", "application/octet-stream"],
    limit: MAX_VERIFICATION_IMAGE_BYTES + 1024
  }),
  asyncHandler(async (req, res) => {
    const { user, organisationId } = requireMerchantTenant(req);
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      throw new AppError(
        400,
        "INVALID_IMAGE_UPLOAD",
        "Upload a valid JPEG, PNG, or WebP photograph (up to 5 MB)."
      );
    }
    const rawName = req.headers["x-filename"];
    const filename = typeof rawName === "string" && rawName.trim() ? decodeURIComponent(rawName.trim()) : "premises.jpg";
    const photo = await uploadBusinessVerificationPhoto({
      organisationId,
      userId: user.id,
      buffer: req.body,
      declaredMimeType: typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : void 0,
      originalFilename: filename
    });
    res.status(201).json({ photo });
  })
);
merchantRouter.delete(
  "/verification/photos/:id",
  verificationWriteLimiter,
  asyncHandler(async (req, res) => {
    const { organisationId } = requireMerchantTenant(req);
    await removeBusinessVerificationPhoto(organisationId, String(req.params.id));
    res.json({ ok: true });
  })
);
merchantRouter.post(
  "/verification",
  verificationWriteLimiter,
  asyncHandler(async (req, res) => {
    const { user, organisationId } = requireMerchantTenant(req);
    const input = submitBusinessVerificationSchema.parse(req.body);
    const verification = await submitBusinessVerification({
      organisationId,
      userId: user.id,
      userEmail: user.email,
      userRole: user.role,
      requestId: req.requestId,
      input
    });
    const workspace = await getMerchantBusiness(organisationId);
    res.status(200).json({ verification, business: workspace.business });
  })
);
merchantRouter.patch(
  "/profile",
  asyncHandler(async (req, res) => {
    const { organisationId } = requireMerchantTenant(req);
    const input = updateBusinessProfileSchema.parse(req.body);
    const business = await updateMerchantBusinessProfile(organisationId, {
      tagline: input.tagline,
      description: input.description,
      phone: input.phone,
      address: input.address,
      landmark: input.landmark,
      area: input.area
    });
    res.json({ business });
  })
);
merchantRouter.put(
  "/hours",
  asyncHandler(async (req, res) => {
    const { organisationId } = requireMerchantTenant(req);
    const input = updateBusinessHoursSchema.parse(req.body);
    const business = await updateMerchantBusinessHours(organisationId, input.hours);
    res.json({ business });
  })
);
merchantRouter.post(
  "/pharmacy-products",
  asyncHandler(async (req, res) => {
    const { user, organisationId } = requireMerchantTenant(req);
    const input = createPharmacyProductSchema.parse(req.body);
    const product = await upsertMerchantPharmacyProduct(
      organisationId,
      {
        name: input.name,
        brand: input.brand,
        genericName: input.genericName,
        description: input.description,
        strengthOrPack: input.strengthOrPack,
        category: input.category,
        requiresPharmacistReview: input.requiresPharmacistReview,
        availabilityConfidence: input.availabilityConfidence,
        indicativePriceNaira: input.indicativePriceNaira,
        stockQuantity: input.stockQuantity,
        notes: input.notes
      },
      user,
      req.requestId
    );
    res.status(201).json({ product });
  })
);
var confidenceSchema = z4.object({
  availabilityConfidence: z4.enum([
    "PROVIDER_CONFIRMED",
    "AWAITING_CONFIRMATION",
    "UNVERIFIED",
    "UNAVAILABLE"
  ]),
  stockQuantity: z4.number().int().min(0).max(5e3).optional()
});
merchantRouter.patch(
  "/pharmacy-products/:id/confidence",
  asyncHandler(async (req, res) => {
    const { user, organisationId } = requireMerchantTenant(req);
    const parsed = confidenceSchema.parse(req.body);
    await updatePharmacyProductConfidence(
      organisationId,
      String(req.params.id),
      parsed.availabilityConfidence,
      parsed.stockQuantity,
      user,
      req.requestId
    );
    res.json({ ok: true });
  })
);
merchantRouter.post(
  "/menu-items",
  asyncHandler(async (req, res) => {
    const { user, organisationId } = requireMerchantTenant(req);
    const input = createMenuItemSchema.parse(req.body);
    const item = await createMerchantMenuItem(
      organisationId,
      {
        menuCategory: input.menuCategory,
        name: input.name,
        description: input.description,
        priceNaira: input.priceNaira,
        prepTimeMinutes: input.prepTimeMinutes,
        isAvailable: input.isAvailable,
        dietaryNote: input.dietaryNote
      },
      user,
      req.requestId
    );
    res.status(201).json({ item });
  })
);
merchantRouter.patch(
  "/menu-items/:id/availability",
  asyncHandler(async (req, res) => {
    const { user, organisationId } = requireMerchantTenant(req);
    const { isAvailable } = z4.object({ isAvailable: z4.boolean() }).parse(req.body);
    await toggleMenuItemAvailability(organisationId, String(req.params.id), isAvailable, user, req.requestId);
    res.json({ ok: true });
  })
);
merchantRouter.post(
  "/enquiries/:id/respond",
  asyncHandler(async (req, res) => {
    const { user, organisationId } = requireMerchantTenant(req);
    const input = respondEnquirySchema.parse(req.body);
    const enquiry = await respondToEnquiry(user, organisationId, String(req.params.id), {
      status: input.status,
      quotedPriceNaira: input.quotedPriceNaira,
      collectionReadyText: input.collectionReadyText,
      eligibleForLocalDelivery: input.eligibleForLocalDelivery,
      pharmacistNote: input.pharmacistNote
    });
    res.json({ enquiry });
  })
);
merchantRouter.post(
  "/orders/:id/status",
  asyncHandler(async (req, res) => {
    const { user, organisationId } = requireMerchantTenant(req);
    const input = updateOrderStatusSchema.parse(req.body);
    const order = await transitionMerchantOrderStatus(
      user,
      organisationId,
      String(req.params.id),
      input.nextStatus,
      input.note,
      { verifyPrescription: input.verifyPrescription, requestId: req.requestId }
    );
    res.json({ order });
  })
);
var deliveryUpdateSchema = z4.object({
  status: z4.enum(["REQUESTED", "ASSIGNED", "PICKED_UP", "IN_TRANSIT", "DELIVERED", "ISSUE_REPORTED"]),
  isApproachingDestination: z4.boolean().optional(),
  proofNote: z4.string().trim().max(240).optional(),
  issueReport: z4.string().trim().max(240).optional()
});
merchantRouter.post(
  "/orders/:id/delivery",
  asyncHandler(async (req, res) => {
    const { user } = requireMerchantTenant(req);
    const input = deliveryUpdateSchema.parse(req.body);
    await updateDeliveryProgress(user, String(req.params.id), input);
    res.json({ ok: true });
  })
);

// src/server/routes/adminRoutes.ts
init_demoConfig();
init_auth();
init_errorHandler();
import { Router as Router7 } from "express";
import { z as z5 } from "zod";
init_adminService();
init_paymentService();
init_jobScheduler();
init_env();
init_riderService();
init_dispatchService();

// src/server/services/diagnosticsService.ts
init_client();
init_demoConfig();
init_requestLogger();
init_errorHandler();
init_dispatchService();
import crypto25 from "node:crypto";

// src/server/services/deliveryLifecycleService.ts
init_client();
init_errorHandler();
init_jobScheduler();
init_realtimeService();
init_requestLogger();
init_routingService();
init_stateMachines();
import crypto24 from "node:crypto";
var PICKUP_PROXIMITY_METERS = 350;
async function getRiderActiveDelivery(riderId) {
  const db = getDb();
  const row = await db.queryOne(
    `SELECT dr.id AS delivery_id, dr.order_id, dr.status AS delivery_status,
            dr.estimated_minutes, dr.estimated_earnings_kobo, dr.is_approaching_destination,
            dr.arrived_pickup_at, dr.picked_up_at, dr.arrived_dropoff_at, dr.completed_at,
            o.order_number, o.order_category, o.status AS order_status,
            b.id AS business_id, b.name AS business_name, b.phone AS business_phone,
            b.area AS business_area, b.address AS business_address,
            b.latitude AS pickup_lat, b.longitude AS pickup_lng,
            u.full_name AS customer_name, u.phone AS customer_phone,
            o.delivery_area, o.delivery_address, o.delivery_instructions,
            o.requires_pharmacist_confirmation, o.requires_prescription_validation, o.prescription_verified
     FROM delivery_requests dr
     JOIN orders o ON o.id = dr.order_id
     JOIN businesses b ON b.id = o.business_id
     JOIN users u ON u.id = o.customer_id
     WHERE dr.rider_id = $1 AND dr.status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')
     ORDER BY dr.updated_at DESC
     LIMIT 1`,
    [riderId]
  );
  if (!row) return null;
  const itemsRes = await db.query(
    "SELECT id, item_name, quantity FROM order_items WHERE order_id = $1",
    [row.order_id]
  );
  const dropoff = resolveOsogboAreaCoordinates(row.delivery_area);
  const pickupLat = toNum(row.pickup_lat);
  const pickupLng = toNum(row.pickup_lng);
  let stage = "TO_PICKUP";
  if (row.delivery_status === "PICKED_UP" || row.delivery_status === "IN_TRANSIT") {
    stage = "TO_CUSTOMER";
  } else if (row.arrived_pickup_at) {
    stage = "AT_PICKUP";
  }
  const riderLoc = await db.queryOne(
    "SELECT latitude, longitude FROM rider_latest_location WHERE rider_id = $1 LIMIT 1",
    [riderId]
  );
  const fromLat = riderLoc ? toNum(riderLoc.latitude) : pickupLat;
  const fromLng = riderLoc ? toNum(riderLoc.longitude) : pickupLng;
  const targetLat = stage === "TO_CUSTOMER" ? dropoff.lat : pickupLat;
  const targetLng = stage === "TO_CUSTOMER" ? dropoff.lng : pickupLng;
  const routeToActiveTarget = await estimateMotorcycleRoute(fromLat, fromLng, targetLat, targetLng);
  return {
    deliveryId: row.delivery_id,
    orderId: row.order_id,
    orderNumber: row.order_number,
    orderCategory: row.order_category,
    orderStatus: row.order_status,
    deliveryStatus: row.delivery_status,
    stage,
    businessId: row.business_id,
    businessName: row.business_name,
    businessPhone: row.business_phone,
    businessArea: row.business_area,
    businessAddress: row.business_address,
    pickupLat,
    pickupLng,
    customerName: row.customer_name,
    customerPhone: row.customer_phone,
    deliveryArea: row.delivery_area,
    deliveryAddress: row.delivery_address,
    deliveryInstructions: row.delivery_instructions,
    dropoffLat: dropoff.lat,
    dropoffLng: dropoff.lng,
    requiresPharmacistConfirmation: toBool(row.requires_pharmacist_confirmation),
    requiresPrescriptionValidation: toBool(row.requires_prescription_validation),
    prescriptionVerified: toBool(row.prescription_verified),
    estimatedMinutes: toInt(row.estimated_minutes),
    estimatedEarningsKobo: toInt(row.estimated_earnings_kobo, 6e4),
    isApproachingDestination: toBool(row.is_approaching_destination),
    arrivedPickupAt: row.arrived_pickup_at,
    pickedUpAt: row.picked_up_at,
    arrivedDropoffAt: row.arrived_dropoff_at,
    completedAt: row.completed_at,
    items: itemsRes.rows.map((i) => ({
      id: i.id,
      itemName: i.item_name,
      quantity: toInt(i.quantity)
    })),
    routeToActiveTarget
  };
}
async function confirmArrivedAtPickup(riderId, deliveryId, coords) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const res = await withTransaction(async (tx) => {
    const row = await tx.queryOne(
      `SELECT dr.id, dr.order_id, dr.rider_id, dr.status, b.latitude AS pickup_lat, b.longitude AS pickup_lng
       FROM delivery_requests dr
       JOIN orders o ON o.id = dr.order_id
       JOIN businesses b ON b.id = o.business_id
       WHERE dr.id = $1 FOR UPDATE`,
      [deliveryId]
    );
    if (!row) throw new NotFoundError("Delivery not found.");
    if (row.rider_id !== riderId) throw new ForbiddenError("Not authorized for this delivery.");
    if (row.status !== "ASSIGNED") {
      throw new ConflictError(`Cannot mark pickup arrival when delivery is ${row.status}.`);
    }
    const proximityMeters = coords?.latitude !== void 0 && coords?.longitude !== void 0 ? Math.round(
      haversineDistanceMeters(
        coords.latitude,
        coords.longitude,
        toNum(row.pickup_lat),
        toNum(row.pickup_lng)
      )
    ) : null;
    await tx.execute(
      `UPDATE delivery_requests SET arrived_pickup_at = COALESCE(arrived_pickup_at, $1), updated_at = $1 WHERE id = $2`,
      [nowIso, deliveryId]
    );
    await tx.execute(
      `UPDATE rider_profiles SET operational_state = 'AT_PICKUP', updated_at = $1 WHERE id = $2`,
      [nowIso, riderId]
    );
    return { orderId: row.order_id, proximityMeters };
  });
  publishRealtimeEvent(`order:${res.orderId}`, "delivery:arrived_pickup", {
    deliveryId,
    orderId: res.orderId,
    proximityMeters: res.proximityMeters,
    withinGeofence: res.proximityMeters !== null ? res.proximityMeters <= PICKUP_PROXIMITY_METERS : null
  });
  return { arrivedPickupAt: nowIso, proximityMeters: res.proximityMeters };
}
async function confirmOrderPickedUp(riderId, deliveryId, proofNote) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const out = await withTransaction(async (tx) => {
    const row = await tx.queryOne(
      `SELECT dr.id, dr.order_id, o.order_number, o.customer_id, o.order_category,
              o.status AS order_status, o.requires_prescription_validation, o.prescription_verified,
              dr.rider_id, rp.full_name AS rider_name, dr.status AS delivery_status, dr.emergency_status
       FROM delivery_requests dr
       JOIN orders o ON o.id = dr.order_id
       JOIN rider_profiles rp ON rp.id = dr.rider_id
       WHERE dr.id = $1 FOR UPDATE`,
      [deliveryId]
    );
    if (!row) throw new NotFoundError("Delivery not found.");
    if (row.rider_id !== riderId) throw new ForbiddenError("Not authorized for this delivery.");
    if (row.delivery_status !== "ASSIGNED") {
      throw new ConflictError(`Cannot confirm pickup when delivery is ${row.delivery_status}.`);
    }
    const rescueHandoverAllowed = Boolean(row.emergency_status) && row.order_status === "OUT_FOR_DELIVERY";
    if (!rescueHandoverAllowed && row.order_status !== "READY" && row.order_status !== "READY_FOR_DISPATCH") {
      throw new ConflictError(
        `Merchant has not released this order for collection yet (order status: ${row.order_status}).`
      );
    }
    if (row.order_category === "PHARMACY" && toBool(row.requires_prescription_validation) && !toBool(row.prescription_verified)) {
      throw new ForbiddenError("Cannot pick up pharmacy order without verified pharmacist prescription sign-off.");
    }
    await tx.execute(
      `UPDATE delivery_requests
       SET status = 'IN_TRANSIT',
           arrived_pickup_at = COALESCE(arrived_pickup_at, $1),
           picked_up_at = $1,
           proof_note = COALESCE($2, proof_note),
           updated_at = $1
       WHERE id = $3`,
      [nowIso, proofNote ?? null, deliveryId]
    );
    await tx.execute(
      `UPDATE orders SET status = 'OUT_FOR_DELIVERY', updated_at = $1 WHERE id = $2`,
      [nowIso, row.order_id]
    );
    await tx.execute(
      `INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at)
       VALUES ($1, $2, 'OUT_FOR_DELIVERY', $3, $4, $5)`,
      [
        crypto24.randomUUID(),
        row.order_id,
        proofNote ? `Picked up by rider (${proofNote})` : "Picked up by rider and en route to customer.",
        row.rider_name,
        nowIso
      ]
    );
    await tx.execute(
      `UPDATE rider_profiles SET operational_state = 'TRAVELLING_TO_CUSTOMER', updated_at = $1 WHERE id = $2`,
      [nowIso, riderId]
    );
    return {
      orderId: row.order_id,
      orderNumber: row.order_number,
      customerId: row.customer_id
    };
  });
  await createNotificationSafe({
    userId: out.customerId,
    title: `Out for Delivery \xB7 ${out.orderNumber}`,
    message: "Your rider has picked up your order and is now on the way to you.",
    category: "ORDER"
  });
  publishRealtimeEvent(`order:${out.orderId}`, "delivery:picked_up", {
    deliveryId,
    orderId: out.orderId,
    status: "OUT_FOR_DELIVERY"
  });
  publishRealtimeEvent("ops:dispatch", "delivery:picked_up", {
    deliveryId,
    orderId: out.orderId,
    riderId
  });
  return { orderId: out.orderId, orderNumber: out.orderNumber };
}
async function confirmArrivedAtDropoff(riderId, deliveryId) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const out = await withTransaction(async (tx) => {
    const row = await tx.queryOne(
      `SELECT dr.id, dr.order_id, o.order_number, o.customer_id, dr.rider_id, dr.status
       FROM delivery_requests dr
       JOIN orders o ON o.id = dr.order_id
       WHERE dr.id = $1 FOR UPDATE`,
      [deliveryId]
    );
    if (!row) throw new NotFoundError("Delivery not found.");
    if (row.rider_id !== riderId) throw new ForbiddenError("Not authorized for this delivery.");
    if (row.status !== "PICKED_UP" && row.status !== "IN_TRANSIT") {
      throw new ConflictError(`Cannot mark drop-off arrival when delivery is ${row.status}.`);
    }
    await tx.execute(
      `UPDATE delivery_requests
       SET status = 'IN_TRANSIT',
           is_approaching_destination = TRUE,
           estimated_minutes = 2,
           arrived_dropoff_at = COALESCE(arrived_dropoff_at, $1),
           updated_at = $1
       WHERE id = $2`,
      [nowIso, deliveryId]
    );
    return {
      orderId: row.order_id,
      orderNumber: row.order_number,
      customerId: row.customer_id
    };
  });
  await createNotificationSafe({
    userId: out.customerId,
    title: `W\xE0 N\xEDt\xF2s\xED! Rider Arriving \xB7 ${out.orderNumber}`,
    message: "Your N\xEDt\xF2s\xED rider has arrived at your drop-off location.",
    category: "ORDER"
  });
  publishRealtimeEvent(`order:${out.orderId}`, "delivery:arrived_dropoff", {
    deliveryId,
    orderId: out.orderId
  });
}
async function completeDelivery(riderId, deliveryId, proofNote) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const out = await withTransaction(async (tx) => {
    const row = await tx.queryOne(
      `SELECT dr.id, dr.order_id, o.order_number, o.customer_id, dr.rider_id,
              rp.full_name AS rider_name, dr.status AS delivery_status,
              o.status AS order_status, dr.estimated_earnings_kobo
       FROM delivery_requests dr
       JOIN orders o ON o.id = dr.order_id
       JOIN rider_profiles rp ON rp.id = dr.rider_id
       WHERE dr.id = $1 FOR UPDATE`,
      [deliveryId]
    );
    if (!row) throw new NotFoundError("Delivery not found.");
    if (row.rider_id !== riderId) throw new ForbiddenError("Not authorized for this delivery.");
    if (row.delivery_status !== "PICKED_UP" && row.delivery_status !== "IN_TRANSIT") {
      throw new ConflictError(
        `Delivery must be picked up / in transit before completion (current status: ${row.delivery_status}).`
      );
    }
    await tx.execute(
      `UPDATE delivery_requests
       SET status = 'DELIVERED',
           is_approaching_destination = FALSE,
           completed_at = $1,
           proof_note = COALESCE($2, proof_note),
           updated_at = $1
       WHERE id = $3`,
      [nowIso, proofNote ?? "Delivered to customer", deliveryId]
    );
    await tx.execute(
      `UPDATE orders SET status = 'DELIVERED', updated_at = $1 WHERE id = $2`,
      [nowIso, row.order_id]
    );
    await tx.execute(
      `INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at)
       VALUES ($1, $2, 'DELIVERED', $3, $4, $5)`,
      [
        crypto24.randomUUID(),
        row.order_id,
        proofNote || "Delivered to customer and confirmed by rider.",
        row.rider_name,
        nowIso
      ]
    );
    await tx.execute(
      `UPDATE rider_profiles
       SET availability_status = 'ONLINE',
           operational_state = 'ONLINE_AVAILABLE',
           idle_since_at = $1,
           completed_deliveries_count = completed_deliveries_count + 1,
           last_active_at = $1,
           updated_at = $1
       WHERE id = $2`,
      [nowIso, riderId]
    );
    await tx.execute(
      `UPDATE rider_latest_location SET active_delivery_id = NULL WHERE rider_id = $1`,
      [riderId]
    );
    return {
      orderId: row.order_id,
      orderNumber: row.order_number,
      customerId: row.customer_id,
      earningsKobo: toInt(row.estimated_earnings_kobo, 6e4)
    };
  });
  await createNotificationSafe({
    userId: out.customerId,
    title: `Delivered \xB7 ${out.orderNumber}`,
    message: "Your N\xEDt\xF2s\xED order has been delivered. Thank you for ordering locally in Osogbo.",
    category: "ORDER"
  });
  emitStructuredLog("info", "dispatch_delivery_completed", {
    tag: "[DISPATCH]",
    message: `[DISPATCH] Delivery completed \u2014 rider returned to ONLINE_AVAILABLE`,
    deliveryId,
    orderId: out.orderId,
    orderNumber: out.orderNumber,
    riderId,
    deliveryStatus: "DELIVERED"
  });
  await Promise.allSettled([
    publishRealtimeEvent(`rider:${riderId}`, "delivery:updated", {
      deliveryId,
      orderId: out.orderId,
      status: "DELIVERED"
    }),
    publishRealtimeEvent(`order:${out.orderId}`, "delivery:completed", {
      deliveryId,
      orderId: out.orderId,
      status: "DELIVERED"
    }),
    publishRealtimeEvent("ops:dispatch", "delivery:completed", {
      deliveryId,
      orderId: out.orderId,
      riderId
    })
  ]);
  await flushRealtimeBroadcasts();
  return {
    orderId: out.orderId,
    orderNumber: out.orderNumber,
    earningsKobo: out.earningsKobo
  };
}
async function reportDeliveryIssue(riderId, deliveryId, issueType, details) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const out = await withTransaction(async (tx) => {
    const row = await tx.queryOne(
      `SELECT dr.id, dr.order_id, o.order_number, o.customer_id, dr.rider_id
       FROM delivery_requests dr
       JOIN orders o ON o.id = dr.order_id
       WHERE dr.id = $1 FOR UPDATE`,
      [deliveryId]
    );
    if (!row) throw new NotFoundError("Delivery not found.");
    if (row.rider_id !== riderId) throw new ForbiddenError("Not authorized for this delivery.");
    await tx.execute(
      `UPDATE delivery_requests
       SET status = 'ISSUE_REPORTED',
           issue_report = $1,
           updated_at = $2
       WHERE id = $3`,
      [`[${issueType}] ${details}`, nowIso, deliveryId]
    );
    return {
      orderId: row.order_id,
      orderNumber: row.order_number,
      customerId: row.customer_id
    };
  });
  await createNotificationSafe({
    userId: out.customerId,
    title: `Delivery Update \xB7 ${out.orderNumber}`,
    message: `Your rider flagged a delivery issue (${issueType.toLowerCase().replace(/_/g, " ")}): ${details}`,
    category: "ORDER"
  });
  publishRealtimeEvent("ops:dispatch", "delivery:issue_reported", {
    deliveryId,
    orderId: out.orderId,
    riderId,
    issueType,
    details
  });
}

// src/server/services/diagnosticsService.ts
init_locationService();
init_realtimeService();
var MAX_RETAINED_DIAGNOSTIC_LOGS = 500;
var inFlightTelemetryWrites = /* @__PURE__ */ new Set();
function eventNameForSource(source) {
  switch (source) {
    case "MOBILE_APP":
      return "diag:mobile";
    case "SERVER_HTTP":
      return "diag:http";
    case "REALTIME":
      return "diag:realtime";
    default:
      return "diag:dispatch";
  }
}
async function recordDiagnosticEvents(entries) {
  if (entries.length === 0) return 0;
  const db = getDb();
  let inserted = 0;
  for (const item of entries.slice(0, 25)) {
    const cleanDetails = sanitizeLogValue(item.details ?? {});
    const payload = {
      source: item.source,
      level: item.level,
      event: String(item.event || "log").slice(0, 120),
      message: String(item.message || item.event || "").slice(0, 500),
      riderId: item.riderId ?? null,
      riderName: item.riderName ?? null,
      orderId: item.orderId ?? null,
      route: item.route ?? null,
      statusCode: typeof item.statusCode === "number" ? item.statusCode : null,
      details: cleanDetails
    };
    await db.execute(
      `INSERT INTO analytics_events (id, event_name, actor_role, metadata_json, created_at)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [
        crypto25.randomUUID(),
        eventNameForSource(item.source),
        item.source === "MOBILE_APP" ? "RIDER" : "SERVER",
        JSON.stringify(payload),
        item.createdAt && !Number.isNaN(Date.parse(item.createdAt)) ? new Date(item.createdAt).toISOString() : (/* @__PURE__ */ new Date()).toISOString()
      ]
    );
    inserted += 1;
  }
  if (Math.random() < 0.15) {
    await db.execute(
      `DELETE FROM analytics_events
         WHERE event_name LIKE 'diag:%'
           AND id NOT IN (
             SELECT id FROM analytics_events
             WHERE event_name LIKE 'diag:%'
             ORDER BY created_at DESC
             LIMIT $1
           )`,
      [MAX_RETAINED_DIAGNOSTIC_LOGS]
    ).catch(() => {
    });
  }
  return inserted;
}
function enqueueDiagnosticLogFromLogger(level, event, fields) {
  if (process.env.NODE_ENV === "test" && process.env.NITOSI_PERSIST_DIAGNOSTICS !== "true") {
    return;
  }
  if (!hasDbInstance()) {
    return;
  }
  const route = typeof fields.route === "string" ? fields.route : null;
  const statusCode = typeof fields.statusCode === "number" ? fields.statusCode : null;
  const tag = typeof fields.tag === "string" ? fields.tag : null;
  if (route && (route.includes("/dispatch/logs") || route.includes("/telemetry"))) {
    return;
  }
  if (event === "http_request" && statusCode && statusCode < 400) {
    if (!route || !route.startsWith("/api/rider/")) {
      return;
    }
    if (route === "/api/rider/me" || route === "/api/rider/jobs" || route === "/api/rider/offers") {
      return;
    }
  }
  const shouldPersist = level === "error" || level === "warn" || tag === "[DISPATCH]" || event.startsWith("dispatch_") || event.startsWith("rider_") || event.startsWith("offer:") || event === "http_request" && ((statusCode ?? 0) >= 400 || Boolean(route?.startsWith("/api/rider/")));
  if (!shouldPersist) {
    return;
  }
  const source = event === "http_request" ? "SERVER_HTTP" : event.includes("realtime") || event.startsWith("offer:") ? "REALTIME" : "SERVER_DISPATCH";
  const message = typeof fields.message === "string" && fields.message.trim() ? fields.message.trim() : event === "http_request" ? `${String(fields.method || "HTTP")} ${route || ""} -> ${statusCode ?? "?"}` : event;
  const p = recordDiagnosticEvents([
    {
      source,
      level,
      event,
      message,
      riderId: typeof fields.riderId === "string" ? fields.riderId : null,
      riderName: typeof fields.riderName === "string" ? fields.riderName : null,
      orderId: typeof fields.orderId === "string" ? fields.orderId : null,
      route,
      statusCode,
      details: fields
    }
  ]).then(() => void 0).catch(() => void 0);
  inFlightTelemetryWrites.add(p);
  p.finally(() => {
    inFlightTelemetryWrites.delete(p);
  });
}
async function listDiagnosticLogs(filters) {
  const db = getDb();
  const limit = Math.min(250, Math.max(10, filters?.limit ?? 120));
  const res = await db.query(
    `SELECT id, event_name, metadata_json, created_at
     FROM analytics_events
     WHERE event_name LIKE 'diag:%'
     ORDER BY created_at DESC
     LIMIT 350`
  );
  const searchLower = filters?.search?.trim().toLowerCase() || "";
  const sourceFilter = filters?.source?.trim().toUpperCase() || "";
  const levelFilter = filters?.level?.trim().toLowerCase() || "";
  const riderIdFilter = filters?.riderId?.trim() || "";
  const mapped = [];
  for (const row of res.rows) {
    const meta = parseJsonColumn(row.metadata_json, {});
    const source = typeof meta.source === "string" ? meta.source : row.event_name === "diag:mobile" ? "MOBILE_APP" : row.event_name === "diag:http" ? "SERVER_HTTP" : row.event_name === "diag:realtime" ? "REALTIME" : "SERVER_DISPATCH";
    const level = meta.level === "error" || meta.level === "warn" ? meta.level : "info";
    const event = typeof meta.event === "string" ? meta.event : row.event_name;
    const message = typeof meta.message === "string" ? meta.message : event;
    const riderId = typeof meta.riderId === "string" ? meta.riderId : null;
    const riderName = typeof meta.riderName === "string" ? meta.riderName : null;
    const orderId = typeof meta.orderId === "string" ? meta.orderId : null;
    const route = typeof meta.route === "string" ? meta.route : null;
    const statusCode = typeof meta.statusCode === "number" ? meta.statusCode : null;
    const details = meta.details && typeof meta.details === "object" ? meta.details : {};
    if (sourceFilter && sourceFilter !== "ALL" && source !== sourceFilter) continue;
    if (levelFilter && levelFilter !== "all" && level !== levelFilter) continue;
    if (riderIdFilter && riderId !== riderIdFilter) continue;
    if (searchLower) {
      const haystack = `${event} ${message} ${riderName ?? ""} ${route ?? ""} ${orderId ?? ""} ${JSON.stringify(details)}`.toLowerCase();
      if (!haystack.includes(searchLower)) continue;
    }
    mapped.push({
      id: String(row.id),
      source,
      level,
      event,
      message,
      riderId,
      riderName,
      orderId,
      route,
      statusCode,
      details,
      createdAt: String(row.created_at)
    });
    if (mapped.length >= limit) break;
  }
  return mapped;
}
async function clearDiagnosticLogs() {
  const res = await getDb().execute(`DELETE FROM analytics_events WHERE event_name LIKE 'diag:%'`);
  return res.rowCount;
}
async function inspectRiderDispatchFlow(riderId) {
  const db = getDb();
  const riderRow = await db.queryOne(
    `SELECT rp.id, rp.full_name, u.email, rp.verification_status, rp.availability_status,
            rp.operational_state, rp.location_permission_granted, rp.is_demo,
            rll.latitude AS loc_lat, rll.longitude AS loc_lng,
            rll.accuracy_meters AS loc_acc, rll.heading_degrees AS loc_heading,
            rll.speed_mps AS loc_speed, rll.recorded_at AS loc_recorded_at,
            rll.received_at AS loc_received_at, rll.active_delivery_id AS loc_delivery_id
     FROM rider_profiles rp
     JOIN users u ON u.id = rp.user_id
     LEFT JOIN rider_latest_location rll ON rll.rider_id = rp.id
     WHERE rp.id = $1
     LIMIT 1`,
    [riderId]
  );
  if (!riderRow) {
    throw new NotFoundError("Rider profile not found.");
  }
  const [fleetEligibility, pendingOffers, activeDelivery, realtimeDiagnostics, waitingRes] = await Promise.all([
    evaluateFleetDispatchEligibility(),
    listRiderPendingOffers(riderId),
    getRiderActiveDelivery(riderId),
    getRealtimeServerDiagnosticsWithRls(db),
    db.queryOne(
      `SELECT COUNT(*)::int AS c
       FROM dispatch_cycles dc
       JOIN orders o ON o.id = dc.order_id
       WHERE dc.status = 'ESCALATED_TO_OPS'
         AND o.fulfilment_method = 'DELIVERY'
         AND o.payment_status = 'PAID'
         AND o.status IN ('READY', 'READY_FOR_DISPATCH')
         AND o.is_demo = $1
         ${isDemoDataEnabled() ? "" : "AND o.is_demo = FALSE"}`,
      [toBool(riderRow.is_demo)]
    )
  ]);
  const eligibility = fleetEligibility.eligibilityByRiderId.get(riderId) ?? null;
  const nowMs = Date.now();
  const hasLoc = riderRow.loc_lat !== null && riderRow.loc_lng !== null && Boolean(riderRow.loc_received_at);
  const gpsFreshnessSeconds = hasLoc ? Math.max(0, Math.round((nowMs - Date.parse(String(riderRow.loc_received_at))) / 1e3)) : null;
  const isStale = hasLoc ? nowMs - Date.parse(String(riderRow.loc_received_at)) > RIDER_LOCATION_STALE_THRESHOLD_MS : true;
  const latestLocation = hasLoc ? {
    riderId,
    latitude: toNum(riderRow.loc_lat),
    longitude: toNum(riderRow.loc_lng),
    accuracyMeters: toNum(riderRow.loc_acc, 15),
    headingDegrees: riderRow.loc_heading !== null ? toNum(riderRow.loc_heading) : null,
    speedMps: riderRow.loc_speed !== null ? toNum(riderRow.loc_speed) : null,
    recordedAt: String(riderRow.loc_recorded_at),
    receivedAt: String(riderRow.loc_received_at),
    activeDeliveryId: riderRow.loc_delivery_id ? String(riderRow.loc_delivery_id) : null,
    isStale
  } : null;
  const waitingEscalatedOrdersCount = Number(waitingRes?.c ?? 0);
  const flowSteps = [
    {
      key: "rider_account",
      label: "1. Rider Account Approved",
      status: riderRow.verification_status === "APPROVED" ? "PASS" : "FAIL",
      detail: riderRow.verification_status === "APPROVED" ? "Verification status is APPROVED." : `Blocked: verificationStatus is ${riderRow.verification_status}.`
    },
    {
      key: "availability",
      label: "2. Shift Availability Online",
      status: riderRow.availability_status === "ONLINE" || riderRow.availability_status === "ON_DELIVERY" ? "PASS" : "FAIL",
      detail: riderRow.availability_status === "ONLINE" ? "Rider is ONLINE and ready for offers." : riderRow.availability_status === "ON_DELIVERY" ? "Rider is currently ON_DELIVERY (excluded from new offers)." : "Rider is OFFLINE."
    },
    {
      key: "location_permission",
      label: "3. Background GPS Permission",
      status: toBool(riderRow.location_permission_granted) ? "PASS" : "FAIL",
      detail: toBool(riderRow.location_permission_granted) ? "Location permissions recorded as granted." : "Blocked: locationPermissionGranted is false."
    },
    {
      key: "gps_freshness",
      label: "4. Live GPS Freshness (< 5m) & Accuracy (<= 150m)",
      status: !latestLocation ? "FAIL" : isStale || latestLocation.accuracyMeters > 150 ? "FAIL" : "PASS",
      detail: !latestLocation ? "Blocked: No GPS ping stored in rider_latest_location yet." : isStale ? `Blocked: Last GPS ping was ${Math.floor((gpsFreshnessSeconds ?? 0) / 60)}m ago (>5m threshold).` : latestLocation.accuracyMeters > 150 ? `Blocked: GPS accuracy \xB1${Math.round(latestLocation.accuracyMeters)}m exceeds 150m limit.` : `Fresh GPS (${gpsFreshnessSeconds}s ago, \xB1${Math.round(latestLocation.accuracyMeters)}m) at ${latestLocation.latitude.toFixed(4)}, ${latestLocation.longitude.toFixed(4)}.`
    },
    {
      key: "dispatch_eligibility",
      label: "5. Dispatch Engine Eligibility Check",
      status: eligibility?.eligible ? "PASS" : "FAIL",
      detail: eligibility?.eligible ? eligibility.testingModeApplied ? "Eligible (Out-of-Town Testing Mode active)." : "Eligible inside active dispatch corridor." : `Excluded: ${eligibility?.primaryReason || "Not eligible for dispatch."}`
    },
    {
      key: "offers_and_orders",
      label: "6. Pending Offers Served by /api/rider/me & /jobs",
      status: pendingOffers.length > 0 || activeDelivery ? "PASS" : waitingEscalatedOrdersCount > 0 ? "WARN" : "PASS",
      detail: pendingOffers.length > 0 ? `${pendingOffers.length} pending offer(s) ready for rider (${pendingOffers.map((o) => o.orderNumber).join(", ")}).` : activeDelivery ? `Active delivery in progress: ${activeDelivery.orderNumber}.` : waitingEscalatedOrdersCount > 0 ? `${waitingEscalatedOrdersCount} escalated order(s) waiting \u2014 rider was excluded on earlier waves; refreshing GPS or triggering wave will assign if eligible.` : "No pending offers or waiting escalated orders right now."
    },
    {
      key: "realtime_transport",
      label: "7. Push & Polling Delivery Channel",
      status: !realtimeDiagnostics.supabaseClientTokenConfigured || !realtimeDiagnostics.supabaseBroadcastConfigured ? "WARN" : realtimeDiagnostics.rlsStatus === "POLICY_MISSING" || realtimeDiagnostics.rlsStatus === "RLS_DISABLED" ? "FAIL" : "PASS",
      detail: !realtimeDiagnostics.supabaseClientTokenConfigured || !realtimeDiagnostics.supabaseBroadcastConfigured ? `Polling Mode (6s) active because ${Array.from(
        /* @__PURE__ */ new Set([
          ...realtimeDiagnostics.missingClientTokenVars,
          ...realtimeDiagnostics.missingBroadcastVars
        ])
      ).join(", ")} not set.` : realtimeDiagnostics.rlsStatus === "POLICY_MISSING" ? "Blocked: Supabase realtime.messages has RLS enabled with no authenticated SELECT policy (nitosi_rider_private_realtime_read missing) \u2014 rider phx_join fails Unauthorized. Apply SQL remediation in Supabase SQL Editor; 6s HTTP polling active meanwhile." : realtimeDiagnostics.rlsStatus === "RLS_DISABLED" ? "Blocked: realtime.messages RLS is disabled \u2014 enable RLS and apply nitosi_rider_private_realtime_read policy in Supabase SQL Editor." : "Supabase Realtime push active (+ 15s polling backup)."
    }
  ];
  return {
    inspectedAt: (/* @__PURE__ */ new Date()).toISOString(),
    riderId,
    riderName: riderRow.full_name,
    email: riderRow.email,
    verificationStatus: riderRow.verification_status,
    availabilityStatus: riderRow.availability_status,
    operationalState: riderRow.operational_state,
    locationPermissionGranted: toBool(riderRow.location_permission_granted),
    gpsFreshnessSeconds,
    latestLocation,
    dispatchEligibility: eligibility,
    pendingOffersCount: pendingOffers.length,
    pendingOffers,
    activeDelivery,
    waitingEscalatedOrdersCount,
    realtimeDiagnostics,
    flowSteps
  };
}
registerDiagnosticLogSink(enqueueDiagnosticLogFromLogger);

// src/server/routes/adminRoutes.ts
var adminRouter = Router7();
adminRouter.use(requireRole("ADMIN"));
adminRouter.get(
  "/overview",
  asyncHandler(async (_req, res) => {
    res.json(await getAdminDashboardOverview());
  })
);
adminRouter.get(
  "/dispatch/overview",
  asyncHandler(async (_req, res) => {
    if (isServerlessRuntime()) {
      await runPendingBackgroundJobsThrottled(4e3);
    }
    res.json(await getAdminDispatchOverview());
  })
);
adminRouter.get(
  "/dispatch/logs",
  asyncHandler(async (req, res) => {
    const logs = await listDiagnosticLogs({
      source: typeof req.query.source === "string" ? req.query.source : void 0,
      level: typeof req.query.level === "string" ? req.query.level : void 0,
      riderId: typeof req.query.riderId === "string" ? req.query.riderId : void 0,
      search: typeof req.query.search === "string" ? req.query.search : void 0,
      limit: typeof req.query.limit === "string" ? Number(req.query.limit) : void 0
    });
    res.json({ logs });
  })
);
adminRouter.delete(
  "/dispatch/logs",
  asyncHandler(async (_req, res) => {
    const deletedCount = await clearDiagnosticLogs();
    res.json({ deletedCount });
  })
);
adminRouter.get(
  "/dispatch/riders/:riderId/inspect",
  asyncHandler(async (req, res) => {
    if (isServerlessRuntime()) {
      await runPendingBackgroundJobsThrottled(4e3);
    }
    const snapshot = await inspectRiderDispatchFlow(String(req.params.riderId));
    res.json(snapshot);
  })
);
adminRouter.get(
  "/riders/:id/documents/:docId",
  asyncHandler(async (req, res) => {
    const file = await getAuthorizedRiderDocumentBlob(req.authUser, String(req.params.docId));
    res.setHeader("Content-Type", file.mimeType);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", `inline; filename="${file.filename.replace(/"/g, "")}"`);
    res.send(file.buffer);
  })
);
adminRouter.post(
  "/riders/:id/review",
  asyncHandler(async (req, res) => {
    const input = adminReviewRiderSchema.parse(req.body);
    const rider = await reviewRiderVerification(
      req.authUser,
      String(req.params.id),
      input.decision,
      input.reason,
      req.requestId
    );
    res.json({ rider });
  })
);
adminRouter.post(
  "/dispatch/orders/:orderId/trigger",
  asyncHandler(async (req, res) => {
    const result = await dispatchOrderWaveDetailed(String(req.params.orderId), {
      dispatchSource: "RECOVERY_RETRY",
      dispatchedByAdminId: req.authUser.id
    });
    res.json(result);
  })
);
adminRouter.post(
  "/dispatch/orders/:orderId/dispatch-rider",
  asyncHandler(async (req, res) => {
    const input = z5.object({
      riderId: z5.string().trim().min(1),
      replacePendingOffers: z5.boolean().optional(),
      allowDeclineOverride: z5.boolean().optional(),
      expirySeconds: z5.number().int().min(30).max(300).optional()
    }).parse(req.body ?? {});
    const result = await manualDispatchOrderToRider({
      orderId: String(req.params.orderId),
      riderId: input.riderId,
      adminActor: req.authUser,
      replacePendingOffers: input.replacePendingOffers,
      allowDeclineOverride: input.allowDeclineOverride,
      expirySeconds: input.expirySeconds
    });
    res.status(201).json(result);
  })
);
adminRouter.post(
  "/dispatch/orders/simulate",
  asyncHandler(async (req, res) => {
    if (!isDemoDataEnabled()) {
      throw new ForbiddenError("Simulated dispatch orders are disabled while ENABLE_DEMO_DATA=false.");
    }
    const input = z5.object({
      category: z5.enum(["RESTAURANT", "PHARMACY"]).default("RESTAURANT"),
      deliveryArea: z5.string().trim().min(2).max(60).default("Ring Road / Lameco"),
      targetPool: z5.enum(["DEMO", "LIVE"]).default("DEMO")
    }).parse(req.body ?? {});
    const result = await simulateReadyOrderDispatch(input);
    res.status(201).json(result);
  })
);
adminRouter.post(
  "/emergencies/simulate-sos",
  asyncHandler(async (req, res) => {
    if (!isDemoDataEnabled()) {
      throw new ForbiddenError("Simulated SOS rescue drills are disabled while ENABLE_DEMO_DATA=false.");
    }
    const input = z5.object({
      incidentType: z5.enum(["ACCIDENT", "VEHICLE_BREAKDOWN", "MEDICAL"]).default("VEHICLE_BREAKDOWN")
    }).parse(req.body ?? {});
    const result = await triggerEmergencyRescueDrill(input.incidentType);
    res.status(201).json(result);
  })
);
adminRouter.post(
  "/emergencies/:id/acknowledge",
  asyncHandler(async (req, res) => {
    const incident = await acknowledgeEmergencyIncident(req.authUser, String(req.params.id), req.requestId);
    res.json({ incident });
  })
);
adminRouter.post(
  "/emergencies/:id/resolve",
  asyncHandler(async (req, res) => {
    const { resolutionNote } = z5.object({ resolutionNote: z5.string().trim().min(3).max(400) }).parse(req.body);
    const incident = await resolveEmergencyIncident(
      req.authUser,
      String(req.params.id),
      resolutionNote,
      req.requestId
    );
    res.json({ incident });
  })
);
adminRouter.post(
  "/pharmacy-products/:id/classify",
  asyncHandler(async (req, res) => {
    const input = adminClassifyProductSchema.parse(req.body);
    await classifyPharmacyProduct(
      req.authUser,
      String(req.params.id),
      {
        regulatoryClassification: input.regulatoryClassification,
        listingStatus: input.listingStatus,
        reason: input.reason
      },
      req.requestId
    );
    res.json({ ok: true });
  })
);
adminRouter.post(
  "/businesses/:id/verify",
  asyncHandler(async (req, res) => {
    const input = adminVerifyBusinessSchema.parse(req.body);
    await verifyOrSuspendBusiness(
      req.authUser,
      String(req.params.id),
      {
        verificationStatus: input.verificationStatus,
        hoursVerified: input.hoursVerified,
        reviewNote: input.reviewNote
      },
      req.requestId
    );
    res.json({ ok: true });
  })
);
adminRouter.post(
  "/users/:id/suspend",
  asyncHandler(async (req, res) => {
    const { suspended } = z5.object({ suspended: z5.boolean() }).parse(req.body);
    await toggleUserSuspension(req.authUser, String(req.params.id), suspended, req.requestId);
    res.json({ ok: true });
  })
);
adminRouter.post(
  "/tickets/:id/resolve",
  asyncHandler(async (req, res) => {
    const input = z5.object({
      status: z5.enum(["IN_PROGRESS", "RESOLVED"]),
      resolutionNote: z5.string().trim().min(3).max(400)
    }).parse(req.body);
    await resolveSupportTicket(req.authUser, String(req.params.id), input.status, input.resolutionNote, req.requestId);
    res.json({ ok: true });
  })
);
adminRouter.post(
  "/orders/:id/refund",
  asyncHandler(async (req, res) => {
    const { reason } = z5.object({ reason: z5.string().trim().min(4).max(240) }).parse(req.body);
    const result = await refundOrderPayment(req.authUser, String(req.params.id), reason, req.requestId);
    res.json(result);
  })
);
adminRouter.patch(
  "/config/:key",
  asyncHandler(async (req, res) => {
    const { value } = z5.object({ value: z5.string().trim().min(1).max(120) }).parse(req.body);
    await updateSystemConfiguration(req.authUser, String(req.params.key), value, req.requestId);
    res.json({ ok: true });
  })
);
adminRouter.post(
  "/jobs/run-expiry",
  asyncHandler(async (_req, res) => {
    const result = await runPendingBackgroundJobs();
    res.json(result);
  })
);
adminRouter.get(
  "/payments/inconsistent",
  asyncHandler(async (_req, res) => {
    const report = await findInconsistentPaymentRecords();
    res.json(report);
  })
);
adminRouter.post(
  "/payments/reconcile",
  asyncHandler(async (req, res) => {
    const body = z5.object({ limit: z5.number().int().min(1).max(100).optional() }).optional().parse(req.body);
    const summary = await reconcilePendingPayments(req.authUser, {
      limit: body?.limit,
      requestId: req.requestId
    });
    res.json(summary);
  })
);
adminRouter.get(
  "/payments/gateway-diagnostics",
  asyncHandler(async (req, res) => {
    const probe = req.query.probe === "true";
    const diagnostics = await getGatewayDiagnostics({ probe });
    res.json(diagnostics);
  })
);

// src/server/routes/seoRoutes.ts
init_env();
init_errorHandler();
init_searchService();
import { Router as Router8 } from "express";
var seoRouter = Router8();
seoRouter.get("/robots.txt", (req, res) => {
  const baseUrl = getAppBaseUrl() || `${req.protocol}://${req.get("host")}`;
  res.type("text/plain").send(
    `User-agent: *
Allow: /
Disallow: /api/
Disallow: /merchant
Disallow: /admin
Sitemap: ${baseUrl}/sitemap.xml
`
  );
});
seoRouter.get(
  "/sitemap.xml",
  asyncHandler(async (req, res) => {
    const baseUrl = getAppBaseUrl() || `${req.protocol}://${req.get("host")}`;
    const businesses = await listBusinesses({ verifiedOnly: true });
    const urls = [
      `${baseUrl}/`,
      `${baseUrl}/?view=pharmacies`,
      `${baseUrl}/?view=restaurants`,
      ...businesses.map((b) => `${baseUrl}/?business=${encodeURIComponent(b.slug)}`)
    ];
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map(
      (u) => `  <url>
    <loc>${u}</loc>
    <changefreq>daily</changefreq>
  </url>`
    ).join("\n")}
</urlset>`;
    res.type("application/xml").send(xml);
  })
);

// src/server/routes/purchaseIntentRoutes.ts
init_errorHandler();
import { Router as Router9 } from "express";

// src/server/services/purchaseIntentService.ts
init_client();
init_stateMachines();
init_errorHandler();
init_searchService();
init_orderService();
import crypto26 from "node:crypto";
var INTENT_TTL_MS = 30 * 60 * 1e3;
async function createPurchaseIntent(input, authUser) {
  const db = getDb();
  const biz = await db.queryOne("SELECT id, name, slug, type, verification_status FROM businesses WHERE id = $1 LIMIT 1", [input.businessId]);
  if (!biz) {
    throw new NotFoundError("Referenced business not found.");
  }
  if (biz.verification_status === "SUSPENDED") {
    throw new ConflictError("This business is currently suspended.");
  }
  const safeRoute = normalizeSafeReturnRoute(input.returnRoute);
  const payload = {
    businessId: biz.id,
    businessName: biz.name,
    businessSlug: biz.slug,
    businessType: biz.type,
    fulfilmentMethod: input.fulfilmentMethod,
    deliveryArea: input.deliveryArea,
    deliveryAddress: input.deliveryAddress,
    deliveryInstructions: input.deliveryInstructions,
    prescriptionReference: input.prescriptionReference,
    paymentProvider: input.paymentProvider,
    items: input.items,
    enquiry: input.enquiry
  };
  const id = crypto26.randomUUID();
  const now = /* @__PURE__ */ new Date();
  const nowIso = now.toISOString();
  const expiresAtIso = new Date(now.getTime() + INTENT_TTL_MS).toISOString();
  await db.execute(
    `INSERT INTO purchase_intents (
      id, intent_type, user_id, business_id, business_slug, return_route,
      payload_json, expires_at, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)`,
    [
      id,
      input.intentType,
      authUser?.id ?? null,
      biz.id,
      biz.slug,
      safeRoute,
      JSON.stringify(payload),
      expiresAtIso,
      nowIso,
      nowIso
    ]
  );
  return {
    id,
    intentType: input.intentType,
    businessId: biz.id,
    businessSlug: biz.slug,
    returnRoute: safeRoute,
    payload,
    expiresAt: expiresAtIso,
    consumedOrderId: null,
    createdAt: nowIso
  };
}
async function revalidatePurchaseIntent(intentId, authUser) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const pharmacyCheckoutOn = await isPharmacyCheckoutEnabled();
  return withTransaction(async (tx) => {
    const row = await tx.queryOne("SELECT * FROM purchase_intents WHERE id = $1 LIMIT 1", [intentId]);
    if (!row) {
      throw new NotFoundError("Saved purchase selection not found.");
    }
    if (row.user_id && authUser && row.user_id !== authUser.id) {
      throw new ForbiddenError("This saved selection belongs to another account.");
    }
    if (!row.user_id && authUser) {
      await tx.execute("UPDATE purchase_intents SET user_id = $1, updated_at = $2 WHERE id = $3", [
        authUser.id,
        nowIso,
        row.id
      ]);
    }
    const payload = parseJsonColumn(row.payload_json, {});
    const expiresAtIso = toIso(row.expires_at);
    const intent = {
      id: row.id,
      intentType: row.intent_type,
      businessId: row.business_id,
      businessSlug: row.business_slug,
      returnRoute: normalizeSafeReturnRoute(row.return_route),
      payload,
      expiresAt: expiresAtIso,
      consumedOrderId: row.consumed_order_id,
      createdAt: toIso(row.created_at)
    };
    if (row.consumed_order_id) {
      const ordRow = await tx.queryOne(
        `SELECT o.*, u.full_name AS customer_name, u.phone AS customer_phone,
                b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
         FROM orders o
         JOIN users u ON u.id = o.customer_id
         JOIN businesses b ON b.id = o.business_id
         WHERE o.id = $1 LIMIT 1`,
        [row.consumed_order_id]
      );
      const completed = ordRow ? (await hydrateOrders([ordRow]))[0] : null;
      return {
        intent,
        validForCheckout: false,
        expired: false,
        alreadyCompletedOrder: completed,
        warnings: ["This saved order has already been submitted."],
        revalidatedItems: [],
        totals: null
      };
    }
    const expired = new Date(expiresAtIso).getTime() <= Date.now();
    const warnings = [];
    if (expired) {
      warnings.push("Your saved selection expired after 30 minutes. Please review live prices and availability below.");
    }
    const biz = await tx.queryOne("SELECT id, name, slug, type, area, verification_status FROM businesses WHERE id = $1 LIMIT 1", [
      row.business_id
    ]);
    if (!biz || biz.verification_status === "SUSPENDED") {
      warnings.push("This provider is no longer available for orders.");
      return {
        intent,
        validForCheckout: false,
        expired,
        alreadyCompletedOrder: null,
        warnings,
        revalidatedItems: [],
        totals: null
      };
    }
    if (row.intent_type === "PHARMACY_ENQUIRY") {
      if (payload.enquiry?.pharmacyProductId) {
        const prod = await tx.queryOne(
          "SELECT name, regulatory_classification FROM pharmacy_products WHERE id = $1 AND business_id = $2 LIMIT 1",
          [payload.enquiry.pharmacyProductId, biz.id]
        );
        if (prod && prod.regulatory_classification === "PROHIBITED_CONTROLLED") {
          warnings.push(`${prod.name} is restricted under Nigerian regulations and cannot be requested online.`);
          return {
            intent,
            validForCheckout: false,
            expired,
            alreadyCompletedOrder: null,
            warnings,
            revalidatedItems: [],
            totals: null
          };
        }
      }
      return {
        intent,
        validForCheckout: !expired,
        expired,
        alreadyCompletedOrder: null,
        warnings,
        revalidatedItems: [],
        totals: null
      };
    }
    const revalidatedItems = [];
    const inputItems = payload.items ?? [];
    for (const item of inputItems) {
      if (item.kind === "PHARMACY_PRODUCT") {
        const p = await tx.queryOne(
          `SELECT id, name, brand, strength_or_pack, image_url, indicative_price_kobo,
                  stock_quantity, availability_confidence, requires_pharmacist_review,
                  requires_prescription, regulatory_classification, listing_status
           FROM pharmacy_products
           WHERE id = $1 AND business_id = $2 LIMIT 1`,
          [item.id, biz.id]
        );
        if (!p) {
          warnings.push(`${item.name} is no longer listed at ${biz.name}.`);
          revalidatedItems.push({
            kind: "PHARMACY_PRODUCT",
            id: item.id,
            name: item.name,
            subtitle: item.subtitle || "",
            imageUrl: item.imageUrl ?? null,
            requestedQuantity: item.quantity,
            validatedQuantity: 0,
            previousUnitPriceKobo: item.unitPriceKobo,
            liveUnitPriceKobo: item.unitPriceKobo,
            available: false,
            maxStock: 0,
            requiresPharmacistReview: false,
            requiresPrescription: false,
            warning: "Item removed from catalogue"
          });
          continue;
        }
        const isControlled = p.regulatory_classification === "PROHIBITED_CONTROLLED";
        const isNotApproved = p.regulatory_classification === "NOT_APPROVED" || p.listing_status !== "ACTIVE";
        const isPharmacyAllowed = pharmacyCheckoutOn && biz.verification_status === "VERIFIED";
        let itemWarning = null;
        let available = true;
        let validatedQty = item.quantity;
        const livePrice = p.indicative_price_kobo !== null ? toInt(p.indicative_price_kobo) : 0;
        const stockQty = toInt(p.stock_quantity);
        if (isControlled) {
          available = false;
          validatedQty = 0;
          itemWarning = `${p.name} is a controlled substance and cannot be purchased online.`;
        } else if (!isPharmacyAllowed || isNotApproved || livePrice <= 0) {
          available = false;
          validatedQty = 0;
          itemWarning = `${p.name} is currently only eligible for a pharmacist availability enquiry.`;
        } else if (p.availability_confidence === "UNAVAILABLE" || stockQty <= 0) {
          available = false;
          validatedQty = 0;
          itemWarning = `${p.name} just went out of stock at ${biz.name}.`;
        } else if (stockQty < item.quantity) {
          validatedQty = stockQty;
          itemWarning = `Stock adjusted for ${p.name}: only ${stockQty} remaining on shelf.`;
        }
        if (available && livePrice !== item.unitPriceKobo) {
          const priceNote = `Price updated for ${p.name} from \u20A6${(item.unitPriceKobo / 100).toLocaleString()} to \u20A6${(livePrice / 100).toLocaleString()}.`;
          itemWarning = itemWarning ? `${itemWarning} ${priceNote}` : priceNote;
        }
        if (itemWarning) warnings.push(itemWarning);
        revalidatedItems.push({
          kind: "PHARMACY_PRODUCT",
          id: p.id,
          name: p.name,
          subtitle: `${p.strength_or_pack}${p.brand ? ` \xB7 ${p.brand}` : ""}`,
          imageUrl: p.image_url,
          requestedQuantity: item.quantity,
          validatedQuantity: validatedQty,
          previousUnitPriceKobo: item.unitPriceKobo,
          liveUnitPriceKobo: livePrice,
          available,
          maxStock: Math.max(0, stockQty),
          requiresPharmacistReview: toBool(p.requires_pharmacist_review) || p.regulatory_classification === "REQUIRES_PHARMACIST_REVIEW" || p.regulatory_classification === "REQUIRES_PRESCRIPTION",
          requiresPrescription: toBool(p.requires_prescription) || p.regulatory_classification === "REQUIRES_PRESCRIPTION",
          warning: itemWarning
        });
      } else {
        const m = await tx.queryOne(
          "SELECT id, name, menu_category, price_kobo, is_available, image_url FROM menu_items WHERE id = $1 AND business_id = $2 LIMIT 1",
          [item.id, biz.id]
        );
        if (!m) {
          warnings.push(`${item.name} is no longer on the menu at ${biz.name}.`);
          revalidatedItems.push({
            kind: "MENU_ITEM",
            id: item.id,
            name: item.name,
            subtitle: item.subtitle || "",
            imageUrl: item.imageUrl ?? null,
            requestedQuantity: item.quantity,
            validatedQuantity: 0,
            previousUnitPriceKobo: item.unitPriceKobo,
            liveUnitPriceKobo: item.unitPriceKobo,
            available: false,
            maxStock: 0,
            requiresPharmacistReview: false,
            requiresPrescription: false,
            warning: "Dish removed from menu"
          });
          continue;
        }
        let itemWarning = null;
        const available = toBool(m.is_available);
        const validatedQty = available ? item.quantity : 0;
        const livePrice = toInt(m.price_kobo);
        if (!available) {
          itemWarning = `${m.name} is currently sold out at ${biz.name}.`;
        } else if (livePrice !== item.unitPriceKobo) {
          itemWarning = `Price updated for ${m.name} from \u20A6${(item.unitPriceKobo / 100).toLocaleString()} to \u20A6${(livePrice / 100).toLocaleString()}.`;
        }
        if (itemWarning) warnings.push(itemWarning);
        revalidatedItems.push({
          kind: "MENU_ITEM",
          id: m.id,
          name: m.name,
          subtitle: m.menu_category,
          imageUrl: m.image_url,
          requestedQuantity: item.quantity,
          validatedQuantity: validatedQty,
          previousUnitPriceKobo: item.unitPriceKobo,
          liveUnitPriceKobo: livePrice,
          available,
          maxStock: available ? 25 : 0,
          requiresPharmacistReview: false,
          requiresPrescription: false,
          warning: itemWarning
        });
      }
    }
    const availableItems = revalidatedItems.filter((i) => i.available && i.validatedQuantity > 0);
    const deliveryArea = payload.deliveryArea || authUser?.defaultArea || biz.area || "Oke-Fia";
    const totals = availableItems.length > 0 ? calculateOrderTotalsKobo({
      lineItems: availableItems.map((i) => ({
        unitPriceKobo: i.liveUnitPriceKobo,
        quantity: i.validatedQuantity
      })),
      fulfilmentMethod: payload.fulfilmentMethod,
      deliveryArea
    }) : null;
    return {
      intent,
      validForCheckout: !expired && availableItems.length > 0,
      expired,
      alreadyCompletedOrder: null,
      warnings,
      revalidatedItems,
      totals
    };
  });
}
async function refreshExpiredPurchaseIntent(intentId, authUser) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const newExpires = new Date(Date.now() + INTENT_TTL_MS).toISOString();
  await withTransaction(async (tx) => {
    const row = await tx.queryOne(
      "SELECT id, user_id FROM purchase_intents WHERE id = $1 LIMIT 1",
      [intentId]
    );
    if (!row) throw new NotFoundError("Saved purchase selection not found.");
    if (row.user_id && authUser && row.user_id !== authUser.id) {
      throw new ForbiddenError("This saved selection belongs to another account.");
    }
    await tx.execute("UPDATE purchase_intents SET expires_at = $1, updated_at = $2 WHERE id = $3", [
      newExpires,
      nowIso,
      row.id
    ]);
  });
  return revalidatePurchaseIntent(intentId, authUser);
}

// src/server/routes/purchaseIntentRoutes.ts
var purchaseIntentRouter = Router9();
var intentLimiter = rateLimit({ keyPrefix: "intent", windowMs: 6e4, maxRequests: 60 });
purchaseIntentRouter.post(
  "/",
  intentLimiter,
  asyncHandler(async (req, res) => {
    const input = createPurchaseIntentSchema.parse(req.body);
    const intent = await createPurchaseIntent(
      {
        intentType: input.intentType,
        returnRoute: input.returnRoute,
        businessId: input.businessId,
        businessSlug: input.businessSlug,
        fulfilmentMethod: input.fulfilmentMethod,
        deliveryArea: input.deliveryArea,
        deliveryAddress: input.deliveryAddress,
        deliveryInstructions: input.deliveryInstructions,
        prescriptionReference: input.prescriptionReference,
        paymentProvider: input.paymentProvider,
        items: input.items?.map((i) => ({
          kind: i.kind,
          id: i.id,
          name: i.name,
          subtitle: i.subtitle,
          unitPriceKobo: i.unitPriceKobo,
          quantity: i.quantity,
          imageUrl: i.imageUrl
        })),
        enquiry: input.enquiry ? {
          pharmacyProductId: input.enquiry.pharmacyProductId,
          requestedQuery: input.enquiry.requestedQuery,
          quantityRequested: input.enquiry.quantityRequested,
          customerNote: input.enquiry.customerNote,
          fulfilmentPreference: input.enquiry.fulfilmentPreference
        } : void 0
      },
      req.authUser
    );
    res.status(201).json({ intent });
  })
);
purchaseIntentRouter.get(
  "/:id/revalidate",
  intentLimiter,
  asyncHandler(async (req, res) => {
    const result = await revalidatePurchaseIntent(String(req.params.id), req.authUser);
    res.json(result);
  })
);
purchaseIntentRouter.post(
  "/:id/refresh",
  intentLimiter,
  asyncHandler(async (req, res) => {
    const result = await refreshExpiredPurchaseIntent(String(req.params.id), req.authUser);
    res.json(result);
  })
);

// src/server/routes/ussdRoutes.ts
init_demoConfig();
init_env();
import express2, { Router as Router10 } from "express";

// src/server/services/ussd/africasTalkingAdapter.ts
init_errorHandler();
import crypto27 from "node:crypto";
function normalizeNigerianPhone(raw) {
  const digits = raw.replace(/[^\d]/g, "");
  if (!digits || digits.length < 10 || digits.length > 15) {
    throw new AppError(400, "VALIDATION_ERROR", "Invalid Nigerian phone number format.");
  }
  if (digits.startsWith("234") && digits.length === 13) {
    return `+${digits}`;
  }
  if (digits.startsWith("0") && digits.length === 11) {
    return `+234${digits.slice(1)}`;
  }
  if (digits.length === 10 && /^[789]/.test(digits)) {
    return `+234${digits}`;
  }
  return `+${digits}`;
}
function maskPhoneForLog(normalizedPhone) {
  if (normalizedPhone.length <= 6) return "***";
  return `${normalizedPhone.slice(0, 5)}***${normalizedPhone.slice(-4)}`;
}
function timingSafeMatch(expected, actual) {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return crypto27.timingSafeEqual(a, b);
}
function verifyAfricasTalkingRequest(req, serviceCode) {
  const allowedServiceCode = process.env.USSD_SERVICE_CODE?.trim();
  if (allowedServiceCode && serviceCode.trim() !== allowedServiceCode) {
    throw new ForbiddenError("Unrecognized USSD service code.");
  }
  const configuredSecret = process.env.USSD_CALLBACK_SECRET?.trim();
  const configuredAtApiKey = process.env.AT_API_KEY?.trim();
  const headerSecret = req.headers["x-ussd-callback-secret"]?.trim() || req.headers["x-callback-secret"]?.trim() || (req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7).trim() : "");
  const atApiKeyHeader = req.headers["apikey"]?.trim() || req.headers["x-at-apikey"]?.trim() || "";
  if (configuredSecret) {
    if (!headerSecret || !timingSafeMatch(configuredSecret, headerSecret)) {
      throw new UnauthorizedError("Invalid or missing USSD callback secret.");
    }
    return;
  }
  if (process.env.NODE_ENV === "production") {
    if (!configuredAtApiKey || !atApiKeyHeader || !timingSafeMatch(configuredAtApiKey, atApiKeyHeader)) {
      throw new UnauthorizedError("Production USSD callbacks require configured callback authentication.");
    }
  }
}
function parseAfricasTalkingCallback(body) {
  const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
  const serviceCode = typeof body.serviceCode === "string" ? body.serviceCode.trim() : "";
  const phoneNumberRaw = typeof body.phoneNumber === "string" ? body.phoneNumber.trim() : "";
  const networkCode = typeof body.networkCode === "string" ? body.networkCode.trim() : "";
  const rawText = typeof body.text === "string" ? body.text : "";
  if (!sessionId || sessionId.length < 2 || sessionId.length > 128) {
    throw new AppError(400, "VALIDATION_ERROR", "Missing or invalid USSD sessionId.");
  }
  if (!serviceCode || !serviceCode.startsWith("*") || !serviceCode.endsWith("#")) {
    throw new AppError(400, "VALIDATION_ERROR", "Missing or invalid USSD serviceCode.");
  }
  if (!phoneNumberRaw) {
    throw new AppError(400, "VALIDATION_ERROR", "Missing USSD phoneNumber.");
  }
  const phoneNumberNormalized = normalizeNigerianPhone(phoneNumberRaw);
  const tokens = rawText === "" ? [] : rawText.split("*").map((t) => t.trim());
  const inputSeq = tokens.length;
  const latestInput = tokens.length > 0 ? tokens[tokens.length - 1] : "";
  return {
    provider: "AFRICAS_TALKING",
    sessionId,
    serviceCode,
    phoneNumberRaw,
    phoneNumberNormalized,
    networkCode,
    rawText,
    tokens,
    inputSeq,
    latestInput
  };
}
function formatAfricasTalkingResponse(action, message) {
  const cleaned = message.trim().slice(0, 480);
  return `${action} ${cleaned}`;
}

// src/server/services/ussd/ussdCommerceService.ts
init_client();
init_stateMachines();
init_orderService();
init_paymentService();
init_searchService();
init_env();

// src/server/services/ussd/ussdSessionManager.ts
init_client();
import crypto28 from "node:crypto";
var USSD_SESSION_TTL_MS = 5 * 60 * 1e3;
function parseSessionContext(rawJson) {
  const parsed = parseJsonColumn(rawJson, {});
  return parsed && typeof parsed === "object" ? parsed : {};
}
async function getCachedUssdCallbackResponse(db, provider, providerSessionId, inputSeq, rawText) {
  const row = await db.queryOne(
    `SELECT response_text FROM ussd_callback_events
     WHERE provider = $1 AND provider_session_id = $2 AND input_seq = $3 AND raw_text = $4
     LIMIT 1`,
    [provider, providerSessionId, inputSeq, rawText]
  );
  return row ? row.response_text : null;
}
async function recordUssdCallbackResponse(db, provider, providerSessionId, inputSeq, rawText, responseText) {
  await db.execute(
    `INSERT INTO ussd_callback_events (
      id, provider, provider_session_id, input_seq, raw_text, response_text, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (provider, provider_session_id, input_seq, raw_text) DO NOTHING`,
    [
      crypto28.randomUUID(),
      provider,
      providerSessionId,
      inputSeq,
      rawText,
      responseText,
      (/* @__PURE__ */ new Date()).toISOString()
    ]
  );
}
async function getUssdSession(db, provider, providerSessionId) {
  return db.queryOne(
    "SELECT * FROM ussd_sessions WHERE provider = $1 AND provider_session_id = $2 LIMIT 1",
    [provider, providerSessionId]
  );
}
async function createUssdSession(db, params) {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const expiresAtIso = new Date(now + USSD_SESSION_TTL_MS).toISOString();
  const id = crypto28.randomUUID();
  await db.execute(
    `INSERT INTO ussd_sessions (
      id, provider, provider_session_id, phone_number, service_code,
      menu_state, context_json, last_input_seq, order_id, created_at, updated_at, expires_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, NULL, $9, $10, $11)`,
    [
      id,
      params.provider,
      params.providerSessionId,
      params.phoneNumber,
      params.serviceCode,
      params.menuState,
      JSON.stringify(params.context),
      params.lastInputSeq,
      nowIso,
      nowIso,
      expiresAtIso
    ]
  );
  return await getUssdSession(db, params.provider, params.providerSessionId);
}
async function updateUssdSession(db, sessionId, params) {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const expiresAtIso = new Date(now + USSD_SESSION_TTL_MS).toISOString();
  if (params.orderId !== void 0) {
    await db.execute(
      `UPDATE ussd_sessions
       SET menu_state = $1, context_json = $2::jsonb, last_input_seq = $3, order_id = $4, updated_at = $5, expires_at = $6
       WHERE id = $7`,
      [
        params.menuState,
        JSON.stringify(params.context),
        params.lastInputSeq,
        params.orderId,
        nowIso,
        expiresAtIso,
        sessionId
      ]
    );
  } else {
    await db.execute(
      `UPDATE ussd_sessions
       SET menu_state = $1, context_json = $2::jsonb, last_input_seq = $3, updated_at = $4, expires_at = $5
       WHERE id = $6`,
      [
        params.menuState,
        JSON.stringify(params.context),
        params.lastInputSeq,
        nowIso,
        expiresAtIso,
        sessionId
      ]
    );
  }
}
async function findCustomerIdsByNormalizedPhone(db, normalizedPhone) {
  const res = await db.query(
    "SELECT id, phone, phone_normalized FROM users WHERE role = 'CUSTOMER'"
  );
  const matchedIds = [];
  for (const row of res.rows) {
    const candidate = row.phone_normalized || row.phone;
    if (!candidate) continue;
    try {
      if (normalizeNigerianPhone(candidate) === normalizedPhone) {
        matchedIds.push(row.id);
      }
    } catch {
    }
  }
  return matchedIds;
}
async function findOrCreateUssdCustomer(db, normalizedPhone, preferredArea = "Oke-Fia") {
  const existingCustomerIds = await findCustomerIdsByNormalizedPhone(db, normalizedPhone);
  if (existingCustomerIds.length > 0) {
    const existing = await db.queryOne(
      "SELECT * FROM users WHERE id = $1 LIMIT 1",
      [existingCustomerIds[0]]
    );
    if (existing) {
      if (!existing.phone_normalized) {
        await db.execute("UPDATE users SET phone_normalized = $1, updated_at = $2 WHERE id = $3", [
          normalizedPhone,
          (/* @__PURE__ */ new Date()).toISOString(),
          String(existing.id)
        ]);
      }
      return {
        id: String(existing.id),
        email: existing.email ? String(existing.email) : "",
        fullName: String(existing.full_name),
        phone: String(existing.phone || normalizedPhone),
        role: "CUSTOMER",
        organisationId: null,
        organisationName: null,
        defaultArea: String(existing.default_area || preferredArea),
        savedAddress: String(existing.saved_address || ""),
        notifySms: toBool(existing.notify_sms ?? true),
        notifyEmail: toBool(existing.notify_email ?? false)
      };
    }
  }
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const userId = crypto28.randomUUID();
  const displayName = `USSD Customer ${normalizedPhone.slice(-4)}`;
  await db.execute(
    `INSERT INTO users (
      id, email, password_hash, full_name, phone, phone_normalized, is_ussd_guest,
      role, default_area, saved_address, notify_sms, notify_email, is_suspended,
      created_at, updated_at
    ) VALUES ($1, NULL, NULL, $2, $3, $4, TRUE, 'CUSTOMER', $5, '', TRUE, FALSE, FALSE, $6, $7)`,
    [userId, displayName, normalizedPhone, normalizedPhone, preferredArea, nowIso, nowIso]
  );
  return {
    id: userId,
    email: "",
    fullName: displayName,
    phone: normalizedPhone,
    role: "CUSTOMER",
    organisationId: null,
    organisationName: null,
    defaultArea: preferredArea,
    savedAddress: "",
    notifySms: true,
    notifyEmail: false
  };
}

// src/server/services/ussd/ussdCommerceService.ts
var USSD_DELIVERY_AREAS = OSOGBO_AREAS.filter((a) => a !== "All Osogbo");
function formatNairaShort(kobo) {
  if (kobo === null || kobo === void 0) return "Quote";
  return `N${Math.round(kobo / 100).toLocaleString("en-NG")}`;
}
function mainMenuPrompt() {
  return {
    action: "CON",
    menuState: "MAIN_MENU",
    message: "Welcome to Nitosi Osogbo\n1. Order Food\n2. Pharmacy & Medicines\n3. Check an order"
  };
}
function bankSelectionPrompt(orderNumber, totalKobo) {
  const bankLines = NIGERIAN_USSD_BANKS.map((b, i) => `${i + 1}. ${b.label} (${b.dialHint})`).join("\n");
  return `Order ${orderNumber} saved (Total ${formatNairaShort(totalKobo)}).
Choose bank for USSD payment:
${bankLines}
0. Pay later (Main menu)`;
}
function areaSelectionPrompt() {
  const lines = USSD_DELIVERY_AREAS.map((area, idx) => `${idx + 1}. ${area}`).join("\n");
  return `Select Osogbo delivery area:
${lines}`;
}
async function listCallerOrders(normalizedPhone) {
  const db = getDb();
  const customerIds = await findCustomerIdsByNormalizedPhone(db, normalizedPhone);
  if (customerIds.length === 0) return [];
  const res = await db.query(
    `SELECT o.id, o.order_number, o.status, o.payment_status, o.total_kobo,
            o.fulfilment_method, o.delivery_area, o.delivery_address,
            b.name AS business_name
     FROM orders o
     JOIN businesses b ON b.id = o.business_id
     WHERE o.customer_id = ANY($1::text[])
     ORDER BY o.created_at DESC
     LIMIT 5`,
    [customerIds]
  );
  return res.rows.map((r) => ({
    id: String(r.id),
    orderNumber: String(r.order_number),
    businessName: String(r.business_name),
    status: String(r.status),
    paymentStatus: String(r.payment_status),
    totalKobo: toInt(r.total_kobo),
    fulfilmentMethod: String(r.fulfilment_method),
    deliveryArea: String(r.delivery_area),
    deliveryAddress: String(r.delivery_address)
  }));
}
function buildFoodConfirmationMessage(ctx) {
  const item = ctx.selectedFood;
  const qty = ctx.quantity || 1;
  const fulfilment = ctx.fulfilmentMethod || "COLLECTION";
  const area = ctx.deliveryArea || "Oke-Fia";
  const totals = calculateOrderTotalsKobo({
    lineItems: [{ unitPriceKobo: item.priceKobo, quantity: qty }],
    fulfilmentMethod: fulfilment,
    deliveryArea: area
  });
  const placeLine = fulfilment === "COLLECTION" ? `Pickup at ${item.businessName}` : `Deliver to ${ctx.deliveryAddress}, ${area}`;
  return `${qty}x ${item.itemName}
${placeLine}
Subtotal: ${formatNairaShort(totals.subtotalKobo)}
Delivery: ${formatNairaShort(totals.deliveryFeeKobo)} | Fee: ${formatNairaShort(totals.serviceFeeKobo)}
Total: ${formatNairaShort(totals.totalKobo)}
1. Confirm order
2. Cancel`;
}
function buildPharmacyConfirmationMessage(ctx) {
  const item = ctx.selectedPharmacy;
  const qty = ctx.quantity || 1;
  const unitPrice = item.indicativePriceKobo || 0;
  const fulfilment = ctx.fulfilmentMethod || "COLLECTION";
  const area = ctx.deliveryArea || "Oke-Fia";
  const totals = calculateOrderTotalsKobo({
    lineItems: [{ unitPriceKobo: unitPrice, quantity: qty }],
    fulfilmentMethod: fulfilment,
    deliveryArea: area
  });
  const placeLine = fulfilment === "COLLECTION" ? `Pickup at ${item.businessName}` : `Deliver to ${ctx.deliveryAddress}, ${area}`;
  const rxLine = ctx.prescriptionReference ? `
Rx: ${ctx.prescriptionReference}` : "";
  return `${qty}x ${item.name} (${item.strengthOrPack})${rxLine}
${placeLine}
Subtotal: ${formatNairaShort(totals.subtotalKobo)}
Delivery: ${formatNairaShort(totals.deliveryFeeKobo)} | Fee: ${formatNairaShort(totals.serviceFeeKobo)}
Total: ${formatNairaShort(totals.totalKobo)}
1. Confirm order
2. Cancel`;
}
async function handleUssdCallback(reqData, options) {
  const cached = await getCachedUssdCallbackResponse(
    getDb(),
    reqData.provider,
    reqData.sessionId,
    reqData.inputSeq,
    reqData.rawText
  );
  if (cached) {
    const action = cached.startsWith("CON ") ? "CON" : "END";
    return {
      action,
      message: cached.slice(4),
      formattedBody: cached,
      sessionId: reqData.sessionId,
      orderId: null
    };
  }
  const db = getDb();
  const existingSession = await getUssdSession(db, reqData.provider, reqData.sessionId);
  const finalize = async (action, message, nextState, nextContext, sessionDbId, orderId) => {
    const formattedBody = formatAfricasTalkingResponse(action, message);
    await withTransaction(async (txDb) => {
      if (sessionDbId) {
        await updateUssdSession(txDb, sessionDbId, {
          menuState: nextState,
          context: nextContext,
          lastInputSeq: reqData.inputSeq,
          orderId
        });
      }
      await recordUssdCallbackResponse(
        txDb,
        reqData.provider,
        reqData.sessionId,
        reqData.inputSeq,
        reqData.rawText,
        formattedBody
      );
    });
    return {
      action,
      message,
      formattedBody,
      sessionId: reqData.sessionId,
      orderId: orderId ?? null
    };
  };
  if (!existingSession) {
    if (reqData.inputSeq > 1) {
      const msg = "Session could not be resumed. Please dial again to start a fresh Nitosi request.";
      const formattedBody = formatAfricasTalkingResponse("END", msg);
      await withTransaction(
        (txDb) => recordUssdCallbackResponse(
          txDb,
          reqData.provider,
          reqData.sessionId,
          reqData.inputSeq,
          reqData.rawText,
          formattedBody
        )
      );
      return { action: "END", message: msg, formattedBody, sessionId: reqData.sessionId };
    }
    const created = await withTransaction(
      (txDb) => createUssdSession(txDb, {
        provider: reqData.provider,
        providerSessionId: reqData.sessionId,
        phoneNumber: reqData.phoneNumberNormalized,
        serviceCode: reqData.serviceCode,
        menuState: "MAIN_MENU",
        context: {},
        lastInputSeq: 0
      })
    );
    if (reqData.inputSeq === 0) {
      const menu = mainMenuPrompt();
      return finalize("CON", menu.message, "MAIN_MENU", {}, created.id);
    }
    return processSessionStep(created, reqData, finalize, options);
  }
  if (new Date(existingSession.expires_at).getTime() <= Date.now()) {
    const msg = "Your USSD session has expired. Please dial again to continue.";
    return finalize("END", msg, "COMPLETED_END", parseSessionContext(existingSession.context_json), existingSession.id);
  }
  if (existingSession.menu_state === "COMPLETED_END") {
    const msg = "This Nitosi session has ended. Please dial again to start a new request.";
    return finalize("END", msg, "COMPLETED_END", parseSessionContext(existingSession.context_json), existingSession.id);
  }
  if (toInt(reqData.inputSeq) < toInt(existingSession.last_input_seq)) {
    const msg = "Outdated menu step received. Please dial again to continue cleanly.";
    return finalize("END", msg, "COMPLETED_END", parseSessionContext(existingSession.context_json), existingSession.id);
  }
  return processSessionStep(existingSession, reqData, finalize, options);
}
async function processSessionStep(session, reqData, finalize, options) {
  const db = getDb();
  const ctx = parseSessionContext(session.context_json);
  const input = reqData.latestInput;
  const maskedPhone = maskPhoneForLog(reqData.phoneNumberNormalized);
  try {
    switch (session.menu_state) {
      case "MAIN_MENU": {
        if (input === "1") {
          return finalize("CON", "Enter food or kitchen name (e.g. Jollof, Iyan, Suya):\n0. Main menu", "FOOD_SEARCH", {}, session.id);
        }
        if (input === "2") {
          const checkoutOn = await isPharmacyCheckoutEnabled();
          const notice = checkoutOn ? "Enter medicine or pharmacy name (e.g. Paracetamol, Coartem):\n0. Main menu" : "Notice: Online medicine checkout is paused. Search to send a free shelf enquiry (0. Back):";
          return finalize("CON", notice, "PHARMACY_SEARCH", {}, session.id);
        }
        if (input === "3") {
          const orders = await listCallerOrders(reqData.phoneNumberNormalized);
          if (orders.length === 0) {
            return finalize("END", "No recent Nitosi orders found for your phone number.", "COMPLETED_END", ctx, session.id);
          }
          const lines = orders.map((o, i) => `${i + 1}. ${o.orderNumber} (${o.status.replace(/_/g, " ")}) ${formatNairaShort(o.totalKobo)}`).join("\n");
          return finalize(
            "CON",
            `Your recent orders:
${lines}
Reply 1-${orders.length} for details, 0. Menu`,
            "CHECK_ORDER_LIST",
            { recentOrders: orders },
            session.id
          );
        }
        return finalize(
          "CON",
          "Invalid choice.\nWelcome to Nitosi Osogbo\n1. Order Food\n2. Pharmacy & Medicines\n3. Check an order",
          "MAIN_MENU",
          ctx,
          session.id
        );
      }
      case "FOOD_SEARCH": {
        if (input === "0") {
          const menu = mainMenuPrompt();
          return finalize("CON", menu.message, "MAIN_MENU", {}, session.id);
        }
        if (input.length < 2) {
          return finalize("CON", "Enter at least 2 letters for food or kitchen name (0. Menu):", "FOOD_SEARCH", ctx, session.id);
        }
        const results = await universalSearch({
          query: input,
          category: "RESTAURANT",
          verifiedOnly: true,
          actorRole: "CUSTOMER"
        });
        const matches = results.menuItems.filter((m) => m.isAvailable).slice(0, 5).map((m) => ({
          itemId: m.id,
          businessId: m.businessId,
          businessName: m.businessName,
          itemName: m.name,
          priceKobo: m.priceKobo,
          isAvailable: m.isAvailable
        }));
        if (matches.length === 0) {
          return finalize(
            "CON",
            `No available food matches for "${input}".
Try another search (e.g. Jollof, Iyan, Suya) or 0. Menu:`,
            "FOOD_SEARCH",
            ctx,
            session.id
          );
        }
        const lines = matches.map((m, idx) => `${idx + 1}. ${m.itemName} - ${m.businessName} (${formatNairaShort(m.priceKobo)})`).join("\n");
        return finalize(
          "CON",
          `Select dish:
${lines}
0. Search again`,
          "FOOD_RESULTS",
          { searchQuery: input, foodMatches: matches },
          session.id
        );
      }
      case "FOOD_RESULTS": {
        if (input === "0") {
          return finalize("CON", "Enter food or kitchen name (0. Menu):", "FOOD_SEARCH", {}, session.id);
        }
        const idx = Number.parseInt(input, 10) - 1;
        const matches = ctx.foodMatches || [];
        if (!Number.isInteger(idx) || idx < 0 || idx >= matches.length) {
          return finalize(
            "CON",
            `Invalid choice. Pick 1-${matches.length} or 0 to search again:`,
            "FOOD_RESULTS",
            ctx,
            session.id
          );
        }
        const selected = matches[idx];
        return finalize(
          "CON",
          `${selected.itemName} (${formatNairaShort(selected.priceKobo)})
Enter quantity (1-20):`,
          "FOOD_QTY",
          { ...ctx, selectedFood: selected },
          session.id
        );
      }
      case "FOOD_QTY": {
        const qty = Number.parseInt(input, 10);
        if (!/^\d+$/.test(input) || qty < 1 || qty > 20) {
          return finalize("CON", "Please enter a valid quantity between 1 and 20:", "FOOD_QTY", ctx, session.id);
        }
        return finalize(
          "CON",
          `${qty}x ${ctx.selectedFood?.itemName}
1. Deliver in Osogbo
2. Self-pickup at store
0. Cancel`,
          "FOOD_FULFILMENT",
          { ...ctx, quantity: qty },
          session.id
        );
      }
      case "FOOD_FULFILMENT": {
        if (input === "0") {
          const menu = mainMenuPrompt();
          return finalize("CON", menu.message, "MAIN_MENU", {}, session.id);
        }
        if (input === "2") {
          const nextCtx = {
            ...ctx,
            fulfilmentMethod: "COLLECTION",
            deliveryArea: "Oke-Fia",
            deliveryAddress: "In-store pickup"
          };
          return finalize("CON", buildFoodConfirmationMessage(nextCtx), "FOOD_CONFIRM", nextCtx, session.id);
        }
        if (input !== "1") {
          return finalize("CON", "Reply 1 for Delivery, 2 for Self-pickup, or 0 for Menu:", "FOOD_FULFILMENT", ctx, session.id);
        }
        const existingIds = await findCustomerIdsByNormalizedPhone(db, reqData.phoneNumberNormalized);
        if (existingIds.length > 0) {
          const userRow = await db.queryOne(
            "SELECT saved_address, default_area FROM users WHERE id = $1 LIMIT 1",
            [existingIds[0]]
          );
          if (userRow?.saved_address && userRow.saved_address.trim().length >= 4) {
            const area = userRow.default_area || "Oke-Fia";
            const addr = userRow.saved_address.trim();
            return finalize(
              "CON",
              `Use saved address?
${addr}, ${area}
1. Yes, use saved
2. Enter new address`,
              "FOOD_SAVED_ADDR",
              { ...ctx, fulfilmentMethod: "DELIVERY", deliveryArea: area, deliveryAddress: addr },
              session.id
            );
          }
        }
        return finalize(
          "CON",
          areaSelectionPrompt(),
          "FOOD_AREA",
          { ...ctx, fulfilmentMethod: "DELIVERY" },
          session.id
        );
      }
      case "FOOD_SAVED_ADDR": {
        if (input === "1") {
          return finalize("CON", buildFoodConfirmationMessage(ctx), "FOOD_CONFIRM", ctx, session.id);
        }
        if (input === "2") {
          return finalize("CON", areaSelectionPrompt(), "FOOD_AREA", ctx, session.id);
        }
        return finalize("CON", "Reply 1 to use saved address or 2 to enter a new address:", "FOOD_SAVED_ADDR", ctx, session.id);
      }
      case "FOOD_AREA": {
        const idx = Number.parseInt(input, 10) - 1;
        if (!Number.isInteger(idx) || idx < 0 || idx >= USSD_DELIVERY_AREAS.length) {
          return finalize(
            "CON",
            `Invalid area choice.
${areaSelectionPrompt()}`,
            "FOOD_AREA",
            ctx,
            session.id
          );
        }
        const area = USSD_DELIVERY_AREAS[idx];
        return finalize(
          "CON",
          `Area: ${area}
Enter street & landmark in Osogbo:`,
          "FOOD_STREET",
          { ...ctx, deliveryArea: area },
          session.id
        );
      }
      case "FOOD_STREET": {
        if (input.length < 4) {
          return finalize("CON", "Enter a clear street & landmark (min 4 characters):", "FOOD_STREET", ctx, session.id);
        }
        const nextCtx = { ...ctx, deliveryAddress: input };
        return finalize("CON", buildFoodConfirmationMessage(nextCtx), "FOOD_CONFIRM", nextCtx, session.id);
      }
      case "FOOD_CONFIRM": {
        if (input === "2" || input === "0") {
          return finalize("END", "Order cancelled. Dial again anytime to use Nitosi Osogbo.", "COMPLETED_END", ctx, session.id);
        }
        if (input !== "1") {
          return finalize("CON", `Invalid choice.
${buildFoodConfirmationMessage(ctx)}`, "FOOD_CONFIRM", ctx, session.id);
        }
        const selected = ctx.selectedFood;
        if (!selected) {
          return finalize("END", "Session item missing. Please dial again.", "COMPLETED_END", ctx, session.id);
        }
        try {
          const customer = await withTransaction(
            (txDb) => findOrCreateUssdCustomer(txDb, reqData.phoneNumberNormalized, ctx.deliveryArea || "Oke-Fia")
          );
          const order = await createOrder(customer, {
            businessId: selected.businessId,
            fulfilmentMethod: ctx.fulfilmentMethod || "COLLECTION",
            deliveryArea: ctx.deliveryArea || "Oke-Fia",
            deliveryAddress: ctx.deliveryAddress || "In-store pickup",
            deliveryInstructions: "Ordered via Nitosi USSD",
            customerPhone: reqData.phoneNumberNormalized,
            idempotencyKey: `ussd:${reqData.sessionId}`,
            orderChannel: "USSD",
            ussdSessionId: session.id,
            paymentProvider: "FLUTTERWAVE",
            items: [{ menuItemId: selected.itemId, quantity: ctx.quantity || 1 }]
          });
          const nextCtx = {
            ...ctx,
            pendingOrderId: order.id,
            pendingOrderNumber: order.orderNumber,
            pendingOrderTotalKobo: order.totalKobo
          };
          return finalize(
            "CON",
            bankSelectionPrompt(order.orderNumber, order.totalKobo),
            "PAYMENT_BANK_SELECT",
            nextCtx,
            session.id,
            order.id
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Unable to place order.";
          return finalize("END", `Sorry (${maskedPhone}), ${msg}`, "COMPLETED_END", ctx, session.id);
        }
      }
      case "PHARMACY_SEARCH": {
        if (input === "0") {
          const menu = mainMenuPrompt();
          return finalize("CON", menu.message, "MAIN_MENU", {}, session.id);
        }
        if (input.length < 2) {
          return finalize("CON", "Enter at least 2 letters for medicine or pharmacy name (0. Menu):", "PHARMACY_SEARCH", ctx, session.id);
        }
        const results = await universalSearch({
          query: input,
          category: "PHARMACY",
          verifiedOnly: true,
          actorRole: "CUSTOMER"
        });
        const matches = results.pharmacyProducts.slice(0, 5).map((p) => ({
          productId: p.id,
          businessId: p.businessId,
          businessName: p.businessName,
          name: p.name,
          strengthOrPack: p.strengthOrPack,
          indicativePriceKobo: p.indicativePriceKobo,
          stockQuantity: p.stockQuantity,
          regulatoryClassification: p.regulatoryClassification,
          listingStatus: p.listingStatus,
          availabilityConfidence: p.availabilityConfidence
        }));
        if (matches.length === 0) {
          return finalize(
            "CON",
            `No pharmacy product found for "${input}".
Enter another medicine name or 0. Menu:`,
            "PHARMACY_SEARCH",
            ctx,
            session.id
          );
        }
        const lines = matches.map((p, idx) => {
          const tag = p.regulatoryClassification === "PROHIBITED_CONTROLLED" ? "Controlled" : p.regulatoryClassification === "REQUIRES_PRESCRIPTION" ? `Rx ${formatNairaShort(p.indicativePriceKobo)}` : p.availabilityConfidence === "UNAVAILABLE" || p.stockQuantity < 1 ? "Enquiry" : formatNairaShort(p.indicativePriceKobo);
          return `${idx + 1}. ${p.name} - ${p.businessName} (${tag})`;
        }).join("\n");
        return finalize(
          "CON",
          `Select medicine:
${lines}
0. Search again`,
          "PHARMACY_RESULTS",
          { searchQuery: input, pharmacyMatches: matches },
          session.id
        );
      }
      case "PHARMACY_RESULTS": {
        if (input === "0") {
          return finalize("CON", "Enter medicine or pharmacy name (0. Menu):", "PHARMACY_SEARCH", {}, session.id);
        }
        const idx = Number.parseInt(input, 10) - 1;
        const matches = ctx.pharmacyMatches || [];
        if (!Number.isInteger(idx) || idx < 0 || idx >= matches.length) {
          return finalize(
            "CON",
            `Invalid choice. Pick 1-${matches.length} or 0 to search again:`,
            "PHARMACY_RESULTS",
            ctx,
            session.id
          );
        }
        const p = matches[idx];
        const liveRow = await db.queryOne(
          "SELECT regulatory_classification, listing_status, availability_confidence, stock_quantity, indicative_price_kobo FROM pharmacy_products WHERE id = $1 LIMIT 1",
          [p.productId]
        );
        const liveReg = liveRow?.regulatory_classification || p.regulatoryClassification;
        const liveListing = liveRow?.listing_status || p.listingStatus;
        const liveConf = liveRow?.availability_confidence || p.availabilityConfidence;
        const liveStock = liveRow ? toInt(liveRow.stock_quantity) : p.stockQuantity;
        const livePrice = liveRow ? liveRow.indicative_price_kobo !== null ? toInt(liveRow.indicative_price_kobo) : null : p.indicativePriceKobo;
        if (liveReg === "PROHIBITED_CONTROLLED") {
          return finalize(
            "CON",
            `Blocked: ${p.name} is a controlled medicine and cannot be ordered via Nitosi.
1. Search another item
0. Main menu`,
            "PHARMACY_SEARCH",
            {},
            session.id
          );
        }
        const updatedProduct = {
          ...p,
          regulatoryClassification: liveReg,
          listingStatus: liveListing,
          availabilityConfidence: liveConf,
          stockQuantity: liveStock,
          indicativePriceKobo: livePrice
        };
        const checkoutEnabled = await isPharmacyCheckoutEnabled();
        if (!checkoutEnabled || liveReg === "NOT_APPROVED" || liveListing !== "ACTIVE" || liveConf === "UNAVAILABLE" || liveStock < 1 || livePrice === null || livePrice <= 0) {
          return finalize(
            "CON",
            `${p.name} at ${p.businessName} requires a free pharmacist availability enquiry.
1. Send free enquiry
0. Main menu`,
            "PHARMACY_ENQUIRY_CONFIRM",
            { ...ctx, selectedPharmacy: updatedProduct, quantity: 1 },
            session.id
          );
        }
        if (liveReg === "REQUIRES_PRESCRIPTION") {
          return finalize(
            "CON",
            `${p.name} requires a doctor's prescription ref (min 4 chars).
Enter Rx ref, or 1 for free pharmacist enquiry:`,
            "PHARMACY_RX_REF",
            { ...ctx, selectedPharmacy: updatedProduct },
            session.id
          );
        }
        return finalize(
          "CON",
          `${p.name} (${formatNairaShort(livePrice)} each, ${liveStock} in stock)
Enter quantity (1-20):`,
          "PHARMACY_QTY",
          { ...ctx, selectedPharmacy: updatedProduct },
          session.id
        );
      }
      case "PHARMACY_ENQUIRY_CONFIRM": {
        if (input === "0") {
          const menu = mainMenuPrompt();
          return finalize("CON", menu.message, "MAIN_MENU", {}, session.id);
        }
        if (input !== "1" || !ctx.selectedPharmacy) {
          return finalize("CON", "Reply 1 to send free enquiry or 0 for Main menu:", "PHARMACY_ENQUIRY_CONFIRM", ctx, session.id);
        }
        const customer = await withTransaction(
          (txDb) => findOrCreateUssdCustomer(txDb, reqData.phoneNumberNormalized)
        );
        const enq = await createAvailabilityEnquiry(customer, {
          businessId: ctx.selectedPharmacy.businessId,
          pharmacyProductId: ctx.selectedPharmacy.productId,
          requestedQuery: `${ctx.selectedPharmacy.name} (${ctx.selectedPharmacy.strengthOrPack})`,
          quantityRequested: ctx.quantity || 1,
          customerNote: "Submitted via Nitosi USSD",
          fulfilmentPreference: "COLLECTION"
        });
        return finalize(
          "END",
          `Enquiry ${enq.referenceCode} sent to ${ctx.selectedPharmacy.businessName}. No payment taken. Pharmacist will respond via SMS.`,
          "COMPLETED_END",
          ctx,
          session.id
        );
      }
      case "PHARMACY_RX_REF": {
        if (input === "0") {
          const menu = mainMenuPrompt();
          return finalize("CON", menu.message, "MAIN_MENU", {}, session.id);
        }
        if (input === "1" && ctx.selectedPharmacy) {
          const customer = await withTransaction(
            (txDb) => findOrCreateUssdCustomer(txDb, reqData.phoneNumberNormalized)
          );
          const enq = await createAvailabilityEnquiry(customer, {
            businessId: ctx.selectedPharmacy.businessId,
            pharmacyProductId: ctx.selectedPharmacy.productId,
            requestedQuery: `${ctx.selectedPharmacy.name} (Rx enquiry)`,
            quantityRequested: 1,
            customerNote: "Rx enquiry via Nitosi USSD",
            fulfilmentPreference: "COLLECTION"
          });
          return finalize(
            "END",
            `Pharmacist enquiry ${enq.referenceCode} sent to ${ctx.selectedPharmacy.businessName}.`,
            "COMPLETED_END",
            ctx,
            session.id
          );
        }
        if (input.length < 4) {
          return finalize(
            "CON",
            "Rx reference too short (min 4 chars).\nEnter clinician Rx ref, or 1 to send free enquiry:",
            "PHARMACY_RX_REF",
            ctx,
            session.id
          );
        }
        return finalize(
          "CON",
          `Rx ${input} noted for pharmacist check.
Enter quantity (1-20):`,
          "PHARMACY_QTY",
          { ...ctx, prescriptionReference: input },
          session.id
        );
      }
      case "PHARMACY_QTY": {
        const qty = Number.parseInt(input, 10);
        if (!/^\d+$/.test(input) || qty < 1 || qty > 20) {
          return finalize("CON", "Please enter a valid quantity between 1 and 20:", "PHARMACY_QTY", ctx, session.id);
        }
        return finalize(
          "CON",
          `${qty}x ${ctx.selectedPharmacy?.name}
1. Deliver in Osogbo
2. Self-pickup at pharmacy
0. Cancel`,
          "PHARMACY_FULFILMENT",
          { ...ctx, quantity: qty },
          session.id
        );
      }
      case "PHARMACY_FULFILMENT": {
        if (input === "0") {
          const menu = mainMenuPrompt();
          return finalize("CON", menu.message, "MAIN_MENU", {}, session.id);
        }
        if (input === "2") {
          const nextCtx = {
            ...ctx,
            fulfilmentMethod: "COLLECTION",
            deliveryArea: "Oke-Fia",
            deliveryAddress: "Pharmacy counter pickup"
          };
          return finalize("CON", buildPharmacyConfirmationMessage(nextCtx), "PHARMACY_CONFIRM", nextCtx, session.id);
        }
        if (input !== "1") {
          return finalize("CON", "Reply 1 for Delivery, 2 for Pickup, or 0 for Menu:", "PHARMACY_FULFILMENT", ctx, session.id);
        }
        const existingIds = await findCustomerIdsByNormalizedPhone(db, reqData.phoneNumberNormalized);
        if (existingIds.length > 0) {
          const userRow = await db.queryOne(
            "SELECT saved_address, default_area FROM users WHERE id = $1 LIMIT 1",
            [existingIds[0]]
          );
          if (userRow?.saved_address && userRow.saved_address.trim().length >= 4) {
            const area = userRow.default_area || "Oke-Fia";
            const addr = userRow.saved_address.trim();
            return finalize(
              "CON",
              `Use saved address?
${addr}, ${area}
1. Yes, use saved
2. Enter new address`,
              "PHARMACY_SAVED_ADDR",
              { ...ctx, fulfilmentMethod: "DELIVERY", deliveryArea: area, deliveryAddress: addr },
              session.id
            );
          }
        }
        return finalize(
          "CON",
          areaSelectionPrompt(),
          "PHARMACY_AREA",
          { ...ctx, fulfilmentMethod: "DELIVERY" },
          session.id
        );
      }
      case "PHARMACY_SAVED_ADDR": {
        if (input === "1") {
          return finalize("CON", buildPharmacyConfirmationMessage(ctx), "PHARMACY_CONFIRM", ctx, session.id);
        }
        if (input === "2") {
          return finalize("CON", areaSelectionPrompt(), "PHARMACY_AREA", ctx, session.id);
        }
        return finalize("CON", "Reply 1 for saved address or 2 for new address:", "PHARMACY_SAVED_ADDR", ctx, session.id);
      }
      case "PHARMACY_AREA": {
        const idx = Number.parseInt(input, 10) - 1;
        if (!Number.isInteger(idx) || idx < 0 || idx >= USSD_DELIVERY_AREAS.length) {
          return finalize("CON", `Invalid area.
${areaSelectionPrompt()}`, "PHARMACY_AREA", ctx, session.id);
        }
        const area = USSD_DELIVERY_AREAS[idx];
        return finalize(
          "CON",
          `Area: ${area}
Enter street & landmark in Osogbo:`,
          "PHARMACY_STREET",
          { ...ctx, deliveryArea: area },
          session.id
        );
      }
      case "PHARMACY_STREET": {
        if (input.length < 4) {
          return finalize("CON", "Enter a clear street & landmark (min 4 characters):", "PHARMACY_STREET", ctx, session.id);
        }
        const nextCtx = { ...ctx, deliveryAddress: input };
        return finalize("CON", buildPharmacyConfirmationMessage(nextCtx), "PHARMACY_CONFIRM", nextCtx, session.id);
      }
      case "PHARMACY_CONFIRM": {
        if (input === "2" || input === "0") {
          return finalize("END", "Pharmacy order cancelled. Dial again anytime.", "COMPLETED_END", ctx, session.id);
        }
        if (input !== "1") {
          return finalize("CON", `Invalid choice.
${buildPharmacyConfirmationMessage(ctx)}`, "PHARMACY_CONFIRM", ctx, session.id);
        }
        const selected = ctx.selectedPharmacy;
        if (!selected) {
          return finalize("END", "Session product missing. Please dial again.", "COMPLETED_END", ctx, session.id);
        }
        try {
          const customer = await withTransaction(
            (txDb) => findOrCreateUssdCustomer(txDb, reqData.phoneNumberNormalized, ctx.deliveryArea || "Oke-Fia")
          );
          const order = await createOrder(customer, {
            businessId: selected.businessId,
            fulfilmentMethod: ctx.fulfilmentMethod || "COLLECTION",
            deliveryArea: ctx.deliveryArea || "Oke-Fia",
            deliveryAddress: ctx.deliveryAddress || "Pharmacy counter pickup",
            deliveryInstructions: "Ordered via Nitosi USSD",
            prescriptionReference: ctx.prescriptionReference,
            customerPhone: reqData.phoneNumberNormalized,
            idempotencyKey: `ussd:${reqData.sessionId}`,
            orderChannel: "USSD",
            ussdSessionId: session.id,
            paymentProvider: "FLUTTERWAVE",
            items: [{ pharmacyProductId: selected.productId, quantity: ctx.quantity || 1 }]
          });
          const nextCtx = {
            ...ctx,
            pendingOrderId: order.id,
            pendingOrderNumber: order.orderNumber,
            pendingOrderTotalKobo: order.totalKobo
          };
          return finalize(
            "CON",
            bankSelectionPrompt(order.orderNumber, order.totalKobo),
            "PAYMENT_BANK_SELECT",
            nextCtx,
            session.id,
            order.id
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Unable to place pharmacy order.";
          return finalize("END", `Order could not be placed: ${msg}`, "COMPLETED_END", ctx, session.id);
        }
      }
      case "PAYMENT_BANK_SELECT": {
        if (input === "0") {
          const menu = mainMenuPrompt();
          return finalize("CON", menu.message, "MAIN_MENU", {}, session.id);
        }
        const idx = Number.parseInt(input, 10) - 1;
        if (!Number.isInteger(idx) || idx < 0 || idx >= NIGERIAN_USSD_BANKS.length || !ctx.pendingOrderId) {
          return finalize(
            "CON",
            `Invalid bank choice.
${bankSelectionPrompt(ctx.pendingOrderNumber || "", ctx.pendingOrderTotalKobo || 0)}`,
            "PAYMENT_BANK_SELECT",
            ctx,
            session.id
          );
        }
        const bank = NIGERIAN_USSD_BANKS[idx];
        const orderRow = await db.queryOne(
          "SELECT customer_id FROM orders WHERE id = $1 LIMIT 1",
          [ctx.pendingOrderId]
        );
        if (!orderRow) {
          return finalize("END", "Order not found. Please dial again.", "COMPLETED_END", ctx, session.id);
        }
        const userRow = await db.queryOne(
          "SELECT email, full_name FROM users WHERE id = $1 LIMIT 1",
          [orderRow.customer_id]
        );
        const isLiveGateway = inspectGatewayCredential("FLUTTERWAVE").configured;
        const hasEmail = Boolean(userRow?.email && userRow.email.includes("@"));
        if (isLiveGateway && !hasEmail) {
          return finalize(
            "CON",
            `Enter your email address for ${bank.label} USSD receipt (0. Menu):`,
            "PAYMENT_EMAIL",
            { ...ctx, pendingBankCode: bank.code },
            session.id
          );
        }
        const charge = await initializeUssdBankCharge({
          orderId: ctx.pendingOrderId,
          customerId: orderRow.customer_id,
          bankCode: bank.code,
          customerPhone: reqData.phoneNumberNormalized,
          customerEmail: userRow?.email,
          customerName: userRow?.full_name,
          fetchFn: options?.fetchFn
        });
        if (charge.failed) {
          return finalize(
            "END",
            `Order ${charge.orderNumber} saved (pending payment). Bank prompt failed: ${charge.bankInstruction}`,
            "COMPLETED_END",
            ctx,
            session.id
          );
        }
        return finalize(
          "END",
          `Order ${charge.orderNumber} (${formatNairaShort(charge.amountKobo)})
${charge.bankInstruction}
Ref: ${charge.reference}`,
          "COMPLETED_END",
          ctx,
          session.id
        );
      }
      case "PAYMENT_EMAIL": {
        if (input === "0") {
          const menu = mainMenuPrompt();
          return finalize("CON", menu.message, "MAIN_MENU", {}, session.id);
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input)) {
          return finalize("CON", "Invalid email format. Enter a valid email address (or 0 for Menu):", "PAYMENT_EMAIL", ctx, session.id);
        }
        if (!ctx.pendingOrderId || !ctx.pendingBankCode) {
          return finalize("END", "Session payment data missing. Please dial again.", "COMPLETED_END", ctx, session.id);
        }
        const orderRow = await db.queryOne(
          "SELECT customer_id FROM orders WHERE id = $1 LIMIT 1",
          [ctx.pendingOrderId]
        );
        if (!orderRow) {
          return finalize("END", "Order not found.", "COMPLETED_END", ctx, session.id);
        }
        const userRow = await db.queryOne(
          "SELECT full_name FROM users WHERE id = $1 LIMIT 1",
          [orderRow.customer_id]
        );
        const charge = await initializeUssdBankCharge({
          orderId: ctx.pendingOrderId,
          customerId: orderRow.customer_id,
          bankCode: ctx.pendingBankCode,
          customerPhone: reqData.phoneNumberNormalized,
          customerEmail: input,
          customerName: userRow?.full_name,
          fetchFn: options?.fetchFn
        });
        if (charge.failed) {
          return finalize(
            "END",
            `Order ${charge.orderNumber} saved (pending payment). ${charge.bankInstruction}`,
            "COMPLETED_END",
            ctx,
            session.id
          );
        }
        return finalize(
          "END",
          `Order ${charge.orderNumber} (${formatNairaShort(charge.amountKobo)})
${charge.bankInstruction}
Ref: ${charge.reference}`,
          "COMPLETED_END",
          ctx,
          session.id
        );
      }
      case "CHECK_ORDER_LIST": {
        if (input === "0") {
          const menu = mainMenuPrompt();
          return finalize("CON", menu.message, "MAIN_MENU", {}, session.id);
        }
        const orders = ctx.recentOrders || [];
        const idx = Number.parseInt(input, 10) - 1;
        if (!Number.isInteger(idx) || idx < 0 || idx >= orders.length) {
          return finalize(
            "CON",
            `Invalid selection. Reply 1-${orders.length} or 0 for Main menu:`,
            "CHECK_ORDER_LIST",
            ctx,
            session.id
          );
        }
        const ord = orders[idx];
        const canPay = ord.paymentStatus !== "PAID" && ord.paymentStatus !== "REFUNDED" && ord.status !== "CANCELLED" && ord.status !== "REJECTED" && ord.status !== "DELIVERED";
        const summary = `${ord.orderNumber} - ${ord.businessName}
Status: ${ord.status.replace(/_/g, " ")}
Payment: ${ord.paymentStatus}
Total: ${formatNairaShort(ord.totalKobo)}`;
        if (canPay) {
          return finalize(
            "CON",
            `${summary}
1. Pay now via Bank USSD
0. Main menu`,
            "CHECK_ORDER_DETAIL",
            {
              ...ctx,
              selectedOrder: ord,
              pendingOrderId: ord.id,
              pendingOrderNumber: ord.orderNumber,
              pendingOrderTotalKobo: ord.totalKobo
            },
            session.id
          );
        }
        return finalize("END", summary, "COMPLETED_END", ctx, session.id);
      }
      case "CHECK_ORDER_DETAIL": {
        if (input === "0") {
          const menu = mainMenuPrompt();
          return finalize("CON", menu.message, "MAIN_MENU", {}, session.id);
        }
        if (input === "1" && ctx.pendingOrderId) {
          return finalize(
            "CON",
            bankSelectionPrompt(ctx.pendingOrderNumber || "", ctx.pendingOrderTotalKobo || 0),
            "PAYMENT_BANK_SELECT",
            ctx,
            session.id,
            ctx.pendingOrderId
          );
        }
        return finalize("CON", "Reply 1 to pay via Bank USSD or 0 for Main menu:", "CHECK_ORDER_DETAIL", ctx, session.id);
      }
      default: {
        return finalize(
          "END",
          "Session reset due to unrecognized menu state. Please dial again to continue.",
          "COMPLETED_END",
          ctx,
          session.id
        );
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unexpected error.";
    return finalize("END", `Nitosi error (${maskedPhone}): ${msg}`, "COMPLETED_END", ctx, session.id);
  }
}

// src/server/routes/ussdRoutes.ts
init_errorHandler();
var ussdRouter = Router10();
var ussdLimiter = rateLimit({ keyPrefix: "ussd", windowMs: 6e4, maxRequests: 120 });
ussdRouter.use(express2.urlencoded({ extended: false, limit: "64kb" }));
ussdRouter.post("/callback", ussdLimiter, async (req, res) => {
  try {
    const body = req.body || {};
    const rawServiceCode = typeof body.serviceCode === "string" ? body.serviceCode.trim() : "";
    verifyAfricasTalkingRequest(req, rawServiceCode);
    const parsed = parseAfricasTalkingCallback(body);
    const result = await handleUssdCallback(parsed);
    res.status(200).type("text/plain; charset=utf-8").send(result.formattedBody);
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      res.status(401).type("text/plain; charset=utf-8").send(formatAfricasTalkingResponse("END", err.message));
      return;
    }
    if (err instanceof ForbiddenError) {
      res.status(403).type("text/plain; charset=utf-8").send(formatAfricasTalkingResponse("END", err.message));
      return;
    }
    const msg = err instanceof Error ? err.message : "Invalid USSD request.";
    res.status(400).type("text/plain; charset=utf-8").send(formatAfricasTalkingResponse("END", msg));
  }
});
if (!isProductionLikeRuntime()) {
  ussdRouter.post(
    "/sandbox-simulate",
    ussdLimiter,
    asyncHandler(async (req, res) => {
      if (isProductionLikeRuntime() || !isDemoDataEnabled()) {
        throw new ForbiddenError("USSD sandbox simulator is disabled unless ENABLE_DEMO_DATA=true outside production.");
      }
      const parsed = parseAfricasTalkingCallback(req.body || {});
      const result = await handleUssdCallback(parsed);
      res.json({
        action: result.action,
        message: result.message,
        formattedBody: result.formattedBody,
        sessionId: result.sessionId,
        orderId: result.orderId || null
      });
    })
  );
}

// src/server/routes/riderRoutes.ts
init_auth();
init_errorHandler();
init_requestLogger();
import express3, { Router as Router11 } from "express";
import { z as z6 } from "zod";
init_client();
init_riderService();
init_dispatchService();
init_locationService();
init_routingService();
init_storageService();
init_adminService();
init_realtimeService();
init_env();
init_jobScheduler();
var riderRouter = Router11();
var riderAuthLimiter = rateLimit({ keyPrefix: "rider-auth", windowMs: 6e4, maxRequests: 25 });
var riderWriteLimiter = rateLimit({ keyPrefix: "rider-write", windowMs: 6e4, maxRequests: 120 });
riderRouter.post(
  "/register",
  riderAuthLimiter,
  asyncHandler(async (req, res) => {
    res.locals.failureStage = "rider_registration";
    rejectIfAuthenticated(req, "register a new delivery rider account");
    const input = registerRiderSchema.parse(req.body);
    const requestIp = req.ip || req.socket.remoteAddress || null;
    const result = await registerRiderAccount({
      fullName: input.fullName,
      email: input.email,
      phone: input.phone,
      password: input.password,
      residentialAddress: input.residentialAddress,
      operatingArea: input.operatingArea,
      vehicleType: input.vehicleType,
      plateNumber: input.plateNumber,
      vehicleModel: input.vehicleModel,
      emergencyContactName: input.emergencyContactName,
      emergencyContactPhone: input.emergencyContactPhone,
      requestIp,
      requestId: req.requestId
    });
    await recordAuditLogSafe({
      actorId: result.user.id,
      actorEmail: result.user.email,
      actorRole: result.user.role,
      action: "RIDER_REGISTERED_PENDING_VERIFICATION",
      entityType: "RIDER",
      entityId: result.rider.id,
      requestId: req.requestId,
      details: `Registered rider ${result.rider.fullName} (${result.rider.operatingArea}); awaiting email OTP verification`,
      metadata: { operatingArea: result.rider.operatingArea, vehicleType: result.rider.vehicleType }
    });
    res.status(201).json({
      requiresEmailVerification: true,
      email: result.user.email,
      role: "RIDER",
      expiresInSeconds: result.expiresInSeconds,
      resendCooldownSeconds: result.resendCooldownSeconds,
      message: result.message
    });
  })
);
riderRouter.get(
  "/me",
  asyncHandler(async (req, res) => {
    const ctx = await requireRiderIdentity(req);
    if (ctx.verificationStatus === "APPROVED" && isServerlessRuntime()) {
      await runPendingBackgroundJobsThrottled(4e3);
    }
    const workspace = await getRiderWorkspaceByUserId(ctx.user.id);
    const [activeDelivery, pendingOffers] = ctx.verificationStatus === "APPROVED" ? await Promise.all([getRiderActiveDelivery(ctx.riderId), listRiderPendingOffers(ctx.riderId)]) : [null, []];
    const serverTime = (/* @__PURE__ */ new Date()).toISOString();
    if (pendingOffers.length > 0) {
      emitStructuredLog("info", "dispatch_rider_fetched_offers", {
        tag: "[DISPATCH]",
        message: `[DISPATCH] Rider acknowledged/fetched pending offers via /me`,
        endpoint: "/api/rider/me",
        riderId: ctx.riderId,
        userId: ctx.user.id,
        pendingOfferCount: pendingOffers.length,
        offerIds: pendingOffers.map((o) => o.id)
      });
    }
    res.json({
      serverTime,
      user: ctx.user,
      rider: workspace.rider,
      documents: workspace.documents,
      activeDelivery,
      pendingOffers
    });
  })
);
riderRouter.patch(
  "/profile",
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireRiderIdentity(req);
    const patch = updateRiderProfileSchema.parse(req.body);
    const updated = await updateRiderProfile(ctx.riderId, ctx.user.id, patch);
    res.json({ rider: updated });
  })
);
riderRouter.post(
  "/logout",
  requireAuth,
  asyncHandler(async (req, res) => {
    await revokeAuthSession(req.authSessionId);
    clearSessionCookie(req, res);
    res.json({ ok: true });
  })
);
riderRouter.post(
  "/realtime/token",
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const sessionInfo = issueRiderSupabaseRealtimeToken(ctx.user.id, ctx.riderId);
    const diagnostics = await getRealtimeServerDiagnosticsWithRls();
    const rlsBlocked = diagnostics.rlsStatus === "POLICY_MISSING" || diagnostics.rlsStatus === "RLS_DISABLED";
    emitStructuredLog(
      sessionInfo.mode === "supabase" && !rlsBlocked ? "info" : "warn",
      "rider_realtime_token_issued",
      {
        tag: rlsBlocked ? "[WS]" : "[DISPATCH]",
        message: rlsBlocked ? `[WS] Rider realtime token issued (mode=${sessionInfo.mode}), BUT realtime.messages RLS status=${diagnostics.rlsStatus}` : `[DISPATCH] Rider realtime token mode=${sessionInfo.mode}`,
        riderId: ctx.riderId,
        userId: ctx.user.id,
        mode: sessionInfo.mode,
        rlsStatus: diagnostics.rlsStatus,
        missingClientTokenVars: diagnostics.missingClientTokenVars,
        missingBroadcastVars: diagnostics.missingBroadcastVars
      }
    );
    res.json({
      ...sessionInfo,
      rlsStatus: diagnostics.rlsStatus
    });
  })
);
var mobileTelemetrySchema = z6.object({
  entries: z6.array(
    z6.object({
      level: z6.enum(["info", "warn", "error"]),
      event: z6.string().trim().min(1).max(120),
      message: z6.string().trim().min(1).max(500),
      route: z6.string().trim().max(200).nullable().optional(),
      statusCode: z6.number().int().min(0).max(999).nullable().optional(),
      orderId: z6.string().trim().max(100).nullable().optional(),
      details: z6.record(z6.string(), z6.unknown()).optional(),
      createdAt: z6.string().trim().max(64).optional()
    })
  ).min(1).max(25)
});
riderRouter.post(
  "/telemetry",
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireRiderIdentity(req);
    const parsed = mobileTelemetrySchema.parse(req.body);
    const workspace = await getRiderWorkspaceByUserId(ctx.user.id).catch(() => null);
    const inserted = await recordDiagnosticEvents(
      parsed.entries.map((entry) => ({
        source: "MOBILE_APP",
        level: entry.level,
        event: entry.event,
        message: entry.message,
        riderId: ctx.riderId,
        riderName: workspace?.rider.fullName ?? ctx.user.fullName,
        orderId: entry.orderId ?? null,
        route: entry.route ?? null,
        statusCode: entry.statusCode ?? null,
        details: entry.details,
        createdAt: entry.createdAt
      }))
    );
    res.status(201).json({ accepted: inserted });
  })
);
var base64PhotoSchema = z6.object({
  imageBase64: z6.string().min(16, "Uploaded photograph data is empty or incomplete."),
  mimeType: z6.string().optional(),
  filename: z6.string().trim().max(120).optional()
});
function safeDecodeFilenameHeader(rawHeader, fallback = "motorcycle-ownership.jpg") {
  if (typeof rawHeader !== "string" || !rawHeader.trim()) {
    return fallback;
  }
  const trimmed = rawHeader.trim();
  try {
    return decodeURIComponent(trimmed) || fallback;
  } catch {
    return trimmed.slice(0, 120) || fallback;
  }
}
riderRouter.post(
  "/verification/vehicle-photo",
  riderWriteLimiter,
  express3.raw({
    type: ["image/jpeg", "image/png", "image/webp", "application/octet-stream"],
    limit: MAX_VERIFICATION_IMAGE_BYTES + 1024
  }),
  express3.json({
    limit: "7mb"
  }),
  asyncHandler(async (req, res) => {
    res.locals.failureStage = "vehicle_photo_upload";
    const ctx = await requireRiderIdentity(req);
    const contentTypeHeader = typeof req.headers["content-type"] === "string" ? req.headers["content-type"].toLowerCase() : "";
    if (contentTypeHeader.includes("multipart/form-data")) {
      throw new AppError(
        400,
        "UNSUPPORTED_UPLOAD_FORMAT",
        "Upload your motorcycle photograph as a raw image binary or JSON base64 payload."
      );
    }
    let buffer;
    let declaredMimeType;
    let filename = "motorcycle-ownership.jpg";
    if (Buffer.isBuffer(req.body) && req.body.length > 0) {
      buffer = req.body;
      declaredMimeType = typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : void 0;
      filename = safeDecodeFilenameHeader(req.headers["x-filename"], filename);
    } else if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) && "imageBase64" in req.body) {
      const parsed = base64PhotoSchema.parse(req.body);
      const cleaned = parsed.imageBase64.replace(/^data:[^;]+;base64,/, "").trim();
      buffer = Buffer.from(cleaned, "base64");
      if (buffer.length === 0) {
        throw new AppError(400, "EMPTY_FILE", "Uploaded photograph file is empty.");
      }
      declaredMimeType = parsed.mimeType;
      if (parsed.filename) filename = parsed.filename;
    } else if (Buffer.isBuffer(req.body) && req.body.length === 0) {
      throw new AppError(400, "EMPTY_FILE", "Uploaded photograph file is empty.");
    } else {
      throw new AppError(
        400,
        "MISSING_IMAGE_UPLOAD",
        "Select or capture a valid JPEG, PNG, or WebP photograph of your motorcycle before uploading."
      );
    }
    const rawIdemKey = req.headers["x-upload-idempotency-key"];
    const idempotencyKey = typeof rawIdemKey === "string" && /^[a-zA-Z0-9._:-]{8,128}$/.test(rawIdemKey.trim()) ? rawIdemKey.trim() : void 0;
    const result = await uploadRiderVehiclePhoto({
      riderId: ctx.riderId,
      uploadedByUserId: ctx.user.id,
      buffer,
      declaredMimeType,
      originalFilename: filename,
      idempotencyKey
    });
    res.status(201).json(result);
  })
);
riderRouter.post(
  "/verification/submit",
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    res.locals.failureStage = "verification_submission";
    const ctx = await requireRiderIdentity(req);
    const rider = await submitRiderVerification(ctx.riderId, ctx.user.id);
    res.json({ rider });
  })
);
riderRouter.get(
  "/verification/status",
  asyncHandler(async (req, res) => {
    const ctx = await requireRiderIdentity(req);
    const workspace = await getRiderWorkspaceByUserId(ctx.user.id);
    res.json({
      verificationStatus: workspace.rider.verificationStatus,
      rejectionReason: workspace.rider.rejectionReason,
      suspensionReason: workspace.rider.suspensionReason,
      documents: workspace.documents
    });
  })
);
riderRouter.get(
  "/verification-photos/:docId",
  requireAuth,
  asyncHandler(async (req, res) => {
    const file = await getAuthorizedRiderDocumentBlob(req.authUser, String(req.params.docId));
    res.setHeader("Content-Type", file.mimeType);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", `inline; filename="${file.filename.replace(/"/g, "")}"`);
    res.send(file.buffer);
  })
);
riderRouter.get(
  "/availability",
  asyncHandler(async (req, res) => {
    const ctx = await requireRiderIdentity(req);
    const loc = await getDb().queryOne("SELECT * FROM rider_latest_location WHERE rider_id = $1 LIMIT 1", [ctx.riderId]);
    res.json({
      riderId: ctx.riderId,
      verificationStatus: ctx.verificationStatus,
      availabilityStatus: ctx.availabilityStatus,
      operationalState: ctx.operationalState,
      locationPermissionGranted: ctx.locationPermissionGranted,
      latestLocation: loc ? {
        riderId: ctx.riderId,
        latitude: toNum(loc.latitude),
        longitude: toNum(loc.longitude),
        accuracyMeters: toNum(loc.accuracy_meters),
        headingDegrees: loc.heading_degrees !== null ? toNum(loc.heading_degrees) : null,
        speedMps: loc.speed_mps !== null ? toNum(loc.speed_mps) : null,
        recordedAt: String(loc.recorded_at),
        receivedAt: String(loc.received_at),
        activeDeliveryId: loc.active_delivery_id
      } : null
    });
  })
);
riderRouter.post(
  "/availability/online",
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const input = riderOnlineSchema.parse(req.body);
    const rider = await setRiderOnline(ctx.riderId, input);
    res.json({ rider });
  })
);
riderRouter.post(
  "/availability/offline",
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const rider = await setRiderOffline(ctx.riderId);
    res.json({ rider });
  })
);
riderRouter.post(
  "/location",
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const input = riderLocationUpdateSchema.parse(req.body);
    const result = await recordRiderLocationUpdate(ctx.riderId, {
      latitude: input.latitude,
      longitude: input.longitude,
      accuracyMeters: input.accuracyMeters,
      headingDegrees: input.headingDegrees ?? null,
      speedMps: input.speedMps ?? null,
      recordedAt: input.recordedAt,
      activeDeliveryId: input.activeDeliveryId ?? null
    });
    res.json(result);
  })
);
riderRouter.get(
  "/jobs",
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    if (isServerlessRuntime()) {
      await runPendingBackgroundJobsThrottled(4e3);
    }
    const [offers, activeDelivery] = await Promise.all([
      listRiderPendingOffers(ctx.riderId),
      getRiderActiveDelivery(ctx.riderId)
    ]);
    const serverTime = (/* @__PURE__ */ new Date()).toISOString();
    if (offers.length > 0 || ctx.availabilityStatus === "ONLINE") {
      emitStructuredLog("info", "dispatch_rider_fetched_jobs", {
        tag: "[DISPATCH]",
        message: `[DISPATCH] Rider queried /jobs`,
        endpoint: "/api/rider/jobs",
        riderId: ctx.riderId,
        userId: ctx.user.id,
        pendingOfferCount: offers.length,
        offerIds: offers.map((o) => o.id),
        hasActiveDelivery: Boolean(activeDelivery)
      });
    }
    res.json({
      serverTime,
      riderId: ctx.riderId,
      availabilityStatus: ctx.availabilityStatus,
      operationalState: ctx.operationalState,
      offers,
      activeDelivery
    });
  })
);
riderRouter.get(
  "/offers",
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    if (isServerlessRuntime()) {
      await runPendingBackgroundJobsThrottled(4e3);
    }
    const offers = await listRiderPendingOffers(ctx.riderId);
    const serverTime = (/* @__PURE__ */ new Date()).toISOString();
    if (offers.length > 0 || ctx.availabilityStatus === "ONLINE") {
      emitStructuredLog("info", "dispatch_rider_polled_offers", {
        tag: "[DISPATCH]",
        message: `[DISPATCH] Rider queried /offers`,
        endpoint: "/api/rider/offers",
        riderId: ctx.riderId,
        userId: ctx.user.id,
        pendingOfferCount: offers.length,
        offerIds: offers.map((o) => o.id)
      });
    }
    res.json({ serverTime, offers });
  })
);
riderRouter.get(
  "/offers/:offerId",
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    if (isServerlessRuntime()) {
      await runPendingBackgroundJobsThrottled(4e3);
    }
    const offers = await listRiderPendingOffers(ctx.riderId);
    const found = offers.find((o) => o.id === String(req.params.offerId));
    if (!found) {
      throw new NotFoundError("Pending delivery offer not found for your rider account.");
    }
    res.json({ offer: found });
  })
);
riderRouter.post(
  "/offers/:offerId/accept",
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const result = await acceptDeliveryOffer(ctx.riderId, String(req.params.offerId));
    const activeDelivery = await getRiderActiveDelivery(ctx.riderId);
    res.json({ ...result, activeDelivery });
  })
);
riderRouter.post(
  "/offers/:offerId/decline",
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const input = riderOfferDeclineSchema.parse(req.body ?? {});
    const result = await declineDeliveryOffer(ctx.riderId, String(req.params.offerId), input.reason);
    res.json(result);
  })
);
riderRouter.get(
  "/delivery/active",
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const activeDelivery = await getRiderActiveDelivery(ctx.riderId);
    res.json({ activeDelivery });
  })
);
riderRouter.post(
  "/delivery/:deliveryId/arrived-pickup",
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const input = riderDeliveryActionSchema.parse(req.body ?? {});
    const result = await confirmArrivedAtPickup(ctx.riderId, String(req.params.deliveryId), {
      latitude: input.latitude,
      longitude: input.longitude
    });
    res.json(result);
  })
);
riderRouter.post(
  "/delivery/:deliveryId/picked-up",
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const input = riderDeliveryActionSchema.parse(req.body ?? {});
    const result = await confirmOrderPickedUp(ctx.riderId, String(req.params.deliveryId), input.proofNote);
    res.json(result);
  })
);
riderRouter.post(
  "/delivery/:deliveryId/arrived-dropoff",
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    await confirmArrivedAtDropoff(ctx.riderId, String(req.params.deliveryId));
    res.json({ ok: true });
  })
);
riderRouter.post(
  "/delivery/:deliveryId/complete",
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const input = riderDeliveryActionSchema.parse(req.body ?? {});
    const result = await completeDelivery(ctx.riderId, String(req.params.deliveryId), input.proofNote);
    res.json(result);
  })
);
riderRouter.post(
  "/delivery/:deliveryId/report-issue",
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const input = riderIssueReportSchema.parse(req.body);
    await reportDeliveryIssue(ctx.riderId, String(req.params.deliveryId), input.issueType, input.details);
    res.json({ ok: true });
  })
);
riderRouter.post(
  "/delivery/:deliveryId/emergency",
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const input = riderEmergencySchema.parse(req.body);
    const result = await reportRiderEmergency(ctx.riderId, ctx.user.id, {
      incidentType: input.incidentType,
      severity: input.severity,
      latitude: input.latitude,
      longitude: input.longitude,
      description: input.description,
      deliveryId: String(req.params.deliveryId)
    });
    res.status(201).json(result);
  })
);
riderRouter.post(
  "/sos",
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const input = riderEmergencySchema.parse(req.body);
    const result = await reportRiderEmergency(ctx.riderId, ctx.user.id, {
      incidentType: input.incidentType,
      severity: input.severity,
      latitude: input.latitude,
      longitude: input.longitude,
      description: input.description,
      deliveryId: input.deliveryId ?? null
    });
    res.status(201).json(result);
  })
);
var routeQuerySchema = z6.object({
  fromLat: z6.coerce.number().min(-90).max(90),
  fromLng: z6.coerce.number().min(-180).max(180),
  toLat: z6.coerce.number().min(-90).max(90),
  toLng: z6.coerce.number().min(-180).max(180)
});
riderRouter.get(
  "/route",
  asyncHandler(async (req, res) => {
    await requireApprovedRider(req);
    const q = routeQuerySchema.parse(req.query);
    const route = await estimateMotorcycleRoute(q.fromLat, q.fromLng, q.toLat, q.toLng);
    res.json({ route });
  })
);
riderRouter.get(
  "/deliveries",
  asyncHandler(async (req, res) => {
    const ctx = await requireRiderIdentity(req);
    const data = await listRiderDeliveriesAndEarnings(ctx.riderId);
    res.json(data);
  })
);
riderRouter.get(
  "/earnings",
  asyncHandler(async (req, res) => {
    const ctx = await requireRiderIdentity(req);
    const data = await listRiderDeliveriesAndEarnings(ctx.riderId);
    res.json({ earnings: data.earnings, completedDeliveries: data.deliveries.filter((d) => d.status === "DELIVERED") });
  })
);

// src/server/app.ts
init_betterAuthBridge();
init_realtimeService();
init_jobScheduler();
init_client();
function isAllowedOrigin(origin, req, configuredOrigins) {
  try {
    const parsedOrigin = new URL(origin);
    if (configuredOrigins.has(parsedOrigin.origin)) {
      return true;
    }
    const requestHost = ((typeof req.headers["x-forwarded-host"] === "string" ? req.headers["x-forwarded-host"].split(",")[0]?.trim() : null) || req.get("host") || "").toLowerCase();
    if (requestHost && parsedOrigin.host.toLowerCase() === requestHost) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}
function createApiApp() {
  const app = express4();
  app.set("trust proxy", 1);
  const allowedOrigins = new Set(getAllowedCorsOrigins());
  app.use(requestLogger);
  app.use((req, res, next) => {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
    if (origin) {
      res.setHeader("Vary", "Origin");
      if (isAllowedOrigin(origin, req, allowedOrigins)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Access-Control-Allow-Credentials", "true");
        res.setHeader(
          "Access-Control-Allow-Headers",
          "Content-Type, Authorization, X-Requested-With, X-Request-Id, X-Correlation-Id, X-Admin-Passcode, X-Filename, X-Upload-Idempotency-Key"
        );
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS");
      } else if (req.method === "OPTIONS") {
        res.status(403).end();
        return;
      }
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });
  const defaultJsonParser = express4.json({
    limit: "1mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString("utf8");
    }
  });
  app.use((req, res, next) => {
    if (req.method === "POST" && req.path === "/api/rider/verification/vehicle-photo") {
      next();
      return;
    }
    defaultJsonParser(req, res, next);
  });
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    next();
  });
  app.use("/api", attachOptionalAuth);
  mountBetterAuthBridge(app);
  app.use("/", seoRouter);
  app.use("/api/auth", authRouter);
  app.use("/api", publicRouter);
  app.use("/api/enquiries", enquiryRouter);
  app.use("/api/orders", orderRouter);
  app.use("/api/payments", paymentRouter);
  app.use("/api/merchant", merchantRouter);
  app.use("/api/admin", adminRouter);
  app.use("/api/rider", riderRouter);
  app.use("/api/purchase-intents", purchaseIntentRouter);
  app.use("/api/ussd", ussdRouter);
  app.get(
    "/api/cron/dispatch-tick",
    asyncHandler(async (req, res) => {
      const cronSecret = process.env.CRON_SECRET?.trim() || "";
      const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization.trim() : "";
      const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      let hasValidCronSecret = false;
      if (cronSecret && bearerToken) {
        const expected = Buffer.from(cronSecret, "utf8");
        const provided = Buffer.from(bearerToken, "utf8");
        hasValidCronSecret = expected.length === provided.length && crypto29.timingSafeEqual(expected, provided);
      }
      if (!hasValidCronSecret) {
        if (req.authUser) {
          if (req.authUser.role !== "ADMIN") {
            throw new ForbiddenError("Admin role or valid CRON_SECRET required.");
          }
        } else {
          throw new UnauthorizedError("Valid CRON_SECRET bearer token or ADMIN session is required.");
        }
      }
      const summary = await runPendingBackgroundJobs();
      res.json({
        ok: true,
        ...summary,
        executedAt: (/* @__PURE__ */ new Date()).toISOString()
      });
    })
  );
  app.get(
    "/api/realtime/stream",
    requireAuth,
    asyncHandler(async (req, res) => {
      const user = req.authUser;
      const rawChannels = typeof req.query.channels === "string" ? req.query.channels : typeof req.query.channel === "string" ? req.query.channel : "";
      const requested = rawChannels.split(",").map((c) => c.trim()).filter(Boolean);
      if (requested.length === 0) {
        if (user.role === "ADMIN") requested.push("ops:dispatch");
        else if (user.role === "RIDER") {
          const r = await getDb().queryOne(
            "SELECT id FROM rider_profiles WHERE user_id = $1 LIMIT 1",
            [user.id]
          );
          if (r) requested.push(`rider:${r.id}`);
        }
      }
      const authorized = /* @__PURE__ */ new Set();
      for (const ch of requested) {
        if (await canSubscribeToChannel(user, ch)) {
          authorized.add(ch);
        }
      }
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      if (isServerlessRuntime()) {
        res.flushHeaders?.();
        res.write(
          `event: connected
data: ${JSON.stringify({
            mode: "serverless_poll",
            pollIntervalMs: 4e3,
            subscribedChannels: Array.from(authorized)
          })}

`
        );
        res.end();
        return;
      }
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders?.();
      const unregister = registerSseClient({
        id: `${user.id}:${Date.now()}`,
        channels: authorized,
        res
      });
      res.write(
        `event: connected
data: ${JSON.stringify({
          mode: "sse",
          subscribedChannels: Array.from(authorized)
        })}

`
      );
      const keepalive = setInterval(() => {
        try {
          res.write(": ping\n\n");
        } catch {
          clearInterval(keepalive);
          unregister();
        }
      }, 25e3);
      req.on("close", () => {
        clearInterval(keepalive);
        unregister();
      });
    })
  );
  app.get(
    "/api/verification-photos/:id",
    requireAuth,
    asyncHandler(async (req, res) => {
      const file = await getAuthorizedVerificationPhoto(req.authUser, String(req.params.id));
      res.setHeader("Content-Type", file.mimeType);
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Disposition", `inline; filename="${file.filename.replace(/"/g, "")}"`);
      res.send(file.buffer);
    })
  );
  app.get("/manifest.webmanifest", (_req, res) => {
    const candidates = [
      path3.resolve(process.cwd(), "public/manifest.webmanifest"),
      path3.resolve(process.cwd(), "dist/manifest.webmanifest")
    ];
    for (const filePath of candidates) {
      if (fs.existsSync(filePath)) {
        res.sendFile(filePath);
        return;
      }
    }
    res.type("application/manifest+json").json({
      name: "N\xEDt\xF2s\xED \u2014 Osogbo Delivery & Emergency Dispatch",
      short_name: "N\xEDt\xF2s\xED Ops",
      start_url: "/",
      display: "standalone",
      background_color: "#EDE9DF",
      theme_color: "#B86B49",
      icons: [
        {
          src: "/favicon.svg",
          sizes: "any",
          type: "image/svg+xml"
        }
      ]
    });
  });
  app.use(errorHandler);
  return app;
}

// src/server/vercelHandler.ts
var config = {
  api: {
    bodyParser: false
  }
};
var StageError = class extends Error {
  constructor(stage, causeErr) {
    super(causeErr instanceof Error ? causeErr.message : String(causeErr));
    this.stage = stage;
    this.causeErr = causeErr;
  }
};
var appPromise = null;
async function initializeServerlessApp() {
  const startedAt = Date.now();
  const demoConfig = getDemoDataConfig();
  const env = getAppEnvironment();
  const autoMigrateOnBoot = process.env.NITOSI_AUTO_MIGRATE_ON_BOOT === "true";
  emitStructuredLog("info", "vercel_cold_start_start", {
    environment: env,
    demoDataEnabled: demoConfig.enabled,
    autoMigrateOnBoot,
    hasDatabaseUrl: Boolean(process.env.DATABASE_URL?.trim()),
    hasDirectDatabaseUrl: Boolean(process.env.DIRECT_DATABASE_URL?.trim()),
    hasSessionSecret: Boolean(process.env.SESSION_SECRET?.trim())
  });
  try {
    validateServerEnv({
      requireDatabase: isProductionLikeRuntime() || Boolean(process.env.DATABASE_URL?.trim())
    });
  } catch (err) {
    throw new StageError("env_validation", err);
  }
  if (autoMigrateOnBoot) {
    try {
      await runMigrations();
    } catch (err) {
      throw new StageError("migrations", err);
    }
    try {
      await ensureOptionalPostGisSpatialIndex();
    } catch (err) {
      throw new StageError("postgis_check", err);
    }
  } else {
    try {
      const readiness = await verifyDatabaseSchemaReady();
      if (!readiness.ready) {
        throw new SchemaNotReadyError(readiness);
      }
      await isPostGisEnabled();
    } catch (err) {
      throw new StageError("schema_readiness", err);
    }
  }
  let app;
  try {
    logGoogleOAuthStartupDiagnostics();
    app = createApiApp();
  } catch (err) {
    throw new StageError("app_init", err);
  }
  emitStructuredLog("info", "vercel_cold_start_ready", {
    environment: env,
    demoDataEnabled: demoConfig.enabled,
    durationMs: Date.now() - startedAt
  });
  return app;
}
function resetVercelAppCacheForTest() {
  appPromise = null;
}
async function getInitializedApp() {
  if (!appPromise) {
    appPromise = initializeServerlessApp().catch((err) => {
      appPromise = null;
      throw err;
    });
  }
  return appPromise;
}
function dispatchExpressRequest(app, req, res) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      res.removeListener("finish", finish);
      res.removeListener("close", finish);
      res.removeListener("error", onError);
      resolve();
    };
    const onError = (err) => {
      if (settled) return;
      settled = true;
      res.removeListener("finish", finish);
      res.removeListener("close", finish);
      res.removeListener("error", onError);
      reject(err);
    };
    res.once("finish", finish);
    res.once("close", finish);
    res.once("error", onError);
    try {
      app(req, res, (err) => {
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
function sendJsonResponse(res, statusCode, payload) {
  const maybeExpressRes = res;
  if (typeof maybeExpressRes.status === "function" && typeof maybeExpressRes.json === "function") {
    maybeExpressRes.status(statusCode).json(payload);
    return;
  }
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(payload));
}
async function handler(req, res) {
  const startedAt = Date.now();
  const requestId = getRequestId(req);
  if (!res.headersSent) {
    res.setHeader("X-Request-Id", requestId);
  }
  try {
    const app = await getInitializedApp();
    try {
      await dispatchExpressRequest(app, req, res);
    } catch (dispatchErr) {
      throw new StageError("request_dispatch", dispatchErr);
    }
  } catch (caught) {
    const stage = caught instanceof StageError ? caught.stage : "request_dispatch";
    const rootErr = caught instanceof StageError ? caught.causeErr : caught;
    const isConfigErr = rootErr instanceof EnvConfigurationError;
    const isSchemaErr = rootErr instanceof SchemaNotReadyError;
    const isDbErr = isDatabaseConnectivityError(rootErr);
    const reasonCode = extractSafeErrorCode(rootErr) ?? (isSchemaErr ? rootErr.report.failedMigrations[0]?.code : void 0);
    const migrationId = rootErr instanceof MigrationExecutionError ? rootErr.migrationId : isSchemaErr ? rootErr.report.failedMigrations[0]?.id ?? rootErr.report.pendingMigrations[0] : void 0;
    const schemaHint = extractSafeSchemaErrorHint(rootErr) ?? (isSchemaErr ? rootErr.report.failedMigrations[0]?.message ?? (rootErr.report.missingSchemaObjects.length > 0 ? `Missing schema objects: ${rootErr.report.missingSchemaObjects.slice(0, 5).join(", ")}` : void 0) : void 0);
    const statusCode = isDbErr || isSchemaErr ? 503 : 500;
    const errorCode = isConfigErr ? rootErr.code : isSchemaErr ? rootErr.code : isDbErr ? "DATABASE_UNAVAILABLE" : "INTERNAL_SERVER_ERROR";
    emitStructuredLog("error", "vercel_handler_failed", {
      requestId,
      stage,
      route: req.url,
      method: req.method,
      errorCategory: errorCode,
      reasonCode,
      ...migrationId ? { migrationId } : {},
      ...schemaHint ? { schemaHint } : {},
      ...isSchemaErr ? {
        pendingMigrations: rootErr.report.pendingMigrations,
        failedMigrations: rootErr.report.failedMigrations.map((f) => f.id),
        missingSchemaObjects: rootErr.report.missingSchemaObjects
      } : {},
      durationMs: Date.now() - startedAt,
      message: rootErr instanceof Error ? rootErr.message : String(rootErr)
    });
    if (!res.headersSent) {
      sendJsonResponse(res, statusCode, {
        error: {
          code: errorCode,
          stage,
          ...reasonCode ? { reasonCode } : {},
          ...migrationId ? { migrationId } : {},
          ...schemaHint ? { schemaHint } : {},
          ...isSchemaErr ? {
            pendingMigrations: rootErr.report.pendingMigrations,
            failedMigrations: rootErr.report.failedMigrations,
            missingSchemaObjects: rootErr.report.missingSchemaObjects
          } : {},
          message: isConfigErr || isSchemaErr ? rootErr.message : isDbErr ? "Database temporarily unavailable. Please try again shortly." : `Service temporarily unavailable during ${stage}${reasonCode ? ` (${reasonCode})` : ""}. Please try again.`,
          requestId
        }
      });
    }
  }
}
export {
  config,
  handler as default,
  resetVercelAppCacheForTest
};
