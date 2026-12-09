export interface ParsedApiError {
  code: string;
  message: string;
  requestId?: string;
}

/**
 * Normalizes both `{ error: { code, message, requestId } }` (server errorHandler format)
 * and legacy `{ error: string }` payloads into a safe plain-text error description.
 */
export function parseApiError(payload: unknown, fallbackMessage: string): ParsedApiError {
  if (!payload || typeof payload !== 'object') {
    return { code: 'REQUEST_FAILED', message: fallbackMessage };
  }

  const record = payload as Record<string, unknown>;
  const errField = record.error;

  if (typeof errField === 'string' && errField.trim()) {
    return {
      code: typeof record.code === 'string' ? record.code : 'REQUEST_FAILED',
      message: errField.trim(),
    };
  }

  if (errField && typeof errField === 'object') {
    const errObj = errField as Record<string, unknown>;
    const msg =
      typeof errObj.message === 'string' && errObj.message.trim()
        ? errObj.message.trim()
        : fallbackMessage;
    const requestId =
      typeof errObj.requestId === 'string' && errObj.requestId.trim()
        ? errObj.requestId.trim()
        : undefined;
    const code =
      typeof errObj.code === 'string' && errObj.code.trim()
        ? errObj.code.trim()
        : 'REQUEST_FAILED';

    return {
      code,
      message: requestId ? `${msg} (Ref: ${requestId})` : msg,
      requestId,
    };
  }

  if (typeof record.message === 'string' && record.message.trim()) {
    return {
      code: typeof record.code === 'string' ? record.code : 'REQUEST_FAILED',
      message: record.message.trim(),
    };
  }

  return { code: 'REQUEST_FAILED', message: fallbackMessage };
}

export function extractApiErrorMessage(payload: unknown, fallbackMessage: string): string {
  return parseApiError(payload, fallbackMessage).message;
}
