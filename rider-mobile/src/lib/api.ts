import * as SecureStore from 'expo-secure-store';
import { API_BASE_URL, clearStoredRiderToken, getStoredRiderToken, setStoredRiderToken } from './authClient';
import type {
  ActiveDelivery,
  DeliveryOffer,
  EmergencyIncidentType,
  RiderDeliveryHistoryItem,
  RiderDocument,
  RiderProfile,
  RouteEstimate,
} from '../types';

export class ApiRequestError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function extractMobileApiError(payload: unknown, fallbackCode: string, fallbackMessage: string): { code: string; message: string } {
  if (!payload || typeof payload !== 'object') {
    return { code: fallbackCode, message: fallbackMessage };
  }
  const obj = payload as Record<string, unknown>;
  if (typeof obj.error === 'string' && obj.error.trim()) {
    return {
      code: typeof obj.code === 'string' ? obj.code : fallbackCode,
      message: obj.error.trim(),
    };
  }
  if (obj.error && typeof obj.error === 'object') {
    const nested = obj.error as Record<string, unknown>;
    return {
      code: typeof nested.code === 'string' ? nested.code : fallbackCode,
      message: typeof nested.message === 'string' && nested.message.trim() ? nested.message.trim() : fallbackMessage,
    };
  }
  return { code: fallbackCode, message: fallbackMessage };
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
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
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
      const timer = setTimeout(() => controller.abort(), 12_000);
      const res = await fetch(`${API_BASE_URL}${path}`, {
        ...options,
        headers,
        signal: controller.signal,
      });
      clearTimeout(timer);

      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 401) {
          await clearStoredRiderToken();
        }
        const parsedErr = extractMobileApiError(
          payload,
          'REQUEST_FAILED',
          `Request failed with status ${res.status}`,
        );
        throw new ApiRequestError(res.status, parsedErr.code, parsedErr.message);
      }
      return payload as T;
    } catch (err) {
      lastError = err;
      if (err instanceof ApiRequestError && err.status < 500) {
        throw err;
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
    const res = await riderFetch<{ token: string; rider: RiderProfile }>('/api/rider/register', {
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
    await setStoredRiderToken(res.token);
    return res;
  },

  getMe() {
    return riderFetch<{
      user: { id: string; email: string; fullName: string; role: string };
      rider: RiderProfile;
      documents: RiderDocument[];
      activeDelivery: ActiveDelivery | null;
      pendingOffers: DeliveryOffer[];
    }>('/api/rider/me');
  },

  updateProfile(patch: Partial<RiderProfile>) {
    return riderFetch<{ rider: RiderProfile }>('/api/rider/profile', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  async uploadVehiclePhotoFromUri(
    uri: string,
    mimeType: 'image/jpeg' | 'image/png' | 'image/webp',
    filename: string,
    onProgress?: (fraction: number) => void,
  ) {
    const token = await getStoredRiderToken();
    const fileRes = await fetch(uri);
    const blob = await fileRes.blob();
    if (!blob || blob.size === 0) {
      throw new ApiRequestError(400, 'EMPTY_FILE', 'Selected image file is empty. Choose another photo.');
    }
    if (blob.size > 5 * 1024 * 1024) {
      throw new ApiRequestError(
        413,
        'FILE_TOO_LARGE',
        'Image exceeds the 5 MB limit. Choose a smaller photo or retake with standard resolution.',
      );
    }

    onProgress?.(0.15);

    const payload = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${API_BASE_URL}/api/rider/verification/vehicle-photo`);
      xhr.timeout = 25_000;
      xhr.setRequestHeader('Content-Type', mimeType);
      xhr.setRequestHeader('X-Filename', encodeURIComponent(filename));
      if (token) {
        xhr.setRequestHeader('Authorization', `Bearer ${token}`);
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
          const parsedErr = extractMobileApiError(parsed, 'UPLOAD_FAILED', 'Upload failed');
          reject(new ApiRequestError(xhr.status || 500, parsedErr.code, parsedErr.message));
        }
      };

      xhr.onerror = () => {
        reject(new ApiRequestError(0, 'NETWORK_ERROR', 'Network error while uploading motorcycle photo. Check your connection and retry.'));
      };
      xhr.ontimeout = () => {
        reject(new ApiRequestError(408, 'UPLOAD_TIMEOUT', 'Upload timed out. Check your connection and try again.'));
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

  getOffers() {
    return riderFetch<{ offers: DeliveryOffer[] }>('/api/rider/offers');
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
