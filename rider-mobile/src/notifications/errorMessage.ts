const INTERNAL_ERROR_PATTERNS = [
  /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN/i,
  /SQLSTATE|POSTGRES|SELECT\s+.+\s+FROM|INSERT\s+INTO|UPDATE\s+.+\s+SET|DELETE\s+FROM/i,
  /violates\s+(?:foreign\s+key|unique|not-null)\s+constraint/i,
  /syntaxError|typeError|referenceError|stack:\s*at\s+/i,
  /\bat\s+[A-Za-z0-9_$.]+\s*\([^)]+:\d+:\d+\)/,
  /bearer\s+[A-Za-z0-9._-]+/i,
  /<!doctype\s+html|<html[\s>]/i,
];

function extractRawErrorText(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    if (typeof record.error === 'string' && record.error.trim()) return record.error;
    if (typeof record.message === 'string' && record.message.trim()) return record.message;
    if (typeof record.detail === 'string' && record.detail.trim()) return record.detail;
  }
  return '';
}

/**
 * Normalizes arbitrary thrown errors into concise, rider-friendly sentences
 * without leaking SQL internals, stack traces, bearer tokens, or raw HTML.
 */
export function toSafeToastErrorMessage(
  error: unknown,
  fallback = 'Something went wrong. Please try again.',
): string {
  const raw = extractRawErrorText(error).replace(/\s+/g, ' ').trim();
  if (!raw) return fallback;

  if (/network request failed|failed to fetch|networkerror/i.test(raw)) {
    return 'Unable to reach Nítòsí servers. Check your connection and try again.';
  }
  if (/timeout|timed out|abort/i.test(raw)) {
    return 'Request timed out. Check your mobile signal and try again.';
  }

  for (const pattern of INTERNAL_ERROR_PATTERNS) {
    if (pattern.test(raw)) {
      return fallback;
    }
  }

  // Strip embedded stack trace tails if any remained on the same line
  const cleaned = raw.replace(/\s+at\s+\S+\s*\(.*?\).*$/g, '').trim();
  if (!cleaned || cleaned.length > 220) {
    return cleaned ? `${cleaned.slice(0, 217).trimEnd()}...` : fallback;
  }
  return cleaned;
}

/**
 * Checks whether an HTTP-200 resolved payload actually represents a domain/application error
 * (e.g. `{ ok: false, error: '...' }` or `{ success: false }`).
 */
export function detectAppLevelError(result: unknown): Error | null {
  if (!result || typeof result !== 'object') return null;
  const record = result as Record<string, unknown>;
  if (record.ok === false || record.success === false) {
    const message =
      (typeof record.error === 'string' && record.error.trim()) ||
      (typeof record.message === 'string' && record.message.trim()) ||
      'Request could not be completed.';
    return new Error(message);
  }
  return null;
}
