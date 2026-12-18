import crypto from 'node:crypto';
import { AppError } from '../middleware/errorHandler';

export type AppEnvironment = 'production' | 'preview' | 'development' | 'test';

const DEV_TEST_FALLBACK_SESSION_SECRET = crypto
  .createHash('sha256')
  .update('nitosi-local-dev-and-test-session-secret-v1')
  .digest('hex');

const KNOWN_PLACEHOLDERS = new Set([
  'my_session_secret',
  'changeme',
  'secret',
  'replace_me',
  'replace-with-session-secret',
  'dev-secret',
  'test-secret',
  'my_gemini_api_key',
  'my_app_url',
]);

export class EnvConfigurationError extends AppError {
  readonly missingOrInvalidKeys: string[];

  constructor(message: string, keys: string[] = []) {
    super(500, 'SERVER_CONFIGURATION_ERROR', message);
    this.missingOrInvalidKeys = keys;
  }
}

export function getAppEnvironment(): AppEnvironment {
  if (process.env.VITEST || process.env.NODE_ENV === 'test') {
    return 'test';
  }
  const vercelEnv = process.env.VERCEL_ENV?.trim().toLowerCase();
  if (vercelEnv === 'production') {
    return 'production';
  }
  if (vercelEnv === 'preview') {
    return 'preview';
  }
  if (process.env.NODE_ENV?.trim().toLowerCase() === 'production') {
    return 'production';
  }
  return 'development';
}

export function isProductionLikeRuntime(): boolean {
  const env = getAppEnvironment();
  return env === 'production' || env === 'preview';
}

export function isStrictProductionRuntime(): boolean {
  return getAppEnvironment() === 'production';
}

function isPlaceholder(value: string): boolean {
  return KNOWN_PLACEHOLDERS.has(value.trim().toLowerCase());
}

function sanitizeEnvScalar(raw: string | undefined): string {
  let value = (raw ?? '').trim();
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    value = value.slice(1, -1).trim();
  }
  return value;
}

export function sanitizePostgresUrlInput(rawUrl: string | undefined): string {
  let value = sanitizeEnvScalar(rawUrl);
  // Handle accidental copy-paste of .env assignment lines such as
  // `DATABASE_URL="postgresql://..."` or `DIRECT_URL="postgresql://..."`
  const keyPrefixMatch = value.match(/^[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.+)$/);
  if (keyPrefixMatch) {
    value = sanitizeEnvScalar(keyPrefixMatch[1]);
  }
  return value;
}

export function sanitizeGatewaySecret(rawSecret: string | undefined): string {
  const normalized = (rawSecret ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ');
  let value = sanitizeEnvScalar(normalized);
  value = value.replace(/^export\s+/i, '').trim();
  const envAssignMatch = value.match(/^[A-Z][A-Z0-9_]{2,}\s*=\s*(.+)$/);
  if (envAssignMatch) {
    value = sanitizeEnvScalar(envAssignMatch[1]);
  }
  value = value.replace(/^Bearer\s+/i, '').trim();
  value = value.replace(/^(?:\\r|\\n)+|(?:\\r|\\n)+$/g, '').trim();
  value = sanitizeEnvScalar(value);
  return value;
}

export type GatewayCredentialIssue =
  | 'OK'
  | 'MISSING'
  | 'PLACEHOLDER'
  | 'CONTAINS_WHITESPACE'
  | 'PUBLIC_KEY_USED'
  | 'WRONG_PROVIDER_KEY'
  | 'INVALID_PREFIX';

export interface GatewayCredentialInspection {
  provider: 'FLUTTERWAVE' | 'PAYSTACK';
  configured: boolean;
  validFormat: boolean;
  issue: GatewayCredentialIssue;
  prefixClassification: string;
  keyLength: number;
  key: string | null;
}

function classifyKeyPrefix(provider: 'FLUTTERWAVE' | 'PAYSTACK', value: string): string {
  if (!value) return 'none';
  if (/^sk_live_/i.test(value)) return 'sk_live_***';
  if (/^sk_test_/i.test(value)) return 'sk_test_***';
  if (/^pk_live_/i.test(value)) return 'pk_live_***';
  if (/^pk_test_/i.test(value)) return 'pk_test_***';
  if (/^FLWSECK_TEST/i.test(value)) return 'FLWSECK_TEST***';
  if (/^FLWSECK-/i.test(value)) return 'FLWSECK-***';
  if (/^FLWPUBK/i.test(value)) return 'FLWPUBK***';
  return `${provider.toLowerCase()}_unrecognized(len=${value.length})`;
}

export function inspectGatewayCredential(
  provider: 'FLUTTERWAVE' | 'PAYSTACK',
  rawOverride?: string,
): GatewayCredentialInspection {
  const raw =
    rawOverride !== undefined
      ? rawOverride
      : provider === 'PAYSTACK'
        ? process.env.PAYSTACK_SECRET_KEY
        : process.env.FLW_SECRET_KEY;

  const clean = sanitizeGatewaySecret(raw);
  if (!clean) {
    return {
      provider,
      configured: false,
      validFormat: false,
      issue: 'MISSING',
      prefixClassification: 'none',
      keyLength: 0,
      key: null,
    };
  }

  const prefixClassification = classifyKeyPrefix(provider, clean);
  const keyLength = clean.length;

  if (isPlaceholder(clean)) {
    return {
      provider,
      configured: true,
      validFormat: false,
      issue: 'PLACEHOLDER',
      prefixClassification,
      keyLength,
      key: null,
    };
  }

  if (/\s/.test(clean)) {
    return {
      provider,
      configured: true,
      validFormat: false,
      issue: 'CONTAINS_WHITESPACE',
      prefixClassification,
      keyLength,
      key: null,
    };
  }

  if (
    (provider === 'PAYSTACK' && /^pk_(live|test)_/i.test(clean)) ||
    (provider === 'FLUTTERWAVE' && /^FLWPUBK/i.test(clean))
  ) {
    return {
      provider,
      configured: true,
      validFormat: false,
      issue: 'PUBLIC_KEY_USED',
      prefixClassification,
      keyLength,
      key: null,
    };
  }

  if (
    (provider === 'PAYSTACK' && /^FLW(SECK|PUBK)/i.test(clean)) ||
    (provider === 'FLUTTERWAVE' && /^(sk|pk)_(live|test)_/i.test(clean))
  ) {
    return {
      provider,
      configured: true,
      validFormat: false,
      issue: 'WRONG_PROVIDER_KEY',
      prefixClassification,
      keyLength,
      key: null,
    };
  }

  if (
    (provider === 'PAYSTACK' && !/^sk_(live|test)_/i.test(clean)) ||
    (provider === 'FLUTTERWAVE' && !/^FLWSECK/i.test(clean))
  ) {
    return {
      provider,
      configured: true,
      validFormat: false,
      issue: 'INVALID_PREFIX',
      prefixClassification,
      keyLength,
      key: null,
    };
  }

  return {
    provider,
    configured: true,
    validFormat: true,
    issue: 'OK',
    prefixClassification,
    keyLength,
    key: clean,
  };
}

export function validateSessionSecretValue(secret: string | undefined, strict: boolean): string | null {
  const trimmed = sanitizeEnvScalar(secret);
  if (!trimmed) {
    if (strict) {
      throw new EnvConfigurationError(
        'Missing SESSION_SECRET environment variable. Generate a strong secret (e.g. `openssl rand -hex 32`) and set it in Vercel before starting the application.',
        ['SESSION_SECRET'],
      );
    }
    return null;
  }

  if (isPlaceholder(trimmed)) {
    throw new EnvConfigurationError(
      'Invalid SESSION_SECRET configuration: placeholder values are not permitted.',
      ['SESSION_SECRET'],
    );
  }

  if (strict && trimmed.length < 32) {
    throw new EnvConfigurationError(
      'Invalid SESSION_SECRET configuration: must be at least 32 characters long in production/preview environments.',
      ['SESSION_SECRET'],
    );
  }

  return trimmed;
}

export function getRequiredSessionSecret(): string {
  const strict = isProductionLikeRuntime();
  const configured = validateSessionSecretValue(process.env.SESSION_SECRET, strict);
  if (configured) {
    return configured;
  }
  // Only reachable in local development or Vitest test suites when SESSION_SECRET is omitted.
  return DEV_TEST_FALLBACK_SESSION_SECRET;
}

export interface DatabaseConnectionConfig {
  connectionString: string;
  directConnectionString?: string;
  ssl: boolean | { rejectUnauthorized: boolean };
  maxPoolSize: number;
  idleTimeoutMillis: number;
  connectionTimeoutMillis: number;
}

function isLocalhostPostgresUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
  } catch {
    return false;
  }
}

export function validatePostgresUrl(rawUrl: string | undefined, varName: string): string {
  const trimmed = sanitizePostgresUrlInput(rawUrl);
  if (!trimmed) {
    throw new EnvConfigurationError(
      `Missing ${varName} environment variable. Provide a Supabase PostgreSQL connection string (postgresql://...).`,
      [varName],
    );
  }
  if (/sqlite|\.sqlite|file:/i.test(trimmed)) {
    throw new EnvConfigurationError(
      `Invalid ${varName} configuration: SQLite connection strings are not permitted in PostgreSQL runtime.`,
      [varName],
    );
  }
  if (!/^postgres(ql)?:\/\//i.test(trimmed)) {
    throw new EnvConfigurationError(
      `Invalid ${varName} configuration: connection URL must begin with postgres:// or postgresql://.`,
      [varName],
    );
  }
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname) {
      throw new Error('Missing database host');
    }
  } catch {
    throw new EnvConfigurationError(`Invalid ${varName} configuration: malformed PostgreSQL URL.`, [varName]);
  }
  return trimmed;
}

export function isServerlessRuntime(): boolean {
  return Boolean(process.env.VERCEL || process.env.VERCEL_ENV || process.env.AWS_LAMBDA_FUNCTION_NAME);
}

export function getDatabaseConnectionConfig(overrideUrl?: string): DatabaseConnectionConfig {
  const connectionString = validatePostgresUrl(
    overrideUrl ?? process.env.DATABASE_URL,
    overrideUrl ? 'DATABASE_URL' : 'DATABASE_URL',
  );
  const directRaw = process.env.DIRECT_DATABASE_URL?.trim();
  const directConnectionString = directRaw ? validatePostgresUrl(directRaw, 'DIRECT_DATABASE_URL') : undefined;

  const isLocal = isLocalhostPostgresUrl(connectionString);
  const sslModeParam = (() => {
    try {
      return new URL(connectionString).searchParams.get('sslmode')?.toLowerCase() || '';
    } catch {
      return '';
    }
  })();

  let ssl: boolean | { rejectUnauthorized: boolean } = false;
  if (sslModeParam === 'disable') {
    ssl = false;
  } else if (!isLocal || sslModeParam === 'require' || sslModeParam === 'verify-full' || sslModeParam === 'no-verify') {
    // Supabase Supavisor / direct PG uses SSL; rejectUnauthorized defaults to false unless CA verification is explicitly configured
    // via NODE_EXTRA_CA_CERTS or PGSSLROOTCERT, avoiding TLS breakage on Supabase pooled hosts inside Vercel lambdas.
    const strictVerify = process.env.PGSSL_REJECT_UNAUTHORIZED === 'true' || sslModeParam === 'verify-full';
    ssl = { rejectUnauthorized: strictVerify };
  }

  const isServerless = isServerlessRuntime();
  return {
    connectionString,
    directConnectionString,
    ssl,
    maxPoolSize: isServerless ? 5 : 10,
    idleTimeoutMillis: isServerless ? 10_000 : 30_000,
    connectionTimeoutMillis: 8_000,
  };
}

export const CANONICAL_PRODUCTION_ORIGIN = 'https://rider.nitosi.ng';
export const CANONICAL_PRODUCTION_HOST = 'rider.nitosi.ng';

function isVercelDomainHost(hostname: string): boolean {
  return hostname.trim().toLowerCase().endsWith('.vercel.app');
}

function parseHttpOrigin(raw: string | undefined): { origin: string; hostname: string } | null {
  const clean = sanitizeEnvScalar(raw);
  if (!clean || isPlaceholder(clean)) return null;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return { origin: parsed.origin, hostname: parsed.hostname.toLowerCase() };
  } catch {
    return null;
  }
}

export function getAppBaseUrl(): string | null {
  const env = getAppEnvironment();
  const appOrigin = parseHttpOrigin(process.env.APP_URL);
  const betterAuthOrigin = parseHttpOrigin(process.env.BETTER_AUTH_URL);

  if (env === 'production') {
    if (appOrigin && !isVercelDomainHost(appOrigin.hostname)) {
      return appOrigin.origin;
    }
    if (betterAuthOrigin && !isVercelDomainHost(betterAuthOrigin.hostname)) {
      return betterAuthOrigin.origin;
    }
    const prodVercelHost = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
    if (prodVercelHost) {
      const candidate = parseHttpOrigin(
        /^https?:\/\//i.test(prodVercelHost) ? prodVercelHost : `https://${prodVercelHost}`,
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
    return 'http://localhost:3000';
  }
  return null;
}

export function resolveBetterAuthBaseUrl(): string {
  const env = getAppEnvironment();
  const betterAuthOrigin = parseHttpOrigin(process.env.BETTER_AUTH_URL);
  if (betterAuthOrigin && (env !== 'production' || !isVercelDomainHost(betterAuthOrigin.hostname))) {
    return betterAuthOrigin.origin;
  }
  return getAppBaseUrl() || 'http://localhost:3000';
}

export function getOtpPepper(): string {
  const configured = sanitizeEnvScalar(process.env.OTP_PEPPER);
  if (configured && !isPlaceholder(configured)) {
    return configured;
  }
  return crypto
    .createHmac('sha256', getRequiredSessionSecret())
    .update('nitosi-email-otp-pepper-v1')
    .digest('hex');
}

export function getResendConfig(): {
  apiKey: string | null;
  fromEmail: string;
  configured: boolean;
} {
  const apiKey = sanitizeGatewaySecret(process.env.RESEND_API_KEY);
  const fromEmail = sanitizeEnvScalar(process.env.RESEND_FROM_EMAIL) || 'Nítòsí <no-reply@nitosi.ng>';
  return {
    apiKey: apiKey && !isPlaceholder(apiKey) ? apiKey : null,
    fromEmail,
    configured: Boolean(apiKey && !isPlaceholder(apiKey)),
  };
}

export function isTrustedOriginHost(host: string): boolean {
  const raw = host.trim().toLowerCase();
  if (!raw) return false;
  let hostname = raw;
  try {
    hostname = new URL(`http://${raw}`).hostname.toLowerCase();
  } catch {
    hostname = raw.split(':')[0]?.toLowerCase() || '';
  }
  if (!hostname || hostname === '0.0.0.0') return false;

  if (hostname === CANONICAL_PRODUCTION_HOST) {
    return true;
  }

  const env = getAppEnvironment();
  const allowVercelHosts = env !== 'production';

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
    for (const part of rawCors.split(',')) {
      const parsed = parseHttpOrigin(part);
      if (parsed && parsed.hostname === hostname && (allowVercelHosts || !isVercelDomainHost(hostname))) {
        return true;
      }
    }
  }

  // Cloud Run / preview / local dev hosts
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '10.0.2.2') {
    return env !== 'production';
  }
  if (hostname.endsWith('.run.app')) {
    return !process.env.VERCEL_ENV || env !== 'production';
  }

  if (allowVercelHosts) {
    if (hostname.endsWith('.vercel.app')) {
      return true;
    }
    const vercelHosts = [
      process.env.VERCEL_URL?.trim(),
      process.env.VERCEL_BRANCH_URL?.trim(),
      process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim(),
    ].filter(Boolean) as string[];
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

export function getAllowedCorsOrigins(): string[] {
  const origins = new Set<string>();
  const strictProd = isStrictProductionRuntime();

  const rawList = process.env.ALLOWED_CORS_ORIGINS?.trim();
  if (rawList) {
    for (const part of rawList.split(',')) {
      const candidate = part.trim().replace(/\/+$/, '');
      if (candidate && candidate !== '*') {
        try {
          origins.add(new URL(candidate).origin);
        } catch {
          throw new EnvConfigurationError(
            `Invalid ALLOWED_CORS_ORIGINS entry (${candidate}). Must be a valid URL origin without wildcards.`,
            ['ALLOWED_CORS_ORIGINS'],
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
      // Handled when APP_URL is validated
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
          // Ignore invalid platform var
        }
      }
    }
  } else {
    if (process.env.VERCEL_URL?.trim()) {
      try {
        origins.add(new URL(`https://${process.env.VERCEL_URL.trim()}`).origin);
      } catch {
        // Ignore invalid platform var
      }
    }
    if (process.env.VERCEL_BRANCH_URL?.trim()) {
      try {
        origins.add(new URL(`https://${process.env.VERCEL_BRANCH_URL.trim()}`).origin);
      } catch {
        // Ignore
      }
    }
    if (process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim()) {
      try {
        origins.add(new URL(`https://${process.env.VERCEL_PROJECT_PRODUCTION_URL.trim()}`).origin);
      } catch {
        // Ignore
      }
    }
  }

  if (!isProductionLikeRuntime()) {
    origins.add('http://localhost:3000');
    origins.add('http://127.0.0.1:3000');
    origins.add('http://localhost:5173');
  }

  return Array.from(origins);
}

export interface ServerEnvValidationResult {
  environment: AppEnvironment;
  hasDatabaseUrl: boolean;
  hasGoogleOAuth: boolean;
  appBaseUrl: string | null;
  allowedOrigins: string[];
}

export function validateServerEnv(options?: { requireDatabase?: boolean }): ServerEnvValidationResult {
  const environment = getAppEnvironment();
  const isProdOrPreview = environment === 'production' || environment === 'preview';
  const requireDb = options?.requireDatabase ?? isProdOrPreview;

  // 1. Validate SESSION_SECRET (strictly mandatory in Vercel Preview & Production)
  validateSessionSecretValue(process.env.SESSION_SECRET, isProdOrPreview);

  // 2. Validate DATABASE_URL (strictly mandatory in Vercel Preview & Production, or when explicitly required)
  let hasDatabaseUrl = Boolean(sanitizePostgresUrlInput(process.env.DATABASE_URL));
  if (requireDb || hasDatabaseUrl) {
    const cleanDbUrl = validatePostgresUrl(process.env.DATABASE_URL, 'DATABASE_URL');
    process.env.DATABASE_URL = cleanDbUrl;
    hasDatabaseUrl = true;
  }
  if (process.env.DIRECT_DATABASE_URL?.trim()) {
    const cleanDirectUrl = validatePostgresUrl(process.env.DIRECT_DATABASE_URL, 'DIRECT_DATABASE_URL');
    process.env.DIRECT_DATABASE_URL = cleanDirectUrl;
  }

  // 3. Validate APP_URL and BETTER_AUTH_URL if explicitly provided
  for (const [envKey, rawVal] of [
    ['APP_URL', sanitizeEnvScalar(process.env.APP_URL)],
    ['BETTER_AUTH_URL', sanitizeEnvScalar(process.env.BETTER_AUTH_URL)],
  ] as const) {
    if (rawVal && !isPlaceholder(rawVal)) {
      try {
        const parsed = new URL(rawVal);
        if (environment === 'production' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
          throw new EnvConfigurationError(
            `Invalid ${envKey} configuration: localhost URLs are not allowed in production.`,
            [envKey],
          );
        }
        if (environment === 'production' && isVercelDomainHost(parsed.hostname)) {
          console.warn(
            `[Nitosi Config] ${envKey} is still set to legacy Vercel host (${parsed.hostname}) in production; using canonical ${CANONICAL_PRODUCTION_ORIGIN} instead. Update ${envKey}=${CANONICAL_PRODUCTION_ORIGIN} in Vercel.`,
          );
        }
      } catch (err) {
        if (err instanceof EnvConfigurationError) throw err;
        throw new EnvConfigurationError(`Invalid ${envKey} configuration: must be a valid http(s) URL.`, [envKey]);
      }
    }
  }

  // 4. Validate Google OAuth pairing and callback URI
  const googleClientId = sanitizeEnvScalar(process.env.GOOGLE_CLIENT_ID);
  const googleClientSecret = sanitizeEnvScalar(process.env.GOOGLE_CLIENT_SECRET);
  const googleRedirectUri = sanitizeEnvScalar(process.env.GOOGLE_REDIRECT_URI);
  if ((googleClientId && !googleClientSecret) || (!googleClientId && googleClientSecret)) {
    throw new EnvConfigurationError(
      'Incomplete Google OAuth configuration: both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set together.',
      ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
    );
  }
  if (googleRedirectUri) {
    try {
      const parsed = new URL(googleRedirectUri);
      if (environment === 'production' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
        throw new EnvConfigurationError(
          'Invalid GOOGLE_REDIRECT_URI configuration: localhost redirect URI is not allowed in production.',
          ['GOOGLE_REDIRECT_URI'],
        );
      }
      if (environment === 'production' && parsed.protocol !== 'https:') {
        throw new EnvConfigurationError(
          'Invalid GOOGLE_REDIRECT_URI configuration: HTTPS is required in production.',
          ['GOOGLE_REDIRECT_URI'],
        );
      }
      if (environment === 'production' && isVercelDomainHost(parsed.hostname)) {
        console.warn(
          `[Nitosi Config] GOOGLE_REDIRECT_URI is still set to legacy Vercel host (${parsed.hostname}) in production; using ${CANONICAL_PRODUCTION_ORIGIN}/api/auth/google/callback instead. Update or remove GOOGLE_REDIRECT_URI in Vercel.`,
        );
      }
    } catch (err) {
      if (err instanceof EnvConfigurationError) throw err;
      throw new EnvConfigurationError('Invalid GOOGLE_REDIRECT_URI configuration: malformed URL.', ['GOOGLE_REDIRECT_URI']);
    }
  }

  const allowedOrigins = getAllowedCorsOrigins();

  return {
    environment,
    hasDatabaseUrl,
    hasGoogleOAuth: Boolean(googleClientId && googleClientSecret),
    appBaseUrl: getAppBaseUrl(),
    allowedOrigins,
  };
}
