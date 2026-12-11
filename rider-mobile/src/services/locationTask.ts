import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { riderApi } from '../lib/api';
import { logMobileDiagnostic, recordMobileGpsTelemetry } from '../lib/diagnostics';

export const RIDER_BACKGROUND_LOCATION_TASK = 'NITOSI_RIDER_BACKGROUND_GPS_TASK';

const MAX_ACCEPTABLE_ACCURACY_METERS = 150;

let lastUploadedCoords: { lat: number; lng: number; atMs: number } | null = null;
let currentMode: 'OFFLINE' | 'IDLE_ONLINE' | 'ACTIVE_DELIVERY' = 'OFFLINE';

function approxDistanceMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

TaskManager.defineTask(RIDER_BACKGROUND_LOCATION_TASK, async ({ data, error }) => {
  if (error || !data || currentMode === 'OFFLINE') {
    if (error) {
      logMobileDiagnostic({
        level: 'error',
        category: 'GPS',
        event: 'bg_gps_task_error',
        message: `Background GPS task error: ${String(error)}`,
      });
    }
    return;
  }
  const { locations } = data as { locations?: Location.LocationObject[] };
  if (!locations || locations.length === 0) return;

  const latest = locations[locations.length - 1];
  const { latitude, longitude, accuracy, heading, speed } = latest.coords;

  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return;
  if (latitude === 0 && longitude === 0) return;
  if (accuracy !== null && accuracy > MAX_ACCEPTABLE_ACCURACY_METERS) {
    recordMobileGpsTelemetry({
      error: `Background GPS weak (±${Math.round(accuracy)}m > 150m)`,
    });
    logMobileDiagnostic({
      level: 'warn',
      category: 'GPS',
      event: 'bg_gps_accuracy_rejected',
      message: `Skipped background GPS fix due to weak accuracy (±${Math.round(accuracy)}m)`,
      details: { accuracyMeters: Math.round(accuracy), latitude, longitude },
    });
    return;
  }

  const nowMs = Date.now();
  if (lastUploadedCoords) {
    const moved = approxDistanceMeters(lastUploadedCoords.lat, lastUploadedCoords.lng, latitude, longitude);
    const elapsed = nowMs - lastUploadedCoords.atMs;
    if (moved < 8 && elapsed < 12_000) return;
  }

  lastUploadedCoords = { lat: latitude, lng: longitude, atMs: nowMs };

  // Stationary Android FusedLocation background callbacks may attach cached fix timestamps >2m old;
  // clamp stale fix timestamps to nowMs for a live stationary check-in so backend does not reject 422.
  const fixAgeMs =
    typeof latest.timestamp === 'number' && Number.isFinite(latest.timestamp) ? nowMs - latest.timestamp : 0;
  const effectiveRecordedMs = fixAgeMs >= -30_000 && fixAgeMs <= 60_000 ? latest.timestamp! : nowMs;
  const effectiveIso = new Date(effectiveRecordedMs).toISOString();

  recordMobileGpsTelemetry({
    fix: {
      latitude,
      longitude,
      accuracy: accuracy ?? 15,
      recordedAt: effectiveIso,
      source: 'background',
    },
  });

  await riderApi
    .sendLocation({
      latitude,
      longitude,
      accuracyMeters: accuracy ?? 15,
      headingDegrees: heading !== null && heading >= 0 ? heading : null,
      speedMps: speed !== null && speed >= 0 ? speed : null,
      recordedAt: effectiveIso,
    })
    .then(() => {
      recordMobileGpsTelemetry({
        uploadedAt: new Date().toISOString(),
        error: null,
      });
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : 'Background GPS upload failed';
      recordMobileGpsTelemetry({ error: msg });
      // Network interruptions are handled cleanly on the next GPS interval
    });
});

export async function syncBackgroundLocationTracking(
  mode: 'OFFLINE' | 'IDLE_ONLINE' | 'ACTIVE_DELIVERY',
): Promise<void> {
  currentMode = mode;
  const started = await Location.hasStartedLocationUpdatesAsync(RIDER_BACKGROUND_LOCATION_TASK).catch(() => false);

  if (mode === 'OFFLINE') {
    if (started) {
      await Location.stopLocationUpdatesAsync(RIDER_BACKGROUND_LOCATION_TASK).catch(() => {});
    }
    return;
  }

  const fg = await Location.getForegroundPermissionsAsync();
  const bg = await Location.getBackgroundPermissionsAsync();
  if (fg.status !== 'granted' || bg.status !== 'granted') {
    return;
  }

  if (started) {
    await Location.stopLocationUpdatesAsync(RIDER_BACKGROUND_LOCATION_TASK).catch(() => {});
  }

  // Adaptive GPS frequency: 4s/10m during active delivery, 45s/0m when idle online so stationary riders stay fresh
  await Location.startLocationUpdatesAsync(RIDER_BACKGROUND_LOCATION_TASK, {
    accuracy: mode === 'ACTIVE_DELIVERY' ? Location.Accuracy.BestForNavigation : Location.Accuracy.Balanced,
    timeInterval: mode === 'ACTIVE_DELIVERY' ? 4000 : 45000,
    distanceInterval: mode === 'ACTIVE_DELIVERY' ? 10 : 0,
    pausesUpdatesAutomatically: false,
    foregroundService: {
      notificationTitle: mode === 'ACTIVE_DELIVERY' ? 'Nítòsí Active Delivery' : 'Nítòsí Rider Online',
      notificationBody:
        mode === 'ACTIVE_DELIVERY'
          ? 'Sharing live route location with customer and Osogbo dispatch.'
          : 'Ready to receive nearby Osogbo delivery offers.',
      notificationColor: '#B86B49',
    },
  });
}
