import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system';
import * as SecureStore from 'expo-secure-store';
import { API_BASE_URL, clearStoredRiderToken, getStoredRiderToken, setStoredRiderToken } from './authClient';
import { logMobileDiagnostic } from './diagnostics';
import type {
  ActiveDelivery,
  DeliveryOffer,
  EmergencyIncidentType,
  RiderDeliveryHistoryItem,
  RiderDocument,
  RiderProfile,
  RiderRealtimeTokenResponse,
  RouteEstimate,
  SignupVerificationPendingResponse,
} from '../types';

// Vercel Serverless Functions enforce a 4.5 MB request body ceiling; keep mobile binary uploads safely below it.
export const VERCEL_SAFE_UPLOAD_BYTES = 4_250_000;

export type UploadImageMimeType =
  | 'image/jpeg'
  | 'image/png'
  | 'image/webp'
  | 'application/octet-stream';

export interface ApiValidationIssue {
  path: string;
  message: string;
}

export class ApiRequestError extends Error {
  status: number;
  code: string;
  requestId?: string;
  issues?: ApiValidationIssue[];
  fieldErrors?: Record<string, string>;
  meta?: Record<string, unknown>;
  constructor(
    status: number,
    code: string,
    message: string,
    requestId?: string,
    issues?: ApiValidationIssue[],
    meta?: Record<string, unknown>,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.meta = meta;
    if (issues && issues.length > 0) {
      this.issues = issues;
      const mapped: Record<string, string> = {};
      for (const issue of issues) {
        if (issue.path && !mapped[issue.path]) {
          mapped[issue.path] = issue.message;
        }
      }
      this.fieldErrors = mapped;
    }
  }
}

function sanitizeRiderFacingMessage(rawMessage: string): string {
  return rawMessage
    .replace(/\s*\[[^\]]*(?:PG_\d+|registration|upload|submission)[^\]]*\]/gi, '')
    .replace(/\s*\(Ref:\s*[a-zA-Z0-9-]+\)/gi, '')
    .trim();
}

function formatClassifiedError(
  status: number,
  code: string,
  rawMessage: string,
  requestId?: string,
  issues?: ApiValidationIssue[],
): { code: string; message: string; requestId?: string; issues?: ApiValidationIssue[] } {
  if (__DEV__ && (status >= 500 || /PG_\d+/i.test(rawMessage))) {
    console.warn('[riderApi]', { status, code, requestId, rawMessage });
  }

  const cleanedRaw = sanitizeRiderFacingMessage(rawMessage || '');

  if (status === 401 || code === 'UNAUTHORIZED') {
    return {
      code: 'UNAUTHORIZED',
      message:
        cleanedRaw && !/^Request failed with status 401$/i.test(cleanedRaw)
          ? cleanedRaw
          : 'Your session has expired. Please sign in again.',
      requestId,
    };
  }
  if (
    status === 413 ||
    code === 'FILE_TOO_LARGE' ||
    code === 'PAYLOAD_TOO_LARGE' ||
    /FUNCTION_PAYLOAD_TOO_LARGE|Request Entity Too Large/i.test(rawMessage)
  ) {
    return {
      code: 'FILE_TOO_LARGE',
      message:
        'Your vehicle photograph is too large to upload (max 4 MB). Please retake or choose a smaller photo.',
      requestId,
    };
  }
  if (code === 'UNSUPPORTED_IMAGE_FORMAT' || code === 'MIME_MISMATCH' || code === 'UNSUPPORTED_UPLOAD_FORMAT') {
    return {
      code,
      message: cleanedRaw || 'Unsupported image format. Please choose a JPEG, PNG, or WebP photograph.',
      requestId,
    };
  }
  if (
    code === 'DATABASE_CONSTRAINT_ERROR' ||
    /PG_\d+|violates .* constraint|syntax error at or near/i.test(rawMessage)
  ) {
    return {
      code,
      message: 'Some details could not be processed. Please review your entries and try again.',
      requestId,
    };
  }
  if (status === 408 || code === 'REQUEST_TIMEOUT' || code === 'UPLOAD_TIMEOUT') {
    return {
      code,
      message: 'The request timed out. Check your internet connection and try again.',
      requestId,
    };
  }
  if (status === 503 || code === 'SCHEMA_NOT_READY' || code === 'DATABASE_UNAVAILABLE') {
    return {
      code,
      message: 'Service is temporarily busy. Please try again in a moment.',
      requestId,
    };
  }
  if (status >= 500) {
    const isGeneric =
      !cleanedRaw ||
      cleanedRaw === 'An unexpected error occurred while processing your request.' ||
      /^Request failed with status \d+$/i.test(cleanedRaw) ||
      cleanedRaw === 'Upload failed';
    return {
      code,
      message: isGeneric
        ? 'Something went wrong while processing your request. Please try again.'
        : cleanedRaw,
      requestId,
      issues,
    };
  }
  return {
    code,
    message: cleanedRaw || 'Unable to complete your request. Please try again.',
    requestId,
    issues,
  };
}

function parseIssuesList(rawIssues: unknown): ApiValidationIssue[] | undefined {
  if (!Array.isArray(rawIssues)) return undefined;
  const parsed: ApiValidationIssue[] = [];
  for (const item of rawIssues) {
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      if (typeof rec.message === 'string' && rec.message.trim()) {
        parsed.push({
          path: typeof rec.path === 'string' ? rec.path : '',
          message: rec.message.trim(),
        });
      }
    }
  }
  return parsed.length > 0 ? parsed : undefined;
}

function extractMobileApiError(
  payload: unknown,
  status: number,
  fallbackCode: string,
  fallbackMessage: string,
  rawText?: string,
): {
  code: string;
  message: string;
  requestId?: string;
  issues?: ApiValidationIssue[];
  meta?: Record<string, unknown>;
} {
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if (typeof obj.error === 'string' && obj.error.trim()) {
      return formatClassifiedError(
        status,
        typeof obj.code === 'string' ? obj.code : fallbackCode,
        obj.error.trim(),
        typeof obj.requestId === 'string' ? obj.requestId : undefined,
        parseIssuesList(obj.issues),
      );
    }
    if (obj.error && typeof obj.error === 'object') {
      const nested = obj.error as Record<string, unknown>;
      const code = typeof nested.code === 'string' ? nested.code : fallbackCode;
      const msg =
        typeof nested.message === 'string' && nested.message.trim()
          ? nested.message.trim()
          : fallbackMessage;
      const requestId =
        typeof nested.requestId === 'string' && nested.requestId.trim()
          ? nested.requestId.trim()
          : undefined;
      const { code: _c, message: _m, requestId: _r, issues: _i, ...restMeta } = nested;
      const meta = Object.keys(restMeta).length > 0 ? restMeta : undefined;
      return {
        ...formatClassifiedError(status, code, msg, requestId, parseIssuesList(nested.issues)),
        meta,
      };
    }
  }

  const trimmedRaw = rawText?.trim() || '';
  if (trimmedRaw && !trimmedRaw.startsWith('<')) {
    return formatClassifiedError(status, fallbackCode, trimmedRaw.slice(0, 240));
  }
  return formatClassifiedError(status, fallbackCode, fallbackMessage);
}

interface QueuedAction {
  id: string;
  path: string;
  method: string;
  body: unknown;
  createdAt: string;
}

const OFFLINE_QUEUE_KEY = 'nitosi_rider_offline_action_queue';

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function riderFetch<T>(
  path: string,
  options: RequestInit & { retries?: number; skipAuth?: boolean } = {},
): Promise<T> {
  const maxRetries = options.retries ?? (options.method === 'GET' || !options.method ? 2 : 0);
  const method = (options.method || 'GET').toUpperCase();
  const isTelemetryPath = path.includes('/telemetry');
  const isRoutinePollGet =
    method === 'GET' && (path === '/api/rider/me' || path === '/api/rider/jobs' || path === '/api/rider/offers');
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startedAt = Date.now();
    try {
      const token = options.skipAuth ? null : await getStoredRiderToken();
      const headers = new Headers(options.headers || {});
      if (!(options.body instanceof ArrayBuffer) && !headers.has('Content-Type') && options.body) {
        headers.set('Content-Type', 'application/json');
      }
      if (token) {
        headers.set('Authorization', `Bearer ${token}`);
      }

      const controller = new AbortController();
      timer = setTimeout(() => controller.abort(), 15_000);
      const res = await fetch(`${API_BASE_URL}${path}`, {
        ...options,
        headers,
        signal: controller.signal,
      });
      clearTimeout(timer);
      timer = undefined;

      const durationMs = Date.now() - startedAt;
      const rawText = await res.text().catch(() => '');
      let payload: unknown = {};
      if (rawText) {
        try {
          payload = JSON.parse(rawText);
        } catch {
          payload = {};
        }
      }

      if (!res.ok) {
        if (res.status === 401) {
          await clearStoredRiderToken();
        }
        const parsedErr = extractMobileApiError(
          payload,
          res.status,
          res.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'REQUEST_FAILED',
          `Request failed with status ${res.status}`,
          rawText,
        );
        if (!isTelemetryPath) {
          logMobileDiagnostic({
            level: res.status === 409 ? 'warn' : 'error',
            category: path.includes('/location') ? 'GPS' : 'HTTP',
            event: 'mobile_http_error',
            message: `${method} ${path} -> ${res.status} (${parsedErr.code}): ${parsedErr.message}`,
            route: path,
            statusCode: res.status,
            durationMs,
            details: {
              method,
              attempt: attempt + 1,
              code: parsedErr.code,
              requestId: parsedErr.requestId,
            },
          });
        }
        throw new ApiRequestError(
          res.status,
          parsedErr.code,
          parsedErr.message,
          parsedErr.requestId,
          parsedErr.issues,
          parsedErr.meta,
        );
      }

      if (!isTelemetryPath) {
        logMobileDiagnostic({
          level: 'info',
          category: path.includes('/location') ? 'GPS' : 'HTTP',
          event: path.includes('/location') ? 'mobile_gps_uploaded' : 'mobile_http_ok',
          message: `${method} ${path} -> ${res.status} (${durationMs}ms)`,
          route: path,
          statusCode: res.status,
          durationMs,
          skipRemote: isRoutinePollGet || path.includes('/location'),
          details: { method, attempt: attempt + 1 },
        });
      }
      return payload as T;
    } catch (err) {
      if (timer) clearTimeout(timer);
      const durationMs = Date.now() - startedAt;
      let normalized: unknown = err;
      if (!(err instanceof ApiRequestError)) {
        if (err instanceof Error && err.name === 'AbortError') {
          normalized = new ApiRequestError(
            408,
            'REQUEST_TIMEOUT',
            'The request timed out. Check your internet connection and try again.',
          );
        } else {
          normalized = new ApiRequestError(
            0,
            'NETWORK_ERROR',
            'Network connection failed. Check your mobile data or Wi-Fi connection and try again.',
          );
        }
        if (!isTelemetryPath) {
          const apiErr = normalized as ApiRequestError;
          logMobileDiagnostic({
            level: 'error',
            category: path.includes('/location') ? 'GPS' : 'HTTP',
            event: 'mobile_network_failure',
            message: `${method} ${path} failed (${apiErr.code}): ${apiErr.message}`,
            route: path,
            statusCode: apiErr.status,
            durationMs,
            details: { method, attempt: attempt + 1, code: apiErr.code },
          });
        }
      }
      lastError = normalized;
      if (normalized instanceof ApiRequestError && normalized.status >= 400 && normalized.status < 500 && normalized.status !== 408) {
        throw normalized;
      }
      if (attempt < maxRetries) {
        await sleep(500 * Math.pow(2, attempt));
      }
    }
  }
  throw lastError;
}

export async function enqueueOfflineDeliveryAction(path: string, method: string, body: unknown): Promise<void> {
  const raw = await SecureStore.getItemAsync(OFFLINE_QUEUE_KEY).catch(() => null);
  const queue: QueuedAction[] = raw ? JSON.parse(raw) : [];
  queue.push({ id: `${Date.now()}`, path, method, body, createdAt: new Date().toISOString() });
  await SecureStore.setItemAsync(OFFLINE_QUEUE_KEY, JSON.stringify(queue.slice(-15)));
}

export async function flushOfflineDeliveryActions(): Promise<number> {
  const raw = await SecureStore.getItemAsync(OFFLINE_QUEUE_KEY).catch(() => null);
  if (!raw) return 0;
  const queue: QueuedAction[] = JSON.parse(raw);
  if (queue.length === 0) return 0;

  const remaining: QueuedAction[] = [];
  let flushed = 0;
  for (const item of queue) {
    try {
      await riderFetch(item.path, {
        method: item.method,
        body: item.body ? JSON.stringify(item.body) : undefined,
        retries: 1,
      });
      flushed += 1;
    } catch (err) {
      if (err instanceof ApiRequestError && err.status >= 400 && err.status < 500) {
        // Drop invalid/stale state mutation after reconciliation
        continue;
      }
      remaining.push(item);
    }
  }
  await SecureStore.setItemAsync(OFFLINE_QUEUE_KEY, JSON.stringify(remaining));
  return flushed;
}

export async function getOfflineQueueCount(): Promise<number> {
  const raw = await SecureStore.getItemAsync(OFFLINE_QUEUE_KEY).catch(() => null);
  if (!raw) return 0;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

export const riderApi = {
  async login(email: string, password: string) {
    const res = await riderFetch<{ token: string; user: { id: string; role: string; email: string } }>(
      '/api/auth/login',
      {
        method: 'POST',
        skipAuth: true,
        body: JSON.stringify({ email, password }),
      },
    );
    await setStoredRiderToken(res.token);
    return res;
  },

  async registerRider(input: {
    fullName: string;
    email: string;
    phone: string;
    password: string;
    residentialAddress?: string;
    operatingArea?: string;
    plateNumber?: string;
    vehicleModel?: string;
    emergencyContactName?: string;
    emergencyContactPhone?: string;
  }) {
    const res = await riderFetch<
      SignupVerificationPendingResponse | { token: string; rider: RiderProfile }
    >('/api/rider/register', {
      method: 'POST',
      skipAuth: true,
      body: JSON.stringify({
        fullName: input.fullName.trim(),
        email: input.email.trim(),
        phone: input.phone.trim(),
        password: input.password,
        operatingArea: input.operatingArea?.trim() || 'Oke-Fia',
        vehicleType: 'MOTORCYCLE',
        vehicleModel: input.vehicleModel?.trim() || 'Motorcycle',
        ...(input.residentialAddress?.trim() ? { residentialAddress: input.residentialAddress.trim() } : {}),
        ...(input.plateNumber?.trim() ? { plateNumber: input.plateNumber.trim() } : {}),
        ...(input.emergencyContactName?.trim() ? { emergencyContactName: input.emergencyContactName.trim() } : {}),
        ...(input.emergencyContactPhone?.trim() ? { emergencyContactPhone: input.emergencyContactPhone.trim() } : {}),
      }),
    });
    if ('token' in res && typeof res.token === 'string' && res.token) {
      await setStoredRiderToken(res.token);
    }
    return res;
  },

  async verifyEmailOtp(email: string, code: string) {
    const res = await riderFetch<{ token: string; user: { id: string; role: string; email: string } }>(
      '/api/auth/verify-email-otp',
      {
        method: 'POST',
        skipAuth: true,
        body: JSON.stringify({ email: email.trim(), code: code.trim() }),
      },
    );
    await setStoredRiderToken(res.token);
    return res;
  },

  resendVerificationOtp(email: string) {
    return riderFetch<{ ok: boolean; resendCooldownSeconds?: number; message?: string }>(
      '/api/auth/resend-verification-otp',
      {
        method: 'POST',
        skipAuth: true,
        body: JSON.stringify({ email: email.trim() }),
      },
    );
  },

  requestPasswordReset(email: string) {
    return riderFetch<{
      ok: boolean;
      resendCooldownSeconds?: number;
      expiresInSeconds?: number;
      message?: string;
    }>('/api/auth/forgot-password/request', {
      method: 'POST',
      skipAuth: true,
      body: JSON.stringify({ email: email.trim() }),
    });
  },

  verifyPasswordResetOtp(email: string, code: string) {
    return riderFetch<{ valid: boolean; message?: string }>('/api/auth/forgot-password/verify', {
      method: 'POST',
      skipAuth: true,
      body: JSON.stringify({ email: email.trim(), code: code.trim() }),
    });
  },

  resetPassword(email: string, code: string, newPassword: string) {
    return riderFetch<{ ok: boolean; message?: string }>('/api/auth/forgot-password/reset', {
      method: 'POST',
      skipAuth: true,
      body: JSON.stringify({ email: email.trim(), code: code.trim(), newPassword }),
    });
  },

  getMe() {
    return riderFetch<{
      serverTime?: string;
      user: { id: string; email: string; fullName: string; role: string };
      rider: RiderProfile;
      documents: RiderDocument[];
      activeDelivery: ActiveDelivery | null;
      pendingOffers: DeliveryOffer[];
    }>('/api/rider/me');
  },

  getRealtimeToken() {
    return riderFetch<RiderRealtimeTokenResponse>('/api/rider/realtime/token', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  updateProfile(patch: {
    fullName?: string;
    phone?: string;
    residentialAddress?: string;
    operatingArea?: string;
    plateNumber?: string;
    vehicleModel?: string;
    emergencyContactName?: string;
    emergencyContactPhone?: string;
  }) {
    return riderFetch<{ rider: RiderProfile }>('/api/rider/profile', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  async uploadVehiclePhotoFromUri(
    uri: string,
    mimeType: UploadImageMimeType,
    filename: string,
    onProgress?: (fraction: number) => void,
    idempotencyKey?: string,
  ): Promise<{ document: RiderDocument; reapprovalTriggered: boolean }> {
    const token = await getStoredRiderToken();
    if (!token) {
      throw new ApiRequestError(
        401,
        'UNAUTHORIZED',
        'Your session has expired. Please sign in again.',
      );
    }

    const endpoint = `${API_BASE_URL}/api/rider/verification/vehicle-photo`;
    const baseHeaders: Record<string, string> = {
      'Content-Type': mimeType || 'application/octet-stream',
      'X-Filename': encodeURIComponent(filename || 'motorcycle-verification.jpg'),
      Authorization: `Bearer ${token}`,
      ...(idempotencyKey ? { 'X-Upload-Idempotency-Key': idempotencyKey } : {}),
    };

    if (Platform.OS !== 'web') {
      const info = await FileSystem.getInfoAsync(uri).catch(() => null);
      if (info && !info.exists) {
        throw new ApiRequestError(
          400,
          'EMPTY_FILE',
          'Could not read the selected photograph from your device. Please select or capture it again.',
        );
      }
      const fileSize = info && info.exists && 'size' in info && typeof info.size === 'number' ? info.size : undefined;
      if (fileSize === 0) {
        throw new ApiRequestError(400, 'EMPTY_FILE', 'Selected image file is empty. Choose another photo.');
      }
      if (typeof fileSize === 'number' && fileSize > VERCEL_SAFE_UPLOAD_BYTES) {
        throw new ApiRequestError(
          413,
          'FILE_TOO_LARGE',
          'Your vehicle photograph is larger than 4 MB. Please choose a smaller image or retake it.',
        );
      }

      onProgress?.(0.15);

      const uploadTask = FileSystem.createUploadTask(
        endpoint,
        uri,
        {
          httpMethod: 'POST',
          uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
          headers: baseHeaders,
        },
        (progress) => {
          if (progress.totalBytesExpectedToSend > 0) {
            onProgress?.(
              Math.min(0.95, Math.max(0.2, progress.totalBytesSent / progress.totalBytesExpectedToSend)),
            );
          }
        },
      );

      let timedOut = false;
      const timeoutHandle = setTimeout(() => {
        timedOut = true;
        uploadTask.cancelAsync().catch(() => {});
      }, 35_000);

      try {
        const result = await uploadTask.uploadAsync();
        clearTimeout(timeoutHandle);
        onProgress?.(1);

        if (!result) {
          throw new ApiRequestError(
            timedOut ? 408 : 0,
            timedOut ? 'UPLOAD_TIMEOUT' : 'NETWORK_ERROR',
            timedOut
              ? 'Upload timed out. Check your internet connection and try again.'
              : 'Network connection failed while uploading motorcycle photo. Check your connection and retry.',
          );
        }

        let parsed: unknown = {};
        if (result.body) {
          try {
            parsed = JSON.parse(result.body);
          } catch {
            parsed = {};
          }
        }

        if (result.status >= 200 && result.status < 300) {
          return parsed as { document: RiderDocument; reapprovalTriggered: boolean };
        }

        if (result.status === 401) {
          await clearStoredRiderToken();
        }
        const parsedErr = extractMobileApiError(
          parsed,
          result.status || 500,
          result.status === 413 ? 'FILE_TOO_LARGE' : 'UPLOAD_FAILED',
          'Your vehicle photograph could not be uploaded. Please try again.',
          result.body,
        );
        throw new ApiRequestError(
          result.status || 500,
          parsedErr.code,
          parsedErr.message,
          parsedErr.requestId,
        );
      } catch (err) {
        clearTimeout(timeoutHandle);
        if (err instanceof ApiRequestError) {
          throw err;
        }
        if (timedOut) {
          throw new ApiRequestError(
            408,
            'UPLOAD_TIMEOUT',
            'Upload timed out. Check your connection and try again.',
          );
        }

        // Safe fallback for exotic Android content:// URIs where OkHttp streaming isn't supported directly
        if (typeof fileSize !== 'number' || fileSize <= 3_000_000) {
          try {
            const base64 = await FileSystem.readAsStringAsync(uri, {
              encoding: FileSystem.EncodingType.Base64,
            });
            if (base64) {
              onProgress?.(0.5);
              const fallbackRes = await riderFetch<{
                document: RiderDocument;
                reapprovalTriggered: boolean;
              }>('/api/rider/verification/vehicle-photo', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  ...(idempotencyKey ? { 'X-Upload-Idempotency-Key': idempotencyKey } : {}),
                },
                body: JSON.stringify({
                  imageBase64: base64,
                  mimeType: mimeType === 'application/octet-stream' ? undefined : mimeType,
                  filename,
                }),
              });
              onProgress?.(1);
              return fallbackRes;
            }
          } catch (fallbackErr) {
            if (fallbackErr instanceof ApiRequestError) {
              throw fallbackErr;
            }
          }
        }

        throw new ApiRequestError(
          0,
          'NETWORK_ERROR',
          'Your vehicle photograph could not be uploaded due to a connection or file-access issue. Please retry.',
        );
      }
    }

    // Web browser binary upload path
    const fileRes = await fetch(uri).catch(() => {
      throw new ApiRequestError(
        400,
        'EMPTY_FILE',
        'Could not read the selected image file. Please select another photo.',
      );
    });
    const blob = await fileRes.blob();
    if (!blob || blob.size === 0) {
      throw new ApiRequestError(400, 'EMPTY_FILE', 'Selected image file is empty. Choose another photo.');
    }
    if (blob.size > VERCEL_SAFE_UPLOAD_BYTES) {
      throw new ApiRequestError(
        413,
        'FILE_TOO_LARGE',
        'Image exceeds the 4 MB upload limit. Choose a smaller photo or retake with standard resolution.',
      );
    }

    onProgress?.(0.15);

    const payload = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', endpoint);
      xhr.timeout = 35_000;
      for (const [k, v] of Object.entries(baseHeaders)) {
        xhr.setRequestHeader(k, v);
      }

      xhr.upload.onprogress = (evt) => {
        if (evt.lengthComputable && evt.total > 0) {
          onProgress?.(Math.min(0.95, Math.max(0.2, evt.loaded / evt.total)));
        }
      };

      xhr.onload = () => {
        onProgress?.(1);
        let parsed: Record<string, unknown> = {};
        try {
          parsed = xhr.responseText ? (JSON.parse(xhr.responseText) as Record<string, unknown>) : {};
        } catch {
          parsed = {};
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(parsed);
        } else {
          if (xhr.status === 401) {
            clearStoredRiderToken().catch(() => {});
          }
          const parsedErr = extractMobileApiError(
            parsed,
            xhr.status || 500,
            xhr.status === 413 ? 'FILE_TOO_LARGE' : 'UPLOAD_FAILED',
            'Your vehicle photograph could not be uploaded. Please try again.',
            xhr.responseText,
          );
          reject(
            new ApiRequestError(
              xhr.status || 500,
              parsedErr.code,
              parsedErr.message,
              parsedErr.requestId,
            ),
          );
        }
      };

      xhr.onerror = () => {
        reject(
          new ApiRequestError(
            0,
            'NETWORK_ERROR',
            'Network error while uploading motorcycle photo. Check your connection and retry.',
          ),
        );
      };
      xhr.ontimeout = () => {
        reject(
          new ApiRequestError(408, 'UPLOAD_TIMEOUT', 'Upload timed out. Check your connection and try again.'),
        );
      };

      xhr.send(blob);
    });

    return payload as unknown as { document: RiderDocument; reapprovalTriggered: boolean };
  },

  async fetchAuthorizedPhotoDataUri(docId: string): Promise<string | null> {
    const token = await getStoredRiderToken();
    if (!token || !docId) return null;
    try {
      const res = await fetch(`${API_BASE_URL}/api/rider/verification-photos/${encodeURIComponent(docId)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) return null;
      const blob = await res.blob();
      return await new Promise<string | null>((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : null);
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(blob);
      });
    } catch {
      return null;
    }
  },

  submitVerification() {
    return riderFetch<{ rider: RiderProfile }>('/api/rider/verification/submit', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  goOnline(input: { locationPermissionGranted: boolean; latitude?: number; longitude?: number; accuracyMeters?: number }) {
    return riderFetch<{ rider: RiderProfile }>('/api/rider/availability/online', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  goOffline() {
    return riderFetch<{ rider: RiderProfile }>('/api/rider/availability/offline', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  sendLocation(point: {
    latitude: number;
    longitude: number;
    accuracyMeters: number;
    headingDegrees: number | null;
    speedMps: number | null;
    recordedAt: string;
    activeDeliveryId?: string | null;
  }) {
    return riderFetch<{ accepted: boolean; deduplicated: boolean }>('/api/rider/location', {
      method: 'POST',
      body: JSON.stringify(point),
    });
  },

  getJobs() {
    return riderFetch<{
      serverTime?: string;
      riderId: string;
      availabilityStatus: string;
      operationalState: string;
      offers: DeliveryOffer[];
      activeDelivery: ActiveDelivery | null;
    }>('/api/rider/jobs');
  },

  getOffers() {
    return riderFetch<{ serverTime?: string; offers: DeliveryOffer[] }>('/api/rider/offers');
  },

  acceptOffer(offerId: string) {
    return riderFetch<{
      deliveryId: string;
      orderId: string;
      orderNumber: string;
      activeDelivery: ActiveDelivery;
    }>(`/api/rider/offers/${offerId}/accept`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  declineOffer(offerId: string, reason?: string) {
    return riderFetch<{ declined: boolean }>(`/api/rider/offers/${offerId}/decline`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },

  arrivedPickup(deliveryId: string, latitude?: number, longitude?: number) {
    return riderFetch(`/api/rider/delivery/${deliveryId}/arrived-pickup`, {
      method: 'POST',
      body: JSON.stringify({ latitude, longitude }),
    });
  },

  confirmPickedUp(deliveryId: string, proofNote?: string) {
    return riderFetch(`/api/rider/delivery/${deliveryId}/picked-up`, {
      method: 'POST',
      body: JSON.stringify({ proofNote }),
    });
  },

  arrivedDropoff(deliveryId: string) {
    return riderFetch(`/api/rider/delivery/${deliveryId}/arrived-dropoff`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  completeDelivery(deliveryId: string, proofNote?: string) {
    return riderFetch<{ orderId: string; orderNumber: string; earningsKobo: number }>(
      `/api/rider/delivery/${deliveryId}/complete`,
      {
        method: 'POST',
        body: JSON.stringify({ proofNote }),
      },
    );
  },

  reportIssue(deliveryId: string, issueType: string, details: string) {
    return riderFetch(`/api/rider/delivery/${deliveryId}/report-issue`, {
      method: 'POST',
      body: JSON.stringify({ issueType, details }),
    });
  },

  triggerEmergencySos(input: {
    incidentType: EmergencyIncidentType;
    severity: 'HIGH' | 'CRITICAL';
    latitude: number;
    longitude: number;
    description: string;
    deliveryId?: string | null;
  }) {
    const path = input.deliveryId
      ? `/api/rider/delivery/${input.deliveryId}/emergency`
      : '/api/rider/sos';
    return riderFetch<{ incident: { id: string; status: string }; rescueDispatchTriggered: boolean }>(path, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  getRoute(fromLat: number, fromLng: number, toLat: number, toLng: number) {
    return riderFetch<{ route: RouteEstimate }>(
      `/api/rider/route?fromLat=${fromLat}&fromLng=${fromLng}&toLat=${toLat}&toLng=${toLng}`,
    );
  },

  getDeliveriesAndEarnings() {
    return riderFetch<{
      deliveries: RiderDeliveryHistoryItem[];
      earnings: { completedCount: number; totalEarningsKobo: number; currency: string };
    }>('/api/rider/deliveries');
  },

  async logout() {
    await riderFetch('/api/rider/logout', { method: 'POST', body: JSON.stringify({}) }).catch(() => {});
    await clearStoredRiderToken();
  },
};
