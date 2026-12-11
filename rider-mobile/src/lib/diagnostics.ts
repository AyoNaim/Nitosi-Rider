import * as Updates from 'expo-updates';
import { API_BASE_URL, getStoredRiderToken } from './authClient';

export type MobileDiagnosticLevel = 'info' | 'warn' | 'error';
export type MobileDiagnosticCategory = 'HTTP' | 'GPS' | 'REALTIME' | 'OTA' | 'FLOW' | 'ERROR';

export type OtaCheckStatus =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'up_to_date'
  | 'update_ready'
  | 'reloading'
  | 'error'
  | 'disabled';

export interface MobileDiagnosticEntry {
  id: string;
  level: MobileDiagnosticLevel;
  category: MobileDiagnosticCategory;
  event: string;
  message: string;
  route?: string | null;
  statusCode?: number | null;
  orderId?: string | null;
  durationMs?: number | null;
  details?: Record<string, unknown>;
  createdAt: string;
}

export interface MobileRuntimeSnapshot {
  apiBaseUrl: string;
  otaEnabled: boolean;
  isEmbeddedLaunch: boolean | null;
  isEmergencyLaunch: boolean;
  emergencyLaunchReason: string | null;
  updateId: string | null;
  updateChannel: string | null;
  runtimeVersion: string | null;
  checkAutomatically: string | null;
  updateCreatedAt: string | null;
  otaCheckStatus: OtaCheckStatus;
  otaLastCheckAt: string | null;
  otaLastOutcome: string | null;
  otaLastError: string | null;
  otaPendingUpdateId: string | null;
  lastGpsFix: {
    latitude: number;
    longitude: number;
    accuracy: number;
    recordedAt: string;
    source: 'foreground' | 'background' | 'go_online';
  } | null;
  lastGpsUploadAt: string | null;
  lastGpsError: string | null;
  realtimeMode: string;
  realtimeStatus: string;
  realtimeDetail: string | null;
  lastPollAt: string | null;
  lastPollOfferCount: number;
  lastError: string | null;
}

const MAX_RING_BUFFER = 80;
const MAX_REMOTE_QUEUE = 40;
const SENSITIVE_KEY_RE = /^(password|token|authorization|cookie|secret|code|apikey|api_key|access_token)$/i;

const entriesBuffer: MobileDiagnosticEntry[] = [];
const remoteQueue: Array<{
  level: MobileDiagnosticLevel;
  event: string;
  message: string;
  route?: string | null;
  statusCode?: number | null;
  orderId?: string | null;
  details?: Record<string, unknown>;
  createdAt: string;
}> = [];
const listeners = new Set<() => void>();

let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushing = false;
let entryCounter = 0;

function readInitialUpdatesState() {
  try {
    return {
      otaEnabled: Boolean(Updates.isEnabled),
      isEmbeddedLaunch: typeof Updates.isEmbeddedLaunch === 'boolean' ? Updates.isEmbeddedLaunch : null,
      isEmergencyLaunch: Boolean(Updates.isEmergencyLaunch),
      emergencyLaunchReason: Updates.emergencyLaunchReason ?? null,
      updateId: Updates.updateId ?? null,
      updateChannel: Updates.channel ?? null,
      runtimeVersion: Updates.runtimeVersion ?? null,
      checkAutomatically: Updates.checkAutomatically ? String(Updates.checkAutomatically) : null,
      updateCreatedAt: Updates.createdAt instanceof Date ? Updates.createdAt.toISOString() : null,
    };
  } catch {
    return {
      otaEnabled: false,
      isEmbeddedLaunch: null,
      isEmergencyLaunch: false,
      emergencyLaunchReason: null,
      updateId: null,
      updateChannel: null,
      runtimeVersion: null,
      checkAutomatically: null,
      updateCreatedAt: null,
    };
  }
}

const initialUpdates = readInitialUpdatesState();

const runtimeSnapshot: MobileRuntimeSnapshot = {
  apiBaseUrl: API_BASE_URL,
  otaEnabled: initialUpdates.otaEnabled,
  isEmbeddedLaunch: initialUpdates.isEmbeddedLaunch,
  isEmergencyLaunch: initialUpdates.isEmergencyLaunch,
  emergencyLaunchReason: initialUpdates.emergencyLaunchReason,
  updateId: initialUpdates.updateId,
  updateChannel: initialUpdates.updateChannel,
  runtimeVersion: initialUpdates.runtimeVersion,
  checkAutomatically: initialUpdates.checkAutomatically,
  updateCreatedAt: initialUpdates.updateCreatedAt,
  otaCheckStatus: initialUpdates.otaEnabled ? 'idle' : 'disabled',
  otaLastCheckAt: null,
  otaLastOutcome: null,
  otaLastError: null,
  otaPendingUpdateId: null,
  lastGpsFix: null,
  lastGpsUploadAt: null,
  lastGpsError: null,
  realtimeMode: 'unknown',
  realtimeStatus: 'DISCONNECTED',
  realtimeDetail: null,
  lastPollAt: null,
  lastPollOfferCount: 0,
  lastError: null,
};

function sanitizeDetails(value: unknown, depth = 0): unknown {
  if (depth > 3) return '[truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (/^Bearer\s+/i.test(value)) return 'Bearer [REDACTED]';
    return value.length > 350 ? `${value.slice(0, 200)}…` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 12).map((item) => sanitizeDetails(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : sanitizeDetails(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

function notifyListeners(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber render errors
    }
  }
}

function scheduleRemoteFlush(): void {
  if (flushTimer || flushing || remoteQueue.length === 0) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushMobileTelemetryNow().catch(() => {});
  }, 2_200);
}

export async function flushMobileTelemetryNow(): Promise<number> {
  if (flushing || remoteQueue.length === 0) return 0;
  const token = await getStoredRiderToken().catch(() => null);
  if (!token) return 0;

  flushing = true;
  const batch = remoteQueue.splice(0, 20);
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    const res = await fetch(`${API_BASE_URL}/api/rider/telemetry`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ entries: batch }),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) {
      if (res.status >= 500 && remoteQueue.length < MAX_REMOTE_QUEUE) {
        remoteQueue.unshift(...batch.slice(-10));
      }
      return 0;
    }
    return batch.length;
  } catch {
    if (remoteQueue.length < MAX_REMOTE_QUEUE) {
      remoteQueue.unshift(...batch.slice(-10));
    }
    return 0;
  } finally {
    flushing = false;
    if (remoteQueue.length > 0) {
      scheduleRemoteFlush();
    }
  }
}

export function logMobileDiagnostic(input: {
  level: MobileDiagnosticLevel;
  category: MobileDiagnosticCategory;
  event: string;
  message: string;
  route?: string | null;
  statusCode?: number | null;
  orderId?: string | null;
  durationMs?: number | null;
  details?: Record<string, unknown>;
  skipRemote?: boolean;
}): void {
  const createdAt = new Date().toISOString();
  const cleanDetails = input.details
    ? (sanitizeDetails(input.details) as Record<string, unknown>)
    : undefined;

  entryCounter += 1;
  const entry: MobileDiagnosticEntry = {
    id: `${Date.now()}-${entryCounter}`,
    level: input.level,
    category: input.category,
    event: input.event,
    message: input.message,
    route: input.route ?? null,
    statusCode: input.statusCode ?? null,
    orderId: input.orderId ?? null,
    durationMs: input.durationMs ?? null,
    details: cleanDetails,
    createdAt,
  };

  entriesBuffer.unshift(entry);
  if (entriesBuffer.length > MAX_RING_BUFFER) {
    entriesBuffer.length = MAX_RING_BUFFER;
  }

  if (input.level === 'error') {
    runtimeSnapshot.lastError = `${input.event}: ${input.message}`;
  }

  if (!input.skipRemote && (!input.route || !input.route.includes('/telemetry'))) {
    remoteQueue.push({
      level: input.level,
      event: input.event,
      message: input.message,
      route: input.route ?? null,
      statusCode: input.statusCode ?? null,
      orderId: input.orderId ?? null,
      details: cleanDetails
        ? {
            category: input.category,
            durationMs: input.durationMs ?? undefined,
            updateId: runtimeSnapshot.updateId ?? 'embedded',
            updateChannel: runtimeSnapshot.updateChannel,
            isEmbeddedLaunch: runtimeSnapshot.isEmbeddedLaunch,
            ...cleanDetails,
          }
        : {
            category: input.category,
            durationMs: input.durationMs ?? undefined,
            updateId: runtimeSnapshot.updateId ?? 'embedded',
            updateChannel: runtimeSnapshot.updateChannel,
            isEmbeddedLaunch: runtimeSnapshot.isEmbeddedLaunch,
          },
      createdAt,
    });
    if (remoteQueue.length > MAX_REMOTE_QUEUE) {
      remoteQueue.splice(0, remoteQueue.length - MAX_REMOTE_QUEUE);
    }
    scheduleRemoteFlush();
  }

  notifyListeners();
}

export function recordMobileGpsTelemetry(patch: {
  fix?: {
    latitude: number;
    longitude: number;
    accuracy: number;
    recordedAt: string;
    source: 'foreground' | 'background' | 'go_online';
  };
  uploadedAt?: string;
  error?: string | null;
}): void {
  if (patch.fix) runtimeSnapshot.lastGpsFix = patch.fix;
  if (patch.uploadedAt) runtimeSnapshot.lastGpsUploadAt = patch.uploadedAt;
  if (patch.error !== undefined) runtimeSnapshot.lastGpsError = patch.error;
  notifyListeners();
}

export function recordMobileRealtimeStatus(mode: string, status: string, detail?: string | null): void {
  runtimeSnapshot.realtimeMode = mode;
  runtimeSnapshot.realtimeStatus = status;
  if (detail !== undefined) {
    runtimeSnapshot.realtimeDetail = detail;
  }
  notifyListeners();
}

export function recordMobileOtaState(patch: {
  otaEnabled?: boolean;
  isEmbeddedLaunch?: boolean | null;
  isEmergencyLaunch?: boolean;
  emergencyLaunchReason?: string | null;
  updateId?: string | null;
  updateChannel?: string | null;
  runtimeVersion?: string | null;
  updateCreatedAt?: string | null;
  otaCheckStatus?: OtaCheckStatus;
  otaLastCheckAt?: string | null;
  otaLastOutcome?: string | null;
  otaLastError?: string | null;
  otaPendingUpdateId?: string | null;
}): void {
  Object.assign(runtimeSnapshot, patch);
  notifyListeners();
}

export function recordMobilePollOutcome(offerCount: number): void {
  runtimeSnapshot.lastPollAt = new Date().toISOString();
  runtimeSnapshot.lastPollOfferCount = offerCount;
  notifyListeners();
}

export function getMobileDiagnosticEntries(): MobileDiagnosticEntry[] {
  return [...entriesBuffer];
}

export function getMobileRuntimeSnapshot(): MobileRuntimeSnapshot {
  return { ...runtimeSnapshot };
}

export function clearMobileDiagnostics(): void {
  entriesBuffer.length = 0;
  notifyListeners();
}

export function subscribeMobileDiagnostics(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
