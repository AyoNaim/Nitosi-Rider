import crypto from 'node:crypto';
import { getDb, toBool, toNum } from '../db/client';
import { AppError, ConflictError } from '../middleware/errorHandler';
import type { RiderLocationRecord } from '../../shared/types';
import { haversineDistanceMeters, estimateMotorcycleRoute } from './routingService';
import { flushRealtimeBroadcasts, publishRealtimeEvent } from './realtimeService';
import { emitStructuredLog } from '../middleware/requestLogger';
import { resolveOsogboAreaCoordinates } from '../../shared/stateMachines';

export const GPS_MAX_ACCURACY_METERS = 150;
export const GPS_MAX_STALE_DEVICE_AGE_MS = 2 * 60 * 1000; // 2 minutes
export const RIDER_LOCATION_STALE_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes
export const STATIONARY_DEDUP_DISTANCE_METERS = 8;
export const STATIONARY_DEDUP_WINDOW_MS = 12_000;
export const LOCATION_HISTORY_RETENTION_HOURS = 48;
const ESCALATED_RECOVERY_THROTTLE_MS = 30_000;
const lastEscalatedRecoveryCheckByRider = new Map<string, number>();

export function validateIncomingGpsPoint(input: {
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  recordedAt?: string;
}): { recordedAtIso: string } {
  const { latitude, longitude, accuracyMeters, recordedAt } = input;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new AppError(400, 'INVALID_COORDINATES', 'GPS coordinates must be finite numbers.');
  }
  if (latitude === 0 && longitude === 0) {
    throw new AppError(400, 'INVALID_COORDINATES', 'Null Island (0,0) coordinates are rejected.');
  }
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    throw new AppError(400, 'INVALID_COORDINATES', 'GPS coordinates are out of valid WGS84 bounds.');
  }
  if (!Number.isFinite(accuracyMeters) || accuracyMeters > GPS_MAX_ACCURACY_METERS) {
    throw new AppError(
      422,
      'LOW_GPS_ACCURACY',
      `GPS accuracy (${Math.round(accuracyMeters)}m) exceeds the ${GPS_MAX_ACCURACY_METERS}m operational threshold.`,
    );
  }

  const nowMs = Date.now();
  const recordedMs = recordedAt ? Date.parse(recordedAt) : nowMs;
  if (Number.isNaN(recordedMs)) {
    throw new AppError(400, 'INVALID_TIMESTAMP', 'Device GPS timestamp is invalid.');
  }
  if (nowMs - recordedMs > GPS_MAX_STALE_DEVICE_AGE_MS) {
    throw new AppError(
      422,
      'STALE_GPS_READING',
      'GPS reading is older than 2 minutes and cannot be used for live dispatch.',
    );
  }
  if (recordedMs - nowMs > 60_000) {
    throw new AppError(400, 'INVALID_TIMESTAMP', 'GPS timestamp is too far in the future.');
  }

  return { recordedAtIso: new Date(recordedMs).toISOString() };
}

export async function recordRiderLocationUpdate(
  riderId: string,
  input: {
    latitude: number;
    longitude: number;
    accuracyMeters: number;
    headingDegrees: number | null;
    speedMps: number | null;
    recordedAt?: string;
    activeDeliveryId?: string | null;
  },
): Promise<{
  accepted: boolean;
  deduplicated: boolean;
  location: RiderLocationRecord;
}> {
  const db = getDb();
  const rider = await db.queryOne<{
    id: string;
    verification_status: string;
    availability_status: string;
    location_permission_granted: boolean | number;
    is_demo: boolean | number;
  }>(
    `SELECT id, verification_status, availability_status, location_permission_granted, is_demo
     FROM rider_profiles
     WHERE id = $1 LIMIT 1`,
    [riderId],
  );

  if (!rider) {
    throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider profile not found.');
  }
  if (rider.verification_status !== 'APPROVED') {
    throw new AppError(403, 'RIDER_NOT_APPROVED', 'Unapproved riders cannot stream operational GPS updates.');
  }
  if (rider.availability_status === 'OFFLINE') {
    throw new ConflictError('Location updates are paused while offline. Go online to stream operational location.');
  }

  const { recordedAtIso } = validateIncomingGpsPoint(input);
  const nowIso = new Date().toISOString();

  // Resolve authoritative active delivery ID from DB rather than trusting client-supplied ID
  const activeDelivery = await db.queryOne<{
    delivery_id: string;
    order_id: string;
    status: string;
    business_lat: number;
    business_lng: number;
    delivery_area: string;
  }>(
    `SELECT dr.id AS delivery_id, dr.order_id, dr.status,
            b.latitude AS business_lat, b.longitude AS business_lng, o.delivery_area
     FROM delivery_requests dr
     JOIN orders o ON o.id = dr.order_id
     JOIN businesses b ON b.id = o.business_id
     WHERE dr.rider_id = $1 AND dr.status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')
     ORDER BY dr.updated_at DESC
     LIMIT 1`,
    [riderId],
  );

  const authoritativeDeliveryId = activeDelivery?.delivery_id ?? null;

  // Deduplicate stationary GPS bursts
  const prev = await db.queryOne<{
    latitude: number;
    longitude: number;
    received_at: string;
  }>(
    'SELECT latitude, longitude, received_at FROM rider_latest_location WHERE rider_id = $1 LIMIT 1',
    [riderId],
  );

  const nowMs = Date.now();
  const prevReceivedMs = prev ? Date.parse(prev.received_at) : Number.NaN;
  const prevWasMissingOrStale =
    !prev || Number.isNaN(prevReceivedMs) || nowMs - prevReceivedMs > RIDER_LOCATION_STALE_THRESHOLD_MS;

  if (prev) {
    const movedMeters = haversineDistanceMeters(
      toNum(prev.latitude),
      toNum(prev.longitude),
      input.latitude,
      input.longitude,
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
          isStale: false,
        },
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
      authoritativeDeliveryId,
    ],
  );

  await db.execute(
    `INSERT INTO rider_location_history (
       id, rider_id, latitude, longitude, accuracy_meters, heading_degrees, speed_mps,
       active_delivery_id, recorded_at, received_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      crypto.randomUUID(),
      riderId,
      input.latitude,
      input.longitude,
      input.accuracyMeters,
      input.headingDegrees,
      input.speedMps,
      authoritativeDeliveryId,
      recordedAtIso,
      nowIso,
    ],
  );

  await db.execute(
    'UPDATE rider_profiles SET last_active_at = $1, updated_at = $1 WHERE id = $2',
    [nowIso, riderId],
  );

  const locationRecord: RiderLocationRecord = {
    riderId,
    latitude: input.latitude,
    longitude: input.longitude,
    accuracyMeters: input.accuracyMeters,
    headingDegrees: input.headingDegrees,
    speedMps: input.speedMps,
    recordedAt: recordedAtIso,
    receivedAt: nowIso,
    activeDeliveryId: authoritativeDeliveryId,
    isStale: false,
  };

  // Broadcast to ops console & owning rider channel (never to unrelated riders/customers)
  publishRealtimeEvent('ops:dispatch', 'rider:location', { location: locationRecord });
  publishRealtimeEvent(`rider:${riderId}`, 'rider:location_ack', { location: locationRecord });

  // If rider is on an active delivery, update customer order ETA & publish to private order channel
  if (activeDelivery) {
    const dropoff = resolveOsogboAreaCoordinates(activeDelivery.delivery_area);
    const targetLat =
      activeDelivery.status === 'ASSIGNED' ? toNum(activeDelivery.business_lat) : dropoff.lat;
    const targetLng =
      activeDelivery.status === 'ASSIGNED' ? toNum(activeDelivery.business_lng) : dropoff.lng;
    const route = await estimateMotorcycleRoute(input.latitude, input.longitude, targetLat, targetLng);
    const estimatedMinutes = Math.max(1, Math.ceil(route.durationSeconds / 60));

    await db.execute(
      'UPDATE delivery_requests SET estimated_minutes = $1, updated_at = $2 WHERE id = $3',
      [estimatedMinutes, nowIso, activeDelivery.delivery_id],
    );

    publishRealtimeEvent(`order:${activeDelivery.order_id}`, 'delivery:rider_location', {
      orderId: activeDelivery.order_id,
      deliveryId: activeDelivery.delivery_id,
      latitude: input.latitude,
      longitude: input.longitude,
      headingDegrees: input.headingDegrees,
      estimatedMinutes,
      routeGeometry: route.geometry,
      recordedAt: recordedAtIso,
    });
  } else if (rider.availability_status === 'ONLINE') {
    const lastRecoveryMs = lastEscalatedRecoveryCheckByRider.get(riderId) ?? 0;
    const shouldCheckEscalated = prevWasMissingOrStale || nowMs - lastRecoveryMs >= ESCALATED_RECOVERY_THROTTLE_MS;
    if (shouldCheckEscalated) {
      lastEscalatedRecoveryCheckByRider.set(riderId, nowMs);
      const { dispatchWaitingEscalatedOrdersForRider } = await import('./riderService');
      const recoveredOrderIds = await dispatchWaitingEscalatedOrdersForRider(
        riderId,
        toBool(rider.is_demo),
        'gps_recovery',
      );
      if (recoveredOrderIds.length > 0) {
        emitStructuredLog('info', 'rider_gps_recovery_dispatched_orders', {
          tag: '[DISPATCH]',
          message: `[DISPATCH] Rider GPS update triggered auto-dispatch for ${recoveredOrderIds.length} waiting order(s)`,
          riderId,
          prevWasMissingOrStale,
          recoveredOrderIds,
        });
      }
    }
  }

  await flushRealtimeBroadcasts();

  return {
    accepted: true,
    deduplicated: false,
    location: locationRecord,
  };
}

export async function purgeExpiredLocationHistory(): Promise<number> {
  const cutoff = new Date(Date.now() - LOCATION_HISTORY_RETENTION_HOURS * 60 * 60 * 1000).toISOString();
  const res = await getDb().execute(
    'DELETE FROM rider_location_history WHERE received_at < $1',
    [cutoff],
  );
  return res.rowCount;
}
