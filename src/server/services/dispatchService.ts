import crypto from 'node:crypto';
import { isDemoDataEnabled } from '../config/demoConfig';
import { getAppEnvironment } from '../config/env';
import { getDb, toBool, toInt, toNum, withTransaction, type DbExecutor } from '../db/client';
import { isPostGisEnabled } from '../db/migrations';
import {
  isCanonicalDispatchRequiredColumn,
  isDispatchTargetTable,
  reconcileDispatchTableConstraints,
} from '../db/reconcileDispatchConstraints';
import {
  ConflictError,
  extractPgErrorDetails,
  ForbiddenError,
  NotFoundError,
} from '../middleware/errorHandler';
import { emitStructuredLog } from '../middleware/requestLogger';
import { createNotificationSafe } from './jobScheduler';
import { flushRealtimeBroadcasts, publishRealtimeEvent } from './realtimeService';
import { estimatePickupEtaMatrix, haversineDistanceMeters } from './routingService';
import { GPS_MAX_ACCURACY_METERS, RIDER_LOCATION_STALE_THRESHOLD_MS } from './locationService';
import { resolveOsogboAreaCoordinates } from '../../shared/stateMachines';
import type {
  AuthUser,
  DeliveryOfferRecord,
  DispatchCandidateDebug,
  DispatchCycleRecord,
  DispatchEligibilitySummary,
  DispatchExecutionResult,
  DispatchRuntimeConfigSummary,
  DispatchSource,
  OrderCategory,
} from '../../shared/types';

export const OSOGBO_DISPATCH_CENTER = { lat: 7.7725, lng: 4.552 };
export const DEFAULT_DISPATCH_MAX_RADIUS_KM = 10;
export const MAX_TESTING_RADIUS_KM = 20_000;

export interface DispatchConfig {
  waveRadiiMeters: [number, number, number, number];
  waveResponseWindowSeconds: [number, number, number, number];
  waveMaxOffers: [number, number, number, number];
  weights: {
    pickupEtaPerMinute: number;
    activeWorkloadPenalty: number;
    reliabilityDeclinePenalty: number;
    recentOfferPenalty: number;
    idleFairnessBonusPerMinute: number;
    maxIdleFairnessBonus: number;
  };
}

export const DEFAULT_DISPATCH_CONFIG: DispatchConfig = {
  waveRadiiMeters: [2000, 4000, 6000, 10000],
  waveResponseWindowSeconds: [45, 45, 60, 90],
  waveMaxOffers: [1, 2, 3, 4],
  weights: {
    pickupEtaPerMinute: 10,
    activeWorkloadPenalty: 35,
    reliabilityDeclinePenalty: 4,
    recentOfferPenalty: 12,
    idleFairnessBonusPerMinute: 0.4,
    maxIdleFairnessBonus: 12,
  },
};

export function isOutOfTownTestingEnabled(): boolean {
  return process.env.DISPATCH_OUT_OF_TOWN_TESTING?.trim().toLowerCase() === 'true';
}

export function getDispatchRuntimeConfig(): DispatchRuntimeConfigSummary {
  const outOfTownTestingEnabled = isOutOfTownTestingEnabled();
  const rawKm = process.env.DISPATCH_MAX_RADIUS_KM?.trim();
  const parsedKm = rawKm ? Number(rawKm) : NaN;
  const configuredKm =
    Number.isFinite(parsedKm) && parsedKm > 0
      ? Math.min(MAX_TESTING_RADIUS_KM, Math.max(1, parsedKm))
      : DEFAULT_DISPATCH_MAX_RADIUS_KM;

  const maxRadiusKm = outOfTownTestingEnabled
    ? Math.max(configuredKm, MAX_TESTING_RADIUS_KM)
    : configuredKm;

  return {
    defaultRadiusKm: DEFAULT_DISPATCH_MAX_RADIUS_KM,
    maxRadiusKm,
    outOfTownTestingEnabled,
    testingModeActive: outOfTownTestingEnabled || maxRadiusKm > DEFAULT_DISPATCH_MAX_RADIUS_KM,
  };
}

export function getConfiguredDispatchConfig(base: DispatchConfig = DEFAULT_DISPATCH_CONFIG): DispatchConfig {
  const runtime = getDispatchRuntimeConfig();
  const maxMeters = Math.round(runtime.maxRadiusKm * 1000);

  if (maxMeters === 10_000) {
    return base;
  }

  if (maxMeters <= base.waveRadiiMeters[3]) {
    return {
      ...base,
      waveRadiiMeters: [
        Math.min(base.waveRadiiMeters[0], maxMeters),
        Math.min(base.waveRadiiMeters[1], maxMeters),
        Math.min(base.waveRadiiMeters[2], maxMeters),
        maxMeters,
      ],
    };
  }

  const wave3Meters = Math.max(base.waveRadiiMeters[2], Math.round(maxMeters * 0.4));
  return {
    ...base,
    waveRadiiMeters: [
      base.waveRadiiMeters[0],
      base.waveRadiiMeters[2],
      Math.min(maxMeters, wave3Meters),
      maxMeters,
    ],
  };
}

function computeRiderEarningsKobo(deliveryFeeKobo: number, isEmergencyRescue: boolean): number {
  const base = Math.max(50000, Math.round((deliveryFeeKobo || 75000) * 0.8));
  return isEmergencyRescue ? base + 25000 : base;
}

export interface RiderEligibilityInput {
  riderId: string;
  riderName: string;
  verificationStatus: string;
  availabilityStatus: string;
  locationPermissionGranted: boolean;
  isDemo: boolean;
  activeDeliveryCount: number;
  latitude: number | null;
  longitude: number | null;
  accuracyMeters: number | null;
  receivedAt: string | null;
  priorPendingOrAcceptedCount?: number;
  priorDeclinedCount?: number;
  priorExpiredCount?: number;
}

/**
 * Single authoritative dispatch eligibility evaluator shared by BOTH
 * `dispatchOrderWave` and `getAdminDispatchOverview`, guaranteeing that Admin UI
 * and the Dispatch Engine never disagree on rider eligibility.
 */
export function evaluateRiderDispatchEligibility(
  rider: RiderEligibilityInput,
  context: {
    targetLat: number;
    targetLng: number;
    maxRadiusMeters: number;
    outOfTownTestingEnabled: boolean;
    demoDataEnabled: boolean;
    orderIsDemo?: boolean;
    appEnvironment?: string;
    excludeRiderId?: string;
    nowMs?: number;
  },
): DispatchEligibilitySummary & { straightLineMeters: number } {
  const nowMs = context.nowMs ?? Date.now();
  const appEnv = context.appEnvironment ?? getAppEnvironment();
  const reasons: string[] = [];

  if (rider.verificationStatus !== 'APPROVED') {
    reasons.push(`Not approved (${rider.verificationStatus})`);
  }
  if (rider.availabilityStatus !== 'ONLINE') {
    reasons.push(`Unavailable (${rider.availabilityStatus})`);
  }
  if (!rider.locationPermissionGranted) {
    reasons.push('Location permission not granted');
  }
  if (rider.activeDeliveryCount > 0) {
    reasons.push('Already on active delivery');
  }
  if (context.excludeRiderId && rider.riderId === context.excludeRiderId) {
    reasons.push('Excluded SOS/incident rider');
  }
  if ((rider.priorPendingOrAcceptedCount ?? 0) > 0) {
    reasons.push('Already has an active or accepted offer for this order');
  }
  if ((rider.priorDeclinedCount ?? 0) > 0) {
    reasons.push('Cooldown: declined this order');
  }

  // Strict demo/production pool isolation check
  if (!context.demoDataEnabled && rider.isDemo) {
    reasons.push('Demo rider excluded while ENABLE_DEMO_DATA=false');
  } else if (context.orderIsDemo !== undefined) {
    if (context.orderIsDemo && !rider.isDemo) {
      reasons.push('Demo order restricted to demo riders (real rider excluded)');
    } else if (!context.orderIsDemo && rider.isDemo && appEnv !== 'test') {
      reasons.push('Live customer order restricted to non-demo riders');
    }
  }

  let straightLineMeters = 0;
  let distanceFromOsogboMeters: number | null = null;
  let gpsFreshnessSeconds: number | null = null;
  let outsideDefaultOsogboRadius = false;

  if (rider.latitude === null || rider.longitude === null || !rider.receivedAt) {
    reasons.push('No GPS reading recorded');
  } else {
    const receivedMs = Date.parse(String(rider.receivedAt));
    if (Number.isNaN(receivedMs)) {
      reasons.push('Invalid GPS timestamp');
    } else {
      const ageMs = Math.max(0, nowMs - receivedMs);
      gpsFreshnessSeconds = Math.round(ageMs / 1000);
      if (ageMs > RIDER_LOCATION_STALE_THRESHOLD_MS) {
        reasons.push(`Stale GPS position (>5m old; ${Math.round(ageMs / 60_000)}m ago)`);
      }
    }

    const acc = rider.accuracyMeters ?? 999;
    if (acc > GPS_MAX_ACCURACY_METERS) {
      reasons.push(`Insufficient GPS accuracy (±${Math.round(acc)}m > ${GPS_MAX_ACCURACY_METERS}m)`);
    }

    straightLineMeters = Math.round(
      haversineDistanceMeters(rider.latitude, rider.longitude, context.targetLat, context.targetLng),
    );
    distanceFromOsogboMeters = Math.round(
      haversineDistanceMeters(
        rider.latitude,
        rider.longitude,
        OSOGBO_DISPATCH_CENTER.lat,
        OSOGBO_DISPATCH_CENTER.lng,
      ),
    );
    outsideDefaultOsogboRadius =
      distanceFromOsogboMeters > DEFAULT_DISPATCH_MAX_RADIUS_KM * 1000;

    if (!context.outOfTownTestingEnabled && straightLineMeters > context.maxRadiusMeters) {
      reasons.push(
        `Outside ${Math.round(context.maxRadiusMeters / 1000)}km dispatch radius (${(straightLineMeters / 1000).toFixed(1)}km away)`,
      );
    }
  }

  const eligible = reasons.length === 0;
  const testingModeApplied =
    eligible &&
    outsideDefaultOsogboRadius &&
    (context.outOfTownTestingEnabled ||
      context.maxRadiusMeters > DEFAULT_DISPATCH_MAX_RADIUS_KM * 1000);

  return {
    eligible,
    statusLabel: eligible
      ? testingModeApplied
        ? 'ELIGIBLE (OUT-OF-TOWN TESTING)'
        : 'ELIGIBLE FOR DISPATCH'
      : 'NOT ELIGIBLE',
    primaryReason: reasons[0] ?? null,
    reasons,
    distanceFromOsogboMeters,
    outsideDefaultOsogboRadius,
    gpsFreshnessSeconds,
    testingModeApplied,
    straightLineMeters,
  };
}

/**
 * Evaluates all riders in the database against the canonical dispatch eligibility rules.
 * Used by Operations Dispatch Overview so Admin UI shows true dispatch eligibility.
 */
export async function evaluateFleetDispatchEligibility(): Promise<{
  runtimeConfig: DispatchRuntimeConfigSummary;
  eligibilityByRiderId: Map<string, DispatchEligibilitySummary>;
}> {
  const db = getDb();
  const runtimeConfig = getDispatchRuntimeConfig();
  const demoEnabled = isDemoDataEnabled();
  const maxRadiusMeters = Math.round(runtimeConfig.maxRadiusKm * 1000);
  const nowMs = Date.now();

  const rowsRes = await db.query<{
    rider_id: string;
    full_name: string;
    verification_status: string;
    availability_status: string;
    location_permission_granted: boolean | number;
    is_demo: boolean | number;
    latitude: number | null;
    longitude: number | null;
    accuracy_meters: number | null;
    received_at: string | null;
    active_delivery_count: number;
  }>(
    `SELECT rp.id AS rider_id, rp.full_name, rp.verification_status, rp.availability_status,
            rp.location_permission_granted, rp.is_demo,
            rll.latitude, rll.longitude, rll.accuracy_meters, rll.received_at,
            (SELECT COUNT(*)::int FROM delivery_requests dr WHERE dr.rider_id = rp.id AND dr.status IN ('ASSIGNED','PICKED_UP','IN_TRANSIT')) AS active_delivery_count
     FROM rider_profiles rp
     LEFT JOIN rider_latest_location rll ON rll.rider_id = rp.id
     ${demoEnabled ? '' : 'WHERE rp.is_demo = FALSE'}`,
  );

  const eligibilityByRiderId = new Map<string, DispatchEligibilitySummary>();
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
        receivedAt: r.received_at ? String(r.received_at) : null,
      },
      {
        targetLat: OSOGBO_DISPATCH_CENTER.lat,
        targetLng: OSOGBO_DISPATCH_CENTER.lng,
        maxRadiusMeters,
        outOfTownTestingEnabled: runtimeConfig.outOfTownTestingEnabled,
        demoDataEnabled: demoEnabled,
        nowMs,
      },
    );
    eligibilityByRiderId.set(r.rider_id, {
      eligible: res.eligible,
      statusLabel: res.statusLabel,
      primaryReason: res.primaryReason,
      reasons: res.reasons,
      distanceFromOsogboMeters: res.distanceFromOsogboMeters,
      outsideDefaultOsogboRadius: res.outsideDefaultOsogboRadius,
      gpsFreshnessSeconds: res.gpsFreshnessSeconds,
      testingModeApplied: res.testingModeApplied,
    });
  }

  return { runtimeConfig, eligibilityByRiderId };
}

/**
 * Validates that an order is genuinely eligible for rider dispatch under Nítòsí's
 * food and pharmacy safety rules. Never bypasses pharmacist or prescription checks.
 */
async function loadEligibleOrderForDispatch(
  db: DbExecutor,
  orderId: string,
  options: { isEmergencyRescue?: boolean } = {},
) {
  const row = await db.queryOne<{
    id: string;
    order_number: string;
    order_category: OrderCategory;
    customer_id: string;
    business_id: string;
    business_name: string;
    business_area: string;
    business_address: string;
    business_lat: number;
    business_lng: number;
    fulfilment_method: string;
    delivery_area: string;
    delivery_address: string;
    delivery_fee_kobo: number;
    requires_pharmacist_confirmation: boolean | number;
    requires_prescription_validation: boolean | number;
    prescription_verified: boolean | number;
    status: string;
    payment_status: string;
    is_demo: boolean | number;
  }>(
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
    [orderId],
  );

  if (!row) throw new NotFoundError('Order not found for dispatch.');
  if (toBool(row.is_demo) && !isDemoDataEnabled()) {
    throw new ForbiddenError('Simulated/demo orders cannot be dispatched when ENABLE_DEMO_DATA=false.');
  }
  if (row.fulfilment_method !== 'DELIVERY') {
    throw new ConflictError('Collection orders cannot enter rider dispatch.');
  }
  if (row.payment_status !== 'PAID') {
    throw new ConflictError('Order payment must be PAID before dispatching a rider.');
  }
  if (row.order_category === 'PHARMACY') {
    if (toBool(row.requires_prescription_validation) && !toBool(row.prescription_verified)) {
      throw new ConflictError(
        'Pharmacy order cannot be dispatched until the pharmacist verifies the prescription.',
      );
    }
    if (row.status === 'AWAITING_PHARMACY_CONFIRMATION' || row.status === 'AWAITING_PRESCRIPTION_VERIFICATION') {
      throw new ConflictError('Pharmacy order is still awaiting pharmacist confirmation.');
    }
  }
  const allowedStatuses = options.isEmergencyRescue
    ? new Set(['READY', 'READY_FOR_DISPATCH', 'OUT_FOR_DELIVERY'])
    : new Set(['READY', 'READY_FOR_DISPATCH']);
  if (!allowedStatuses.has(row.status)) {
    throw new ConflictError(
      `Order status (${row.status}) must be READY or READY_FOR_DISPATCH before rider assignment.`,
    );
  }

  emitStructuredLog('info', 'dispatch_order_eligible', {
    tag: '[DISPATCH]',
    message: `[DISPATCH] Order eligible for dispatch (${row.order_number})`,
    orderId: row.id,
    orderNumber: row.order_number,
    orderCategory: row.order_category,
    deliveryStatus: row.status,
    isDemo: toBool(row.is_demo),
    isEmergencyRescue: Boolean(options.isEmergencyRescue),
  });

  return row;
}

/**
 * Queries candidate riders using PostGIS ST_DWithin when enabled on Supabase PostgreSQL,
 * or an indexed lat/lng bounding box + exact Haversine radius pre-filter in PGlite/PG,
 * then applies the single authoritative `evaluateRiderDispatchEligibility` rules.
 */
async function discoverGeographicCandidates(params: {
  orderId: string;
  orderIsDemo: boolean;
  pickupLat: number;
  pickupLng: number;
  radiusMeters: number;
  excludeRiderId?: string;
}): Promise<{
  candidates: Array<{
    riderId: string;
    riderName: string;
    latitude: number;
    longitude: number;
    accuracyMeters: number;
    receivedAt: string;
    availabilityStatus: string;
    idleSinceAt: string | null;
    declinedCount: number;
    expiredCount: number;
    priorExpiredForOrderCount: number;
    recentOffersCount: number;
    straightLineMeters: number;
    testingModeApplied: boolean;
  }>;
  exclusions: Array<{ riderId: string; riderName: string; reason: string; straightLineMeters: number }>;
}> {
  const db = getDb();
  const postGis = await isPostGisEnabled(db);
  const runtimeConfig = getDispatchRuntimeConfig();
  const demoEnabled = isDemoDataEnabled();
  const recentOfferCutoffIso = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const nowMs = Date.now();

  // Strictly isolate demo and real rider pools
  const demoFilterClause = !demoEnabled
    ? 'AND rp.is_demo = FALSE'
    : params.orderIsDemo
      ? 'AND rp.is_demo = TRUE'
      : getAppEnvironment() !== 'test'
        ? 'AND rp.is_demo = FALSE'
        : '';

  const skipSpatialBox = runtimeConfig.outOfTownTestingEnabled || params.radiusMeters >= 5_000_000;
  const latDelta = params.radiusMeters / 111_000;
  const lngDelta = params.radiusMeters / (111_000 * Math.max(0.2, Math.cos((params.pickupLat * Math.PI) / 180)));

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

  const spatialWhere = skipSpatialBox
    ? ''
    : postGis
      ? `AND (rll.geo_point IS NULL OR ST_DWithin(rll.geo_point, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, $5))`
      : `AND (rll.latitude IS NULL OR (rll.latitude BETWEEN $3 AND $4 AND rll.longitude BETWEEN $5 AND $6))`;

  const queryParams = skipSpatialBox
    ? [params.orderId, recentOfferCutoffIso]
    : postGis
      ? [params.orderId, recentOfferCutoffIso, params.pickupLng, params.pickupLat, params.radiusMeters]
      : [
          params.orderId,
          recentOfferCutoffIso,
          params.pickupLat - latDelta,
          params.pickupLat + latDelta,
          params.pickupLng - lngDelta,
          params.pickupLng + lngDelta,
        ];

  const rowsRes = await db.query<{
    rider_id: string;
    user_id: string;
    full_name: string;
    verification_status: string;
    availability_status: string;
    location_permission_granted: boolean | number;
    is_demo: boolean | number;
    idle_since_at: string | null;
    declined_offers_count: number;
    expired_offers_count: number;
    latitude: number | null;
    longitude: number | null;
    accuracy_meters: number | null;
    received_at: string | null;
    prior_pending_or_accepted_count: number;
    prior_declined_count: number;
    prior_expired_count: number;
    recent_offer_count: number;
    active_delivery_count: number;
  }>(
    `SELECT ${selectColumns}
     FROM rider_profiles rp
     LEFT JOIN rider_latest_location rll ON rll.rider_id = rp.id
     WHERE rp.verification_status = 'APPROVED'
       ${demoFilterClause}
       ${spatialWhere}`,
    queryParams,
  );

  const rawCandidates: Array<{
    riderId: string;
    riderName: string;
    latitude: number;
    longitude: number;
    accuracyMeters: number;
    receivedAt: string;
    availabilityStatus: string;
    idleSinceAt: string | null;
    declinedCount: number;
    expiredCount: number;
    priorExpiredForOrderCount: number;
    recentOffersCount: number;
    straightLineMeters: number;
    testingModeApplied: boolean;
  }> = [];
  const exclusions: Array<{ riderId: string; riderName: string; reason: string; straightLineMeters: number }> = [];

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
        priorExpiredCount: priorExpiredForOrderCount,
      },
      {
        targetLat: params.pickupLat,
        targetLng: params.pickupLng,
        maxRadiusMeters: params.radiusMeters,
        outOfTownTestingEnabled: runtimeConfig.outOfTownTestingEnabled,
        demoDataEnabled: demoEnabled,
        orderIsDemo: params.orderIsDemo,
        excludeRiderId: params.excludeRiderId,
        nowMs,
      },
    );

    emitStructuredLog('info', 'dispatch_rider_eligibility_evaluated', {
      tag: '[DISPATCH]',
      message: `[DISPATCH] Rider eligibility evaluated (${r.full_name}: ${evalRes.eligible ? 'ELIGIBLE' : evalRes.primaryReason})`,
      orderId: params.orderId,
      riderId: r.rider_id,
      userId: r.user_id,
      eligibilityResult: evalRes.eligible ? 'ELIGIBLE' : 'EXCLUDED',
      exclusionReason: evalRes.primaryReason,
      distanceMeters: evalRes.straightLineMeters,
      outsideDefaultOsogboRadius: evalRes.outsideDefaultOsogboRadius,
      gpsFreshnessSeconds: evalRes.gpsFreshnessSeconds,
      testingModeApplied: evalRes.testingModeApplied,
      priorExpiredForOrderCount,
    });

    if (!evalRes.eligible) {
      exclusions.push({
        riderId: r.rider_id,
        riderName: r.full_name,
        reason: evalRes.primaryReason || 'Ineligible for dispatch',
        straightLineMeters: evalRes.straightLineMeters,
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
      testingModeApplied: evalRes.testingModeApplied,
    });
  }

  return { candidates: rawCandidates, exclusions };
}

async function logDispatchAudit(
  db: DbExecutor,
  params: {
    dispatchCycleId: string;
    orderId: string;
    eventType: string;
    dispatchWave?: number;
    riderId?: string | null;
    details: Record<string, unknown>;
  },
): Promise<void> {
  await db.execute(
    `INSERT INTO dispatch_audit_events (id, dispatch_cycle_id, order_id, event_type, dispatch_wave, rider_id, details_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, NOW())`,
    [
      crypto.randomUUID(),
      params.dispatchCycleId,
      params.orderId,
      params.eventType,
      params.dispatchWave ?? null,
      params.riderId ?? null,
      JSON.stringify(params.details),
    ],
  );
}

async function buildPoolMismatchDiagnosticHint(
  db: DbExecutor,
  orderIsDemo: boolean,
  demoEnabled: boolean,
): Promise<string | null> {
  if (!demoEnabled) return null;
  const oppositeRes = await db.queryOne<{ c: number | string }>(
    `SELECT COUNT(*)::int AS c
     FROM rider_profiles
     WHERE verification_status = 'APPROVED'
       AND availability_status = 'ONLINE'
       AND is_demo = $1`,
    [!orderIsDemo],
  );
  const oppositeCount = toInt(oppositeRes?.c);
  if (oppositeCount === 0) return null;
  if (orderIsDemo) {
    return `Pool mismatch: ${oppositeCount} live APK rider(s) (is_demo=false) are ONLINE, but simulated demo orders (is_demo=true) cannot auto-dispatch to live riders. Switch Target Pool to "Live APK Riders" or dispatch a live order.`;
  }
  return `Pool mismatch: ${oppositeCount} demo rider(s) (is_demo=true) are ONLINE, but live orders (is_demo=false) only dispatch to verified live riders.`;
}

function mapPendingOfferRow(r: Record<string, unknown>): DeliveryOfferRecord {
  const dropoff = resolveOsogboAreaCoordinates(String(r.delivery_area));
  return {
    id: String(r.id),
    orderId: String(r.order_id),
    orderNumber: String(r.order_number),
    orderCategory: String(r.order_category) as OrderCategory,
    riderId: String(r.rider_id),
    dispatchCycleId: String(r.dispatch_cycle_id),
    dispatchWave: toInt(r.dispatch_wave),
    dispatchSource: (r.dispatch_source ? String(r.dispatch_source) : 'AUTO_WAVE') as DispatchSource,
    dispatchedByAdminId: r.dispatched_by_admin_id ? String(r.dispatched_by_admin_id) : null,
    status: String(r.status) as DeliveryOfferRecord['status'],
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
    estimatedEarningsKobo: toInt(r.estimated_earnings_kobo, 60000),
    isEmergencyRescue: toBool(r.is_emergency_rescue),
    rankingSummary: String(r.ranking_summary || ''),
    expiresAt: String(r.expires_at),
    createdAt: String(r.created_at),
    respondedAt: r.responded_at ? String(r.responded_at) : null,
    acceptedAt: r.accepted_at ? String(r.accepted_at) : null,
    declinedAt: r.declined_at ? String(r.declined_at) : null,
  };
}

async function runWithDispatchConstraintRecovery<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const pgDetails = extractPgErrorDetails(err);
    const pgCode = pgDetails.code;
    const isRecoverableNotNull =
      pgCode === '23502' &&
      isDispatchTargetTable(pgDetails.table) &&
      !isCanonicalDispatchRequiredColumn(pgDetails.table, pgDetails.column);
    const isRecoverableCheck = pgCode === '23514' && isDispatchTargetTable(pgDetails.table);
    const isRecoverableTrunc = pgCode === '22001' && isDispatchTargetTable(pgDetails.table);

    if (isRecoverableNotNull || isRecoverableCheck || isRecoverableTrunc) {
      await reconcileDispatchTableConstraints();
      return fn();
    }
    throw err;
  }
}

interface PersistDeliveryOfferTxParams {
  dispatchAttemptId: string;
  dispatchCycleId: string;
  order: {
    id: string;
    order_number: string;
    order_category: OrderCategory;
    business_name: string;
    business_area: string;
    business_address: string;
    business_lat: number | string;
    business_lng: number | string;
    delivery_area: string;
    delivery_address: string;
  };
  dropoff: { lat: number; lng: number };
  riderId: string;
  dispatchWave: number;
  dispatchSource: DispatchSource;
  dispatchedByAdminId: string | null;
  estimatedPickupSeconds: number;
  estimatedPickupDistanceMeters: number;
  estimatedEarningsKobo: number;
  isEmergencyRescue: boolean;
  rankingSummary: string;
  idempotencyKey: string;
  nowIso: string;
  expiresAtIso: string;
  onConflictDoNothing: boolean;
  auditEventType: 'OFFER_SENT' | 'MANUAL_OFFER_SENT';
  auditDetails: Record<string, unknown>;
}

async function persistDeliveryOfferTx(
  tx: DbExecutor,
  params: PersistDeliveryOfferTxParams,
): Promise<{ inserted: true; offer: DeliveryOfferRecord } | { inserted: false; offer: null }> {
  if (!params.dispatchCycleId || !params.order.id || !params.riderId) {
    throw new Error('Offer persistence requires dispatchCycleId, orderId, and riderId.');
  }
  if (!Number.isFinite(params.dispatchWave) || params.dispatchWave < 1) {
    throw new Error(`Invalid dispatchWave (${params.dispatchWave}) for offer persistence.`);
  }
  if (!Number.isFinite(params.estimatedEarningsKobo) || params.estimatedEarningsKobo < 0) {
    throw new Error(`Invalid estimatedEarningsKobo (${params.estimatedEarningsKobo}) for offer persistence.`);
  }

  const offerId = crypto.randomUUID();
  const insertSql = `INSERT INTO delivery_offers (
       id, dispatch_cycle_id, order_id, rider_id, dispatch_wave, dispatch_source, dispatched_by_admin_id,
       status, estimated_pickup_seconds, estimated_pickup_distance_meters, estimated_earnings_kobo,
       is_emergency_rescue, ranking_summary, idempotency_key, created_at, expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', $8, $9, $10, $11, $12, $13, $14, $15)${
       params.onConflictDoNothing ? '\n     ON CONFLICT DO NOTHING' : ''
     }`;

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
    params.expiresAtIso,
  ]);

  if (insertRes.rowCount === 0) {
    if (params.onConflictDoNothing) {
      return { inserted: false, offer: null };
    }
    throw new ConflictError('Failed to persist delivery offer in database (0 rows inserted).');
  }

  await tx.execute(
    `UPDATE rider_profiles
     SET operational_state = CASE WHEN availability_status = 'ONLINE' THEN 'OFFER_RECEIVED' ELSE operational_state END,
         updated_at = $1
     WHERE id = $2`,
    [params.nowIso, params.riderId],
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
      ...params.auditDetails,
    },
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
      status: 'PENDING',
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
      declinedAt: null,
    },
  };
}

/**
 * Executes or advances the wave-based dispatch engine for an eligible order and returns a
 * complete authoritative `DispatchExecutionResult` (including persisted offer count, failure reason,
 * and realtime broadcast outcome).
 */
export async function dispatchOrderWaveDetailed(
  orderId: string,
  options: {
    forceWave?: number;
    isEmergencyRescue?: boolean;
    excludeRiderId?: string;
    config?: DispatchConfig;
    dispatchSource?: DispatchSource;
    dispatchedByAdminId?: string | null;
  } = {},
): Promise<DispatchExecutionResult> {
  const dispatchAttemptId = crypto.randomUUID();
  const cfg = options.config ?? getConfiguredDispatchConfig();
  const runtimeConfig = getDispatchRuntimeConfig();
  const demoEnabled = isDemoDataEnabled();
  const dispatchSource: DispatchSource =
    options.dispatchSource ?? (options.isEmergencyRescue ? 'EMERGENCY_RESCUE' : 'AUTO_WAVE');
  const db = getDb();

  emitStructuredLog('info', 'dispatch_request_received', {
    tag: '[DISPATCH]',
    message: `[DISPATCH] Dispatch request received (${dispatchSource})`,
    dispatchAttemptId,
    orderId,
    dispatchSource,
    forceWave: options.forceWave ?? null,
    isEmergencyRescue: Boolean(options.isEmergencyRescue),
    outOfTownTestingEnabled: runtimeConfig.outOfTownTestingEnabled,
    maxRadiusKm: runtimeConfig.maxRadiusKm,
  });

  const order = await loadEligibleOrderForDispatch(db, orderId, {
    isEmergencyRescue: options.isEmergencyRescue,
  });
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Read-only pre-check before road ETA estimation so a downstream persistence failure
  // never leaves an orphaned dispatch_cycles row with next_wave_at = NULL.
  const preCheck = await withTransaction(async (tx) => {
    const existingDelivery = await tx.queryOne<{ id: string; rider_id: string | null; status: string }>(
      'SELECT id, rider_id, status FROM delivery_requests WHERE order_id = $1',
      [orderId],
    );
    if (
      existingDelivery &&
      existingDelivery.rider_id &&
      !options.isEmergencyRescue &&
      existingDelivery.status !== 'ISSUE_REPORTED'
    ) {
      throw new ConflictError('Order already has an assigned rider.');
    }

    const activePending = await tx.queryOne<{ c: number | string }>(
      `SELECT COUNT(*)::int AS c FROM delivery_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()`,
      [orderId],
    );
    const activePendingCount = toInt(activePending?.c);
    if (activePendingCount > 0 && !options.forceWave && !options.isEmergencyRescue) {
      return { skipDuplicate: true as const, activePendingCount, existingCycleId: null as string | null };
    }

    const cycle = await tx.queryOne<{
      id: string;
      current_wave: number;
      status: string;
      is_emergency_rescue: boolean | number;
      started_at: string;
    }>('SELECT id, current_wave, status, is_emergency_rescue, started_at FROM dispatch_cycles WHERE order_id = $1 LIMIT 1', [
      orderId,
    ]);

    const targetWave = options.forceWave ?? (cycle ? Math.min(4, toInt(cycle.current_wave) + 1) : 1);
    const waveIdx = Math.max(0, Math.min(3, targetWave - 1));
    const initialRadius = options.isEmergencyRescue
      ? cfg.waveRadiiMeters[Math.min(3, waveIdx + 1)]
      : cfg.waveRadiiMeters[waveIdx];

    return {
      skipDuplicate: false as const,
      activePendingCount,
      existingCycleId: cycle?.id ?? null,
      targetWave,
      waveIdx,
      initialRadius,
    };
  });

  if (preCheck.skipDuplicate) {
    emitStructuredLog('info', 'dispatch_duplicate_skipped', {
      tag: '[DISPATCH]',
      message: `[DISPATCH] Duplicate dispatch attempt skipped — ${preCheck.activePendingCount} active PENDING offer(s) already exist`,
      dispatchAttemptId,
      orderId,
      orderNumber: order.order_number,
      activePendingCount: preCheck.activePendingCount,
    });
    const cycleRecord = await getDispatchCycleByOrderId(orderId);
    return {
      dispatchAttemptId,
      orderId,
      orderNumber: order.order_number,
      outcome: 'DUPLICATE_SKIPPED_EXISTING_OFFER',
      dispatched: false,
      offersCreatedCount: 0,
      offersCreated: [],
      activePendingOffersCount: preCheck.activePendingCount,
      dispatchSource,
      realtimePublishedCount: 0,
      realtimeFailedCount: 0,
      warnings: [`${preCheck.activePendingCount} active PENDING offer(s) already exist for this order; duplicate dispatch skipped.`],
      failureReason: null,
      cycle: cycleRecord,
    };
  }

  const { existingCycleId, targetWave, waveIdx, initialRadius } = preCheck;
  const orderIsDemo = toBool(order.is_demo);

  emitStructuredLog('info', 'dispatch_process_started', {
    tag: '[DISPATCH]',
    message: `[DISPATCH] Dispatch process started (Wave ${targetWave}, source=${dispatchSource})`,
    dispatchAttemptId,
    orderId,
    orderNumber: order.order_number,
    dispatchCycleId: existingCycleId,
    dispatchWave: targetWave,
    dispatchSource,
    initialRadiusMeters: initialRadius,
    testingModeActive: runtimeConfig.testingModeActive,
    outOfTownTestingEnabled: runtimeConfig.outOfTownTestingEnabled,
  });

  // Progressive radius discovery outside lock
  let chosenRadius = initialRadius;
  let geoResult = await discoverGeographicCandidates({
    orderId,
    orderIsDemo,
    pickupLat: toNum(order.business_lat),
    pickupLng: toNum(order.business_lng),
    radiusMeters: chosenRadius,
    excludeRiderId: options.excludeRiderId,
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
        excludeRiderId: options.excludeRiderId,
      });
      if (geoResult.candidates.length > 0) break;
    }
  }

  emitStructuredLog('info', 'dispatch_candidates_identified', {
    tag: '[DISPATCH]',
    message: `[DISPATCH] Eligible rider candidates identified (${geoResult.candidates.length} eligible, ${geoResult.exclusions.length} excluded)`,
    dispatchAttemptId,
    orderId,
    dispatchCycleId: existingCycleId,
    dispatchWave: targetWave,
    chosenRadiusMeters: chosenRadius,
    eligibleCount: geoResult.candidates.length,
    excludedCount: geoResult.exclusions.length,
  });

  // Road-network ETA matrix ranking outside DB lock
  const etaMatrix = await estimatePickupEtaMatrix(
    geoResult.candidates.map((c) => ({
      riderId: c.riderId,
      latitude: c.latitude,
      longitude: c.longitude,
    })),
    toNum(order.business_lat),
    toNum(order.business_lng),
  );

  const scoredCandidates: DispatchCandidateDebug[] = geoResult.candidates.map((c) => {
    const route = etaMatrix.get(c.riderId)!;
    const etaMinutes = route.durationSeconds / 60;
    const pickupEtaCost = Math.round(etaMinutes * cfg.weights.pickupEtaPerMinute * 10) / 10;
    const workloadPenalty = 0;
    const reliabilityPenalty =
      Math.round((c.declinedCount * cfg.weights.reliabilityDeclinePenalty + c.expiredCount * 3) * 10) / 10;
    const recentOfferPenalty = Math.round(c.recentOffersCount * cfg.weights.recentOfferPenalty * 10) / 10;
    const idleMinutes = c.idleSinceAt ? Math.max(0, (nowMs - Date.parse(c.idleSinceAt)) / 60_000) : 0;
    const idleTimeFairnessBonus =
      Math.round(Math.min(cfg.weights.maxIdleFairnessBonus, idleMinutes * cfg.weights.idleFairnessBonusPerMinute) * 10) / 10;
    const candidateScore =
      Math.round((pickupEtaCost + workloadPenalty + reliabilityPenalty + recentOfferPenalty - idleTimeFairnessBonus) * 10) / 10;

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
      eligible: true,
    };
  });

  const priorExpiredMap = new Map(geoResult.candidates.map((c) => [c.riderId, c.priorExpiredForOrderCount]));
  scoredCandidates.sort((a, b) => {
    const aHasPriorExpired = (priorExpiredMap.get(a.riderId) ?? 0) > 0 ? 1 : 0;
    const bHasPriorExpired = (priorExpiredMap.get(b.riderId) ?? 0) > 0 ? 1 : 0;
    if (aHasPriorExpired !== bHasPriorExpired) return aHasPriorExpired - bHasPriorExpired;
    return a.candidateScore - b.candidateScore;
  });

  const excludedDebug: DispatchCandidateDebug[] = geoResult.exclusions.map((ex) => ({
    riderId: ex.riderId,
    riderName: ex.riderName,
    straightLineMeters: ex.straightLineMeters,
    roadEtaSeconds: 0,
    roadDistanceMeters: 0,
    routingProvider: 'OSOGBO_FALLBACK',
    usedFallback: false,
    pickupEtaCost: 0,
    workloadPenalty: 0,
    reliabilityPenalty: 0,
    recentOfferPenalty: 0,
    idleTimeFairnessBonus: 0,
    candidateScore: Number.MAX_SAFE_INTEGER,
    eligible: false,
    exclusionReason: ex.reason,
  }));

  const fullSnapshot = [...scoredCandidates, ...excludedDebug];
  const maxOffers = options.isEmergencyRescue ? 3 : cfg.waveMaxOffers[waveIdx];
  const selected = scoredCandidates.slice(0, maxOffers);
  const windowSec = cfg.waveResponseWindowSeconds[waveIdx];
  const expiresAtIso = new Date(nowMs + windowSec * 1000).toISOString();
  const earningsKobo = computeRiderEarningsKobo(toInt(order.delivery_fee_kobo), Boolean(options.isEmergencyRescue));
  const dropoff = resolveOsogboAreaCoordinates(order.delivery_area);

  const poolHint =
    selected.length === 0 ? await buildPoolMismatchDiagnosticHint(db, orderIsDemo, demoEnabled) : null;

  // Atomic commit phase under row locks — creates/updates dispatch_cycle and persists delivery_offers atomically
  let txOutcome;
  try {
    txOutcome = await runWithDispatchConstraintRecovery(() =>
      withTransaction(async (tx) => {
        const lockedOrder = await tx.queryOne<{ id: string; status: string }>(
          'SELECT id, status FROM orders WHERE id = $1 FOR UPDATE',
          [orderId],
        );
        if (!lockedOrder) {
          throw new NotFoundError('Order not found for dispatch.');
        }

        const lockedDelivery = await tx.queryOne<{ id: string; rider_id: string | null; status: string }>(
          'SELECT id, rider_id, status FROM delivery_requests WHERE order_id = $1 FOR UPDATE',
          [orderId],
        );
        if (
          lockedDelivery &&
          lockedDelivery.rider_id &&
          !options.isEmergencyRescue &&
          lockedDelivery.status !== 'ISSUE_REPORTED'
        ) {
          throw new ConflictError('Order already has an assigned rider.');
        }

        // If a concurrent dispatch already created active pending offers while we calculated ETA, skip safely
        const concurrentPending = await tx.queryOne<{ c: number | string }>(
          `SELECT COUNT(*)::int AS c FROM delivery_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()`,
          [orderId],
        );
        const concurrentPendingCount = toInt(concurrentPending?.c);
        if (concurrentPendingCount > 0 && !options.forceWave && !options.isEmergencyRescue) {
          const existingCycle = await tx.queryOne<{ id: string }>(
            'SELECT id FROM dispatch_cycles WHERE order_id = $1 LIMIT 1',
            [orderId],
          );
          return {
            skippedDuplicate: true as const,
            cycleId: existingCycle?.id ?? existingCycleId ?? '',
            escalatedReason: null as string | null,
            persistedOffers: [] as Array<{ offer: DeliveryOfferRecord; userId: string }>,
            activePendingCount: concurrentPendingCount,
          };
        }

        let lockedCycle = await tx.queryOne<{ id: string; current_wave: number }>(
          'SELECT id, current_wave FROM dispatch_cycles WHERE order_id = $1 FOR UPDATE',
          [orderId],
        );
        if (!lockedCycle) {
          const newCycleId = crypto.randomUUID();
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
              options.isEmergencyRescue ? 'EMERGENCY_RESCUE' : 'SEARCHING',
              Boolean(options.isEmergencyRescue),
              orderIsDemo,
              expiresAtIso,
              nowIso,
            ],
          );
          lockedCycle = (await tx.queryOne<{ id: string; current_wave: number }>(
            'SELECT id, current_wave FROM dispatch_cycles WHERE order_id = $1 FOR UPDATE',
            [orderId],
          ))!;
        }
        const activeCycleId = lockedCycle.id;

        const persistedOffers: Array<{ offer: DeliveryOfferRecord; userId: string }> = [];
        const liveExclusions = [...excludedDebug];

        if (selected.length > 0) {
          emitStructuredLog('info', 'dispatch_persistence_started', {
            tag: '[DISPATCH]',
            message: `[DISPATCH] Delivery offer persistence started (${selected.length} candidate(s))`,
            dispatchAttemptId,
            orderId,
            dispatchCycleId: activeCycleId,
            dispatchWave: targetWave,
            dispatchSource,
          });

          for (const candidate of selected) {
            const lockedRider = await tx.queryOne<{
              id: string;
              user_id: string;
              verification_status: string;
              availability_status: string;
            }>(
              `SELECT id, user_id, verification_status, availability_status
               FROM rider_profiles WHERE id = $1 FOR UPDATE`,
              [candidate.riderId],
            );

            if (
              !lockedRider ||
              lockedRider.verification_status !== 'APPROVED' ||
              lockedRider.availability_status !== 'ONLINE'
            ) {
              liveExclusions.push({
                ...candidate,
                eligible: false,
                candidateScore: Number.MAX_SAFE_INTEGER,
                exclusionReason: `State changed before lock (${lockedRider?.availability_status ?? 'MISSING'})`,
              });
              continue;
            }

            const busyCheck = await tx.queryOne<{ c: number | string }>(
              `SELECT COUNT(*)::int AS c FROM delivery_requests
               WHERE rider_id = $1 AND status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')`,
              [candidate.riderId],
            );
            if (toInt(busyCheck?.c) > 0) {
              liveExclusions.push({
                ...candidate,
                eligible: false,
                candidateScore: Number.MAX_SAFE_INTEGER,
                exclusionReason: 'Rider claimed another delivery before dispatch commit',
              });
              continue;
            }

            const existingRiderPending = await tx.queryOne<{ id: string }>(
              `SELECT id FROM delivery_offers
               WHERE order_id = $1 AND rider_id = $2 AND status = 'PENDING' LIMIT 1`,
              [orderId, candidate.riderId],
            );
            if (existingRiderPending) {
              continue;
            }

            emitStructuredLog('info', 'dispatch_rider_selected', {
              tag: '[DISPATCH]',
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
              score: candidate.candidateScore,
            });

            const priorCountRow = await tx.queryOne<{ c: number | string }>(
              `SELECT COUNT(*)::int AS c FROM delivery_offers WHERE dispatch_cycle_id = $1 AND dispatch_wave = $2 AND rider_id = $3`,
              [activeCycleId, targetWave, candidate.riderId],
            );
            const attemptSeq = toInt(priorCountRow?.c) + 1;
            const idempotencyKey = `offer:${activeCycleId}:w${targetWave}:a${attemptSeq}:${candidate.riderId}`;
            const rankingSummary = `Wave ${targetWave} · Road ETA ${Math.round(candidate.roadEtaSeconds / 60)}m (${candidate.routingProvider}) · Score ${candidate.candidateScore}`;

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
              auditEventType: 'OFFER_SENT',
              auditDetails: {
                roadEtaSeconds: candidate.roadEtaSeconds,
                straightLineMeters: candidate.straightLineMeters,
                score: candidate.candidateScore,
                usedFallback: candidate.usedFallback,
              },
            });

            if (!persisted.inserted) {
              emitStructuredLog('warn', 'dispatch_offer_persist_skipped', {
                tag: '[DISPATCH]',
                message: `[DISPATCH] Delivery offer database insert affected 0 rows (skipped broadcast)`,
                dispatchAttemptId,
                orderId,
                dispatchCycleId: activeCycleId,
                riderId: candidate.riderId,
                idempotencyKey,
              });
              continue;
            }

            persistedOffers.push({
              userId: lockedRider.user_id,
              offer: persisted.offer,
            });
          }
        }

        if (persistedOffers.length === 0) {
          const rejectionSummary = liveExclusions
            .map((ex) => `${ex.riderName}: ${ex.exclusionReason || 'Ineligible'}`)
            .slice(0, 3)
            .join('; ');
          const escalatedReason =
            poolHint ||
            (rejectionSummary
              ? `0 eligible riders matched (${rejectionSummary}).`
              : runtimeConfig.testingModeActive
                ? 'No eligible approved online riders with fresh GPS found.'
                : `No eligible approved online riders within ${Math.round(chosenRadius / 1000)}km search radius; escalated to Operations.`);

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
              new Date(nowMs + 30_000).toISOString(),
              escalatedReason,
              JSON.stringify(fullSnapshot),
              nowIso,
              activeCycleId,
            ],
          );

          await logDispatchAudit(tx, {
            dispatchCycleId: activeCycleId,
            orderId,
            eventType: 'DISPATCH_ESCALATED_NO_RIDERS',
            dispatchWave: targetWave,
            details: {
              dispatchAttemptId,
              chosenRadius,
              exclusionsCount: liveExclusions.length,
              escalatedReason,
            },
          });

          const activeRow = await tx.queryOne<{ c: number | string }>(
            `SELECT COUNT(*)::int AS c FROM delivery_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()`,
            [orderId],
          );

          return {
            skippedDuplicate: false as const,
            cycleId: activeCycleId,
            escalatedReason,
            persistedOffers: [],
            activePendingCount: toInt(activeRow?.c),
          };
        }

        const nextStatus = options.isEmergencyRescue ? 'EMERGENCY_RESCUE' : 'SEARCHING';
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
            targetWave >= 4 ? 'Wave 4 expanded search with Ops alert active.' : null,
            JSON.stringify(fullSnapshot),
            nowIso,
            activeCycleId,
          ],
        );

        const activeRow = await tx.queryOne<{ c: number | string }>(
          `SELECT COUNT(*)::int AS c FROM delivery_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()`,
          [orderId],
        );

        return {
          skippedDuplicate: false as const,
          cycleId: activeCycleId,
          escalatedReason: null as string | null,
          persistedOffers,
          activePendingCount: toInt(activeRow?.c),
        };
      }),
    );
  } catch (err) {
    const pg = extractPgErrorDetails(err);
    emitStructuredLog('error', 'dispatch_offer_persistence_failed', {
      tag: '[DISPATCH]',
      message: `[DISPATCH] Delivery offer persistence failed (${pg.code ? `PG_${pg.code}` : 'ERROR'}): ${
        err instanceof Error ? err.message : String(err)
      }`,
      dispatchAttemptId,
      orderId,
      orderNumber: order.order_number,
      dispatchCycleId: existingCycleId,
      dispatchWave: targetWave,
      dispatchSource,
      ...(pg.code ? { dbCode: pg.code } : {}),
      ...(pg.constraint ? { constraint: pg.constraint } : {}),
      ...(pg.table ? { table: pg.table } : {}),
      ...(pg.column ? { column: pg.column } : {}),
    });
    throw err;
  }

  if (txOutcome.skippedDuplicate) {
    emitStructuredLog('info', 'dispatch_duplicate_skipped', {
      tag: '[DISPATCH]',
      message: `[DISPATCH] Concurrent duplicate dispatch attempt skipped after lock`,
      dispatchAttemptId,
      orderId,
      orderNumber: order.order_number,
      activePendingCount: txOutcome.activePendingCount,
    });
    const cycleRecord = await getDispatchCycleByOrderId(orderId);
    return {
      dispatchAttemptId,
      orderId,
      orderNumber: order.order_number,
      outcome: 'DUPLICATE_SKIPPED_EXISTING_OFFER',
      dispatched: false,
      offersCreatedCount: 0,
      offersCreated: [],
      activePendingOffersCount: txOutcome.activePendingCount,
      dispatchSource,
      realtimePublishedCount: 0,
      realtimeFailedCount: 0,
      warnings: [`${txOutcome.activePendingCount} active PENDING offer(s) already exist for this order.`],
      failureReason: null,
      cycle: cycleRecord,
    };
  }

  let realtimePublishedCount = 0;
  let realtimeFailedCount = 0;
  const warnings: string[] = [];

  if (txOutcome.persistedOffers.length === 0) {
    emitStructuredLog('warn', 'dispatch_no_eligible_riders', {
      tag: '[DISPATCH]',
      message: `[DISPATCH] No eligible riders found (${txOutcome.escalatedReason})`,
      dispatchAttemptId,
      orderId,
      orderNumber: order.order_number,
      dispatchCycleId: txOutcome.cycleId,
      dispatchWave: targetWave,
      chosenRadiusMeters: chosenRadius,
      excludedCount: excludedDebug.length,
      reason: txOutcome.escalatedReason,
    });

    await publishRealtimeEvent('ops:dispatch', 'dispatch:escalated', {
      orderId,
      orderNumber: order.order_number,
      businessName: order.business_name,
      reason: txOutcome.escalatedReason,
    }).catch(() => false);
    await flushRealtimeBroadcasts();

    const cycleRecord = await getDispatchCycleByOrderId(orderId);
    return {
      dispatchAttemptId,
      orderId,
      orderNumber: order.order_number,
      outcome: 'ESCALATED_NO_ELIGIBLE_RIDERS',
      dispatched: false,
      offersCreatedCount: 0,
      offersCreated: [],
      activePendingOffersCount: txOutcome.activePendingCount,
      dispatchSource,
      realtimePublishedCount: 0,
      realtimeFailedCount: 0,
      warnings: txOutcome.escalatedReason ? [txOutcome.escalatedReason] : [],
      failureReason: txOutcome.escalatedReason ?? 'No eligible riders available for dispatch.',
      cycle: cycleRecord,
    };
  }

  for (const { offer, userId } of txOutcome.persistedOffers) {
    emitStructuredLog('info', 'dispatch_offer_created', {
      tag: '[DISPATCH]',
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
      expiresAt: offer.expiresAt,
    });
  }

  // Publish Realtime & Notifications strictly AFTER DB commit
  emitStructuredLog('info', 'dispatch_realtime_publication_started', {
    tag: '[DISPATCH]',
    message: `[DISPATCH] Realtime event publication started for ${txOutcome.persistedOffers.length} offer(s)`,
    dispatchAttemptId,
    orderId,
    dispatchCycleId: txOutcome.cycleId,
  });

  const riderPublishes = txOutcome.persistedOffers.map(async ({ offer, userId }) => {
    await createNotificationSafe({
      userId,
      title: options.isEmergencyRescue
        ? `URGENT Rescue Offer: ${order.order_number}`
        : `New Delivery Offer: ${order.order_number}`,
      message: `Pickup at ${order.business_name} (${Math.ceil(offer.estimatedPickupSeconds / 60)} min ride) -> ${order.delivery_area}`,
      category: 'ORDER',
    });

    return publishRealtimeEvent(`rider:${offer.riderId}`, 'offer:received', {
      offer,
      dispatchAttemptId,
    });
  });

  const opsPublish = publishRealtimeEvent('ops:dispatch', 'dispatch:wave_sent', {
    orderId,
    orderNumber: order.order_number,
    wave: targetWave,
    radiusMeters: chosenRadius,
    offersSent: txOutcome.persistedOffers.length,
    isEmergencyRescue: Boolean(options.isEmergencyRescue),
  });

  const settledRiderPublishes = await Promise.allSettled(riderPublishes);
  await Promise.allSettled([opsPublish]);
  await flushRealtimeBroadcasts();

  for (const res of settledRiderPublishes) {
    if (res.status === 'fulfilled' && res.value) {
      realtimePublishedCount += 1;
    } else {
      realtimeFailedCount += 1;
    }
  }

  if (realtimeFailedCount > 0) {
    const warnMsg = `Realtime push failed for ${realtimeFailedCount} rider(s); offer(s) remain persisted in DB for HTTP polling recovery.`;
    warnings.push(warnMsg);
    emitStructuredLog('warn', 'dispatch_realtime_publication_partial_failure', {
      tag: '[DISPATCH]',
      message: `[DISPATCH] ${warnMsg}`,
      dispatchAttemptId,
      orderId,
      realtimePublishedCount,
      realtimeFailedCount,
    });
  } else {
    emitStructuredLog('info', 'dispatch_realtime_publication_completed', {
      tag: '[DISPATCH]',
      message: `[DISPATCH] Realtime event publication completed (${realtimePublishedCount} rider(s))`,
      dispatchAttemptId,
      orderId,
      realtimePublishedCount,
    });
  }

  const cycleRecord = await getDispatchCycleByOrderId(orderId);
  const createdOffers = txOutcome.persistedOffers.map((p) => p.offer);
  return {
    dispatchAttemptId,
    orderId,
    orderNumber: order.order_number,
    outcome: 'OFFERS_PERSISTED',
    dispatched: true,
    offersCreatedCount: createdOffers.length,
    offersCreated: createdOffers,
    activePendingOffersCount: txOutcome.activePendingCount,
    dispatchSource,
    realtimePublishedCount,
    realtimeFailedCount,
    warnings,
    failureReason: null,
    cycle: cycleRecord,
  };
}

/**
 * Executes or advances the wave-based dispatch engine for an eligible order.
 * Supports initial Wave 1 dispatch, wave expansion (Waves 2..4), and high-priority
 * Emergency Rescue Dispatch. Concurrency-safe and idempotent against duplicate calls.
 */
export async function dispatchOrderWave(
  orderId: string,
  options: {
    forceWave?: number;
    isEmergencyRescue?: boolean;
    excludeRiderId?: string;
    config?: DispatchConfig;
    dispatchSource?: DispatchSource;
    dispatchedByAdminId?: string | null;
  } = {},
): Promise<DispatchCycleRecord> {
  const result = await dispatchOrderWaveDetailed(orderId, options);
  return result.cycle;
}

/**
 * Explicit authoritative Manual Admin Dispatch-to-Rider operation.
 * Re-validates order readiness, pharmacy/prescription gates, rider account approval,
 * availability, GPS freshness, pool isolation, and active radius/out-of-town rules,
 * persists a targeted PENDING `delivery_offers` row inside an ACID transaction,
 * and publishes `offer:received` strictly after commit.
 */
export async function manualDispatchOrderToRider(params: {
  orderId: string;
  riderId: string;
  adminActor: AuthUser;
  replacePendingOffers?: boolean;
  allowDeclineOverride?: boolean;
  expirySeconds?: number;
}): Promise<DispatchExecutionResult> {
  const dispatchAttemptId = crypto.randomUUID();
  const db = getDb();
  const runtimeConfig = getDispatchRuntimeConfig();
  const demoEnabled = isDemoDataEnabled();
  const maxRadiusMeters = Math.round(runtimeConfig.maxRadiusKm * 1000);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expirySeconds = Math.max(30, Math.min(300, params.expirySeconds ?? 90));
  const expiresAtIso = new Date(nowMs + expirySeconds * 1000).toISOString();

  emitStructuredLog('info', 'dispatch_manual_request_received', {
    tag: '[DISPATCH]',
    message: `[DISPATCH] Admin manual dispatch request received`,
    dispatchAttemptId,
    orderId: params.orderId,
    riderId: params.riderId,
    adminUserId: params.adminActor.id,
    replacePendingOffers: Boolean(params.replacePendingOffers),
    allowDeclineOverride: Boolean(params.allowDeclineOverride),
    outOfTownTestingEnabled: runtimeConfig.outOfTownTestingEnabled,
    maxRadiusKm: runtimeConfig.maxRadiusKm,
  });

  const order = await loadEligibleOrderForDispatch(db, params.orderId);
  const orderIsDemo = toBool(order.is_demo);

  // Inspect rider + location + prior offers before lock for road ETA & clear error feedback
  const riderPre = await db.queryOne<{
    id: string;
    user_id: string;
    full_name: string;
    verification_status: string;
    availability_status: string;
    location_permission_granted: boolean | number;
    is_demo: boolean | number;
    latitude: number | null;
    longitude: number | null;
    accuracy_meters: number | null;
    received_at: string | null;
    active_delivery_count: number;
    prior_declined_count: number;
  }>(
    `SELECT rp.id, rp.user_id, rp.full_name, rp.verification_status, rp.availability_status,
            rp.location_permission_granted, rp.is_demo,
            rll.latitude, rll.longitude, rll.accuracy_meters, rll.received_at,
            (SELECT COUNT(*)::int FROM delivery_requests dr WHERE dr.rider_id = rp.id AND dr.status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')) AS active_delivery_count,
            (SELECT COUNT(*)::int FROM delivery_offers df WHERE df.order_id = $1 AND df.rider_id = rp.id AND df.status = 'DECLINED') AS prior_declined_count
     FROM rider_profiles rp
     LEFT JOIN rider_latest_location rll ON rll.rider_id = rp.id
     WHERE rp.id = $2
     LIMIT 1`,
    [params.orderId, params.riderId],
  );

  if (!riderPre) {
    emitStructuredLog('warn', 'dispatch_manual_rider_not_found', {
      tag: '[DISPATCH]',
      message: `[DISPATCH] Manual dispatch rejected — target rider not found`,
      dispatchAttemptId,
      orderId: params.orderId,
      riderId: params.riderId,
    });
    throw new NotFoundError('Target rider profile not found.');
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
      priorDeclinedCount: params.allowDeclineOverride ? 0 : toInt(riderPre.prior_declined_count),
    },
    {
      targetLat: toNum(order.business_lat),
      targetLng: toNum(order.business_lng),
      maxRadiusMeters,
      outOfTownTestingEnabled: runtimeConfig.outOfTownTestingEnabled,
      demoDataEnabled: demoEnabled,
      orderIsDemo,
      nowMs,
    },
  );

  emitStructuredLog(evalPre.eligible ? 'info' : 'warn', 'dispatch_manual_rider_evaluated', {
    tag: '[DISPATCH]',
    message: `[DISPATCH] Manual rider eligibility evaluated (${riderPre.full_name}: ${evalPre.eligible ? 'ELIGIBLE' : evalPre.primaryReason})`,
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
    testingModeApplied: evalPre.testingModeApplied,
  });

  if (!evalPre.eligible) {
    throw new ConflictError(
      `Cannot dispatch ${order.order_number} to ${riderPre.full_name}: ${evalPre.reasons.join('; ')}.`,
    );
  }

  const etaMatrix = await estimatePickupEtaMatrix(
    [
      {
        riderId: riderPre.id,
        latitude: toNum(riderPre.latitude),
        longitude: toNum(riderPre.longitude),
      },
    ],
    toNum(order.business_lat),
    toNum(order.business_lng),
  );
  const route = etaMatrix.get(riderPre.id)!;
  const earningsKobo = computeRiderEarningsKobo(toInt(order.delivery_fee_kobo), false);
  const dropoff = resolveOsogboAreaCoordinates(order.delivery_area);

  emitStructuredLog('info', 'dispatch_manual_persistence_started', {
    tag: '[DISPATCH]',
    message: `[DISPATCH] Manual delivery offer persistence started (${order.order_number} -> ${riderPre.full_name})`,
    dispatchAttemptId,
    orderId: params.orderId,
    riderId: params.riderId,
  });

  let txResult;
  try {
    txResult = await runWithDispatchConstraintRecovery(() =>
      withTransaction(async (tx) => {
        const lockedOrder = await tx.queryOne<{ id: string; status: string; payment_status: string }>(
          'SELECT id, status, payment_status FROM orders WHERE id = $1 FOR UPDATE',
          [params.orderId],
        );
        if (!lockedOrder) throw new NotFoundError('Order not found for dispatch.');
        if (lockedOrder.payment_status !== 'PAID') {
          throw new ConflictError('Order payment must be PAID before dispatching a rider.');
        }
        if (lockedOrder.status !== 'READY' && lockedOrder.status !== 'READY_FOR_DISPATCH') {
          throw new ConflictError(
            `Order status (${lockedOrder.status}) must be READY or READY_FOR_DISPATCH before rider assignment.`,
          );
        }

        const lockedDelivery = await tx.queryOne<{ id: string; rider_id: string | null; status: string }>(
          'SELECT id, rider_id, status FROM delivery_requests WHERE order_id = $1 FOR UPDATE',
          [params.orderId],
        );
        if (lockedDelivery && lockedDelivery.rider_id && lockedDelivery.status !== 'ISSUE_REPORTED') {
          throw new ConflictError(`Order ${order.order_number} is already assigned to a rider.`);
        }

        const lockedRider = await tx.queryOne<{
          id: string;
          user_id: string;
          full_name: string;
          verification_status: string;
          availability_status: string;
          location_permission_granted: boolean | number;
          is_demo: boolean | number;
        }>(
          `SELECT id, user_id, full_name, verification_status, availability_status, location_permission_granted, is_demo
           FROM rider_profiles WHERE id = $1 FOR UPDATE`,
          [params.riderId],
        );
        if (!lockedRider) throw new NotFoundError('Target rider profile not found.');

        const lockedLoc = await tx.queryOne<{
          latitude: number;
          longitude: number;
          accuracy_meters: number;
          received_at: string;
        }>('SELECT latitude, longitude, accuracy_meters, received_at FROM rider_latest_location WHERE rider_id = $1', [
          params.riderId,
        ]);
        const activeBusy = await tx.queryOne<{ c: number | string }>(
          `SELECT COUNT(*)::int AS c FROM delivery_requests
           WHERE rider_id = $1 AND status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')`,
          [params.riderId],
        );
        const lockedDeclined = await tx.queryOne<{ c: number | string }>(
          `SELECT COUNT(*)::int AS c FROM delivery_offers
           WHERE order_id = $1 AND rider_id = $2 AND status = 'DECLINED'`,
          [params.orderId, params.riderId],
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
            priorDeclinedCount: params.allowDeclineOverride ? 0 : toInt(lockedDeclined?.c),
          },
          {
            targetLat: toNum(order.business_lat),
            targetLng: toNum(order.business_lng),
            maxRadiusMeters,
            outOfTownTestingEnabled: runtimeConfig.outOfTownTestingEnabled,
            demoDataEnabled: demoEnabled,
            orderIsDemo,
            nowMs,
          },
        );
        if (!evalLocked.eligible) {
          throw new ConflictError(
            `Rider ${lockedRider.full_name} became ineligible during dispatch: ${evalLocked.reasons.join('; ')}.`,
          );
        }

        // Lock any active PENDING offers on this order to prevent duplicate/concurrent dispatch
        const activeOffersRes = await tx.query<{ id: string; rider_id: string }>(
          `SELECT id, rider_id FROM delivery_offers
           WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()
           FOR UPDATE`,
          [params.orderId],
        );

        const sameRiderActive = activeOffersRes.rows.find((r) => r.rider_id === params.riderId);
        if (sameRiderActive) {
          throw new ConflictError(
            `An active pending offer already exists for ${lockedRider.full_name} on ${order.order_number}.`,
          );
        }

        const cancelledRiderIds: string[] = [];
        if (activeOffersRes.rows.length > 0) {
          if (!params.replacePendingOffers) {
            throw new ConflictError(
              `Order ${order.order_number} already has ${activeOffersRes.rows.length} active pending offer(s) for another rider. Enable "Replace active offers" to reassign.`,
            );
          }
          await tx.execute(
            `UPDATE delivery_offers
             SET status = 'CANCELLED', responded_at = $1
             WHERE order_id = $2 AND status = 'PENDING'`,
            [nowIso, params.orderId],
          );
          for (const row of activeOffersRes.rows) {
            cancelledRiderIds.push(row.rider_id);
            await tx.execute(
              `UPDATE rider_profiles
               SET operational_state = CASE WHEN operational_state = 'OFFER_RECEIVED' AND availability_status = 'ONLINE' THEN 'ONLINE_AVAILABLE' ELSE operational_state END,
                   updated_at = $1
               WHERE id = $2`,
              [nowIso, row.rider_id],
            );
          }
        }

        // Mark any already-expired stale PENDING offers for this order cleanly before inserting new offer
        await tx.execute(
          `UPDATE delivery_offers
           SET status = 'EXPIRED', responded_at = COALESCE(responded_at, $1)
           WHERE order_id = $2 AND status = 'PENDING' AND expires_at <= NOW()`,
          [nowIso, params.orderId],
        );

        let cycle = await tx.queryOne<{ id: string; current_wave: number; current_radius_meters: number }>(
          'SELECT id, current_wave, current_radius_meters FROM dispatch_cycles WHERE order_id = $1 FOR UPDATE',
          [params.orderId],
        );
        const targetWave = cycle ? Math.max(1, toInt(cycle.current_wave)) : 1;
        const appliedRadiusMeters = Math.max(
          cycle ? toInt(cycle.current_radius_meters) : 0,
          maxRadiusMeters,
          evalLocked.straightLineMeters,
        );

        const candidateSnapshot: DispatchCandidateDebug = {
          riderId: lockedRider.id,
          riderName: lockedRider.full_name,
          straightLineMeters: evalLocked.straightLineMeters,
          roadEtaSeconds: route.durationSeconds,
          roadDistanceMeters: route.distanceMeters,
          routingProvider: route.provider,
          usedFallback: route.usedFallback,
          pickupEtaCost: Math.round((route.durationSeconds / 60) * 100) / 10,
          workloadPenalty: 0,
          reliabilityPenalty: 0,
          recentOfferPenalty: 0,
          idleTimeFairnessBonus: 0,
          candidateScore: 0,
          eligible: true,
        };

        if (!cycle) {
          const cycleId = crypto.randomUUID();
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
              nowIso,
            ],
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
              cycle.id,
            ],
          );
        }

        const idempotencyKey = `manual:${cycle.id}:${params.riderId}:${dispatchAttemptId}`;
        const rankingSummary = `Manual Admin Dispatch (${params.adminActor.fullName}) · Road ETA ${Math.max(1, Math.round(route.durationSeconds / 60))}m (${route.provider})`;

        const persisted = await persistDeliveryOfferTx(tx, {
          dispatchAttemptId,
          dispatchCycleId: cycle.id,
          order,
          dropoff,
          riderId: params.riderId,
          dispatchWave: targetWave,
          dispatchSource: 'MANUAL_ADMIN',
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
          auditEventType: 'MANUAL_OFFER_SENT',
          auditDetails: {
            dispatchedByEmail: params.adminActor.email,
            straightLineMeters: evalLocked.straightLineMeters,
            appliedRadiusMeters,
            roadEtaSeconds: route.durationSeconds,
            outOfTownTestingEnabled: runtimeConfig.outOfTownTestingEnabled,
            replacedPendingOfferRiderIds: cancelledRiderIds,
          },
        });

        if (!persisted.inserted) {
          throw new ConflictError('Failed to persist delivery offer in database (0 rows inserted).');
        }

        const activeRow = await tx.queryOne<{ c: number | string }>(
          `SELECT COUNT(*)::int AS c FROM delivery_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()`,
          [params.orderId],
        );

        return {
          offer: persisted.offer,
          cycleId: cycle.id,
          riderUserId: lockedRider.user_id,
          riderName: lockedRider.full_name,
          cancelledRiderIds,
          activePendingCount: toInt(activeRow?.c),
          distanceMeters: evalLocked.straightLineMeters,
          appliedRadiusMeters,
        };
      }),
    );
  } catch (err) {
    const pg = extractPgErrorDetails(err);
    emitStructuredLog('error', 'dispatch_offer_persistence_failed', {
      tag: '[DISPATCH]',
      message: `[DISPATCH] Manual delivery offer persistence failed (${pg.code ? `PG_${pg.code}` : 'ERROR'}): ${
        err instanceof Error ? err.message : String(err)
      }`,
      dispatchAttemptId,
      orderId: params.orderId,
      orderNumber: order.order_number,
      riderId: params.riderId,
      dispatchSource: 'MANUAL_ADMIN',
      dispatchedByAdminId: params.adminActor.id,
      ...(pg.code ? { dbCode: pg.code } : {}),
      ...(pg.constraint ? { constraint: pg.constraint } : {}),
      ...(pg.table ? { table: pg.table } : {}),
      ...(pg.column ? { column: pg.column } : {}),
    });
    throw err;
  }

  emitStructuredLog('info', 'dispatch_manual_offer_persisted', {
    tag: '[DISPATCH]',
    message: `[DISPATCH] Delivery offer successfully persisted (${txResult.offer.id} -> ${txResult.riderName})`,
    dispatchAttemptId,
    orderId: params.orderId,
    orderNumber: order.order_number,
    dispatchCycleId: txResult.cycleId,
    offerId: txResult.offer.id,
    riderId: params.riderId,
    userId: txResult.riderUserId,
    dispatchSource: 'MANUAL_ADMIN',
    dispatchedByAdminId: params.adminActor.id,
    distanceMeters: txResult.distanceMeters,
    appliedRadiusMeters: txResult.appliedRadiusMeters,
  });

  // Post-commit notifications & realtime broadcasts
  await createNotificationSafe({
    userId: txResult.riderUserId,
    title: `Assigned Delivery Offer: ${order.order_number}`,
    message: `Dispatch assigned pickup at ${order.business_name} (${Math.max(1, Math.round(txResult.offer.estimatedPickupSeconds / 60))} min ride) -> ${order.delivery_area}`,
    category: 'ORDER',
  });

  emitStructuredLog('info', 'dispatch_realtime_publication_started', {
    tag: '[DISPATCH]',
    message: `[DISPATCH] Realtime event publication started for manual offer ${txResult.offer.id}`,
    dispatchAttemptId,
    orderId: params.orderId,
    offerId: txResult.offer.id,
    riderId: params.riderId,
  });

  const cancelPublishes = txResult.cancelledRiderIds.map((rid) =>
    publishRealtimeEvent(`rider:${rid}`, 'offer:cancelled', {
      orderId: params.orderId,
      reason: 'Dispatch reassigned this order.',
    }),
  );

  const riderPub = publishRealtimeEvent(`rider:${params.riderId}`, 'offer:received', {
    offer: txResult.offer,
    dispatchAttemptId,
  });
  const opsPub = publishRealtimeEvent('ops:dispatch', 'dispatch:wave_sent', {
    orderId: params.orderId,
    orderNumber: order.order_number,
    wave: txResult.offer.dispatchWave,
    radiusMeters: txResult.appliedRadiusMeters,
    offersSent: 1,
    dispatchSource: 'MANUAL_ADMIN',
  });

  const [riderPubRes] = await Promise.allSettled([riderPub, opsPub, ...cancelPublishes]);
  await flushRealtimeBroadcasts();

  const realtimeOk = riderPubRes.status === 'fulfilled' && Boolean(riderPubRes.value);
  const warnings: string[] = [];
  if (!realtimeOk) {
    const warn = 'Realtime push failed for rider; persisted PENDING offer remains retrievable via /api/rider/me and /jobs.';
    warnings.push(warn);
    emitStructuredLog('warn', 'dispatch_realtime_publication_failed', {
      tag: '[DISPATCH]',
      message: `[DISPATCH] ${warn}`,
      dispatchAttemptId,
      orderId: params.orderId,
      offerId: txResult.offer.id,
      riderId: params.riderId,
    });
  } else {
    emitStructuredLog('info', 'dispatch_realtime_publication_completed', {
      tag: '[DISPATCH]',
      message: `[DISPATCH] Realtime event publication completed for manual offer ${txResult.offer.id}`,
      dispatchAttemptId,
      orderId: params.orderId,
      offerId: txResult.offer.id,
      riderId: params.riderId,
    });
  }

  const cycleRecord = await getDispatchCycleByOrderId(params.orderId);
  return {
    dispatchAttemptId,
    orderId: params.orderId,
    orderNumber: order.order_number,
    outcome: 'OFFERS_PERSISTED',
    dispatched: true,
    offersCreatedCount: 1,
    offersCreated: [txResult.offer],
    activePendingOffersCount: txResult.activePendingCount,
    dispatchSource: 'MANUAL_ADMIN',
    realtimePublishedCount: realtimeOk ? 1 : 0,
    realtimeFailedCount: realtimeOk ? 0 : 1,
    warnings,
    failureReason: null,
    cycle: cycleRecord,
  };
}

export async function getDispatchCycleByOrderId(orderId: string): Promise<DispatchCycleRecord> {
  const row = await getDb().queryOne<{
    id: string;
    order_id: string;
    order_number: string;
    business_name: string;
    order_category: OrderCategory;
    current_wave: number;
    current_radius_meters: number;
    status: DispatchCycleRecord['status'];
    is_emergency_rescue: boolean | number;
    is_demo: boolean | number;
    started_at: string;
    next_wave_at: string | null;
    assigned_rider_id: string | null;
    assigned_at: string | null;
    escalation_reason: string | null;
    candidates_snapshot_json: unknown;
  }>(
    `SELECT dc.*, o.order_number, o.order_category, b.name AS business_name
     FROM dispatch_cycles dc
     JOIN orders o ON o.id = dc.order_id
     JOIN businesses b ON b.id = o.business_id
     WHERE dc.order_id = $1
     LIMIT 1`,
    [orderId],
  );
  if (!row) throw new NotFoundError('Dispatch cycle not found for this order.');
  const snapshot =
    typeof row.candidates_snapshot_json === 'string'
      ? (JSON.parse(row.candidates_snapshot_json) as DispatchCandidateDebug[])
      : ((row.candidates_snapshot_json as DispatchCandidateDebug[]) || []);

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
    candidatesSnapshot: snapshot,
  };
}

export async function listRiderPendingOffers(riderId: string): Promise<DeliveryOfferRecord[]> {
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
    [riderId],
  );

  return res.rows.map((r) => mapPendingOfferRow(r));
}

/**
 * Atomic, idempotent offer acceptance.
 * Uses PostgreSQL row-level locking (`SELECT ... FOR UPDATE`) + conditional `UPDATE`
 * inside a single ACID transaction so two riders accepting simultaneously can NEVER
 * claim the same delivery.
 */
export async function acceptDeliveryOffer(
  riderId: string,
  offerId: string,
): Promise<{
  deliveryId: string;
  orderId: string;
  orderNumber: string;
  alreadyAccepted: boolean;
}> {
  const nowIso = new Date().toISOString();

  const txResult = await withTransaction(async (tx) => {
    const rider = await tx.queryOne<{
      id: string;
      user_id: string;
      full_name: string;
      phone: string;
      verification_status: string;
      availability_status: string;
    }>(
      'SELECT id, user_id, full_name, phone, verification_status, availability_status FROM rider_profiles WHERE id = $1 FOR UPDATE',
      [riderId],
    );
    if (!rider) throw new NotFoundError('Rider profile not found.');
    if (rider.verification_status !== 'APPROVED') {
      throw new ForbiddenError('Only approved riders can accept delivery offers.');
    }

    const offer = await tx.queryOne<{
      id: string;
      dispatch_cycle_id: string;
      order_id: string;
      rider_id: string;
      status: string;
      expires_at: string;
      estimated_pickup_seconds: number;
      estimated_earnings_kobo: number;
      is_emergency_rescue: boolean | number;
    }>('SELECT * FROM delivery_offers WHERE id = $1 FOR UPDATE', [offerId]);

    if (!offer) throw new NotFoundError('Delivery offer not found.');
    if (offer.rider_id !== riderId) {
      throw new ForbiddenError('This delivery offer was not issued to your rider account.');
    }

    // Idempotent repeat call by the winning rider
    if (offer.status === 'ACCEPTED') {
      const existingReq = await tx.queryOne<{ id: string }>(
        'SELECT id FROM delivery_requests WHERE order_id = $1 AND rider_id = $2 LIMIT 1',
        [offer.order_id, riderId],
      );
      const ord = await tx.queryOne<{ order_number: string }>(
        'SELECT order_number FROM orders WHERE id = $1',
        [offer.order_id],
      );
      return {
        deliveryId: existingReq?.id || offer.order_id,
        orderId: offer.order_id,
        orderNumber: ord?.order_number || offer.order_id,
        alreadyAccepted: true,
        orderIsDemo: false,
        customerId: null as string | null,
        cancelledRiderIds: [] as string[],
        userId: rider.user_id,
        dispatchCycleId: offer.dispatch_cycle_id,
      };
    }

    if (offer.status !== 'PENDING') {
      emitStructuredLog('warn', 'dispatch_accept_rejected_status', {
        tag: '[DISPATCH]',
        message: `[DISPATCH] Rider accept rejected — offer status is ${offer.status}`,
        offerId,
        orderId: offer.order_id,
        riderId,
        userId: rider.user_id,
        offerStatus: offer.status,
      });
      throw new ConflictError(`This delivery is no longer available (offer status: ${offer.status}).`);
    }

    if (Date.parse(offer.expires_at) <= Date.now()) {
      await tx.execute(
        `UPDATE delivery_offers SET status = 'EXPIRED', responded_at = $1 WHERE id = $2 AND status = 'PENDING'`,
        [nowIso, offerId],
      );
      emitStructuredLog('warn', 'dispatch_accept_rejected_expired', {
        tag: '[DISPATCH]',
        message: `[DISPATCH] Rider accept rejected — offer expired`,
        offerId,
        orderId: offer.order_id,
        riderId,
        userId: rider.user_id,
      });
      throw new ConflictError('This delivery offer has expired.');
    }

    if (rider.availability_status !== 'ONLINE') {
      throw new ConflictError('You must be online and available to accept a new delivery offer.');
    }

    // Lock the order row so concurrent accepts on different wave offers serialize cleanly
    const order = await tx.queryOne<{
      id: string;
      order_number: string;
      customer_id: string;
      status: string;
      fulfilment_method: string;
      is_demo: boolean | number;
    }>('SELECT id, order_number, customer_id, status, fulfilment_method, is_demo FROM orders WHERE id = $1 FOR UPDATE', [
      offer.order_id,
    ]);
    if (!order) throw new NotFoundError('Order not found.');
    if (order.status === 'CANCELLED' || order.status === 'REJECTED' || order.status === 'DELIVERED') {
      throw new ConflictError(`Order ${order.order_number} is ${order.status} and cannot be assigned.`);
    }

    // Lock any existing delivery_requests row for this order
    const existingDelivery = await tx.queryOne<{ id: string; rider_id: string | null; status: string }>(
      'SELECT id, rider_id, status FROM delivery_requests WHERE order_id = $1 FOR UPDATE',
      [offer.order_id],
    );

    if (existingDelivery && existingDelivery.rider_id && existingDelivery.rider_id !== riderId) {
      if (existingDelivery.status !== 'ISSUE_REPORTED') {
        await tx.execute(
          `UPDATE delivery_offers SET status = 'CANCELLED', responded_at = $1 WHERE id = $2 AND status = 'PENDING'`,
          [nowIso, offerId],
        );
        emitStructuredLog('warn', 'dispatch_accept_rejected_already_claimed', {
          tag: '[DISPATCH]',
          message: `[DISPATCH] Rider accept rejected — delivery already claimed by another rider`,
          offerId,
          orderId: offer.order_id,
          riderId,
          userId: rider.user_id,
        });
        throw new ConflictError('Another rider already claimed this delivery.');
      }
    }

    // Conditional atomic claim of the offer
    const claimRes = await tx.execute(
      `UPDATE delivery_offers
       SET status = 'ACCEPTED', responded_at = $1, accepted_at = $1
       WHERE id = $2 AND rider_id = $3 AND status = 'PENDING' AND expires_at > NOW()`,
      [nowIso, offerId, riderId],
    );
    if (claimRes.rowCount === 0) {
      throw new ConflictError('This delivery offer is no longer available.');
    }

    // Cancel all other pending offers for this order
    const otherOffersRes = await tx.query<{ rider_id: string }>(
      `SELECT rider_id FROM delivery_offers WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'`,
      [offer.order_id, offerId],
    );
    await tx.execute(
      `UPDATE delivery_offers
       SET status = 'CANCELLED', responded_at = $1
       WHERE order_id = $2 AND id <> $3 AND status = 'PENDING'`,
      [nowIso, offer.order_id, offerId],
    );

    // Ensure delivery_requests row exists and atomically assign rider_id
    let deliveryId = existingDelivery?.id;
    const estMinutes = Math.max(5, Math.ceil(toInt(offer.estimated_pickup_seconds, 300) / 60) + 10);
    const nextEmergencyStatus = toBool(offer.is_emergency_rescue) ? 'RESCUE_ASSIGNED' : null;

    if (deliveryId) {
      await tx.execute(
        `UPDATE delivery_requests
         SET rider_id = $1, status = 'ASSIGNED', accepted_at = $2,
             estimated_minutes = $3, estimated_earnings_kobo = $4,
             emergency_status = $5, updated_at = $2
         WHERE id = $6`,
        [riderId, nowIso, estMinutes, offer.estimated_earnings_kobo, nextEmergencyStatus, deliveryId],
      );
    } else {
      deliveryId = crypto.randomUUID();
      await tx.execute(
        `INSERT INTO delivery_requests (
           id, order_id, partner_id, rider_id, status, estimated_minutes,
           is_approaching_destination, accepted_at, estimated_earnings_kobo, emergency_status, created_at, updated_at
         ) VALUES ($1, $2, NULL, $3, 'ASSIGNED', $4, FALSE, $5, $6, $7, $5, $5)`,
        [deliveryId, offer.order_id, riderId, estMinutes, nowIso, offer.estimated_earnings_kobo, nextEmergencyStatus],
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
      [nowIso, riderId],
    );

    await tx.execute(
      `UPDATE dispatch_cycles
       SET status = 'ASSIGNED', assigned_rider_id = $1, assigned_at = $2, next_wave_at = NULL, updated_at = $2
       WHERE id = $3`,
      [riderId, nowIso, offer.dispatch_cycle_id],
    );

    await tx.execute(
      `INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        crypto.randomUUID(),
        offer.order_id,
        order.status,
        `Rider ${rider.full_name} accepted dispatch and is riding to pickup.`,
        rider.full_name,
        nowIso,
      ],
    );

    await logDispatchAudit(tx, {
      dispatchCycleId: offer.dispatch_cycle_id,
      orderId: offer.order_id,
      eventType: 'OFFER_ACCEPTED_ATOMIC',
      riderId,
      details: { deliveryId, offerId },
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
      dispatchCycleId: offer.dispatch_cycle_id,
    };
  });

  if (!txResult.alreadyAccepted) {
    emitStructuredLog('info', 'dispatch_rider_accepted_delivery', {
      tag: '[DISPATCH]',
      message: `[DISPATCH] Rider accepted delivery & assignment persisted`,
      orderId: txResult.orderId,
      orderNumber: txResult.orderNumber,
      deliveryId: txResult.deliveryId,
      dispatchCycleId: txResult.dispatchCycleId,
      offerId,
      riderId,
      userId: txResult.userId,
      deliveryStatus: 'ASSIGNED',
    });

    if (txResult.customerId && !txResult.orderIsDemo) {
      await createNotificationSafe({
        userId: txResult.customerId,
        title: `Rider Assigned · ${txResult.orderNumber}`,
        message: 'Your Nítòsí rider is heading to the business for pickup. Live tracking is now active.',
        category: 'ORDER',
      });
    }

    const publishPromises: Promise<boolean>[] = [];
    for (const cancelledRiderId of txResult.cancelledRiderIds) {
      publishPromises.push(
        publishRealtimeEvent(`rider:${cancelledRiderId}`, 'offer:cancelled', {
          orderId: txResult.orderId,
          reason: 'Another rider accepted this delivery.',
        }),
      );
    }

    publishPromises.push(
      publishRealtimeEvent(`rider:${riderId}`, 'delivery:updated', {
        orderId: txResult.orderId,
        deliveryId: txResult.deliveryId,
        status: 'ASSIGNED',
      }),
      publishRealtimeEvent(`order:${txResult.orderId}`, 'delivery:assigned', {
        orderId: txResult.orderId,
        deliveryId: txResult.deliveryId,
        riderId,
      }),
      publishRealtimeEvent('ops:dispatch', 'dispatch:assigned', {
        orderId: txResult.orderId,
        orderNumber: txResult.orderNumber,
        riderId,
        deliveryId: txResult.deliveryId,
      }),
    );

    await Promise.allSettled(publishPromises);
    await flushRealtimeBroadcasts();
  }

  return {
    deliveryId: txResult.deliveryId,
    orderId: txResult.orderId,
    orderNumber: txResult.orderNumber,
    alreadyAccepted: txResult.alreadyAccepted,
  };
}

export async function declineDeliveryOffer(
  riderId: string,
  offerId: string,
  reason: string,
): Promise<{ declined: boolean; nextWaveTriggered: boolean }> {
  const nowIso = new Date().toISOString();

  const { orderId, cycleId } = await withTransaction(async (tx) => {
    const offer = await tx.queryOne<{
      id: string;
      dispatch_cycle_id: string;
      order_id: string;
      rider_id: string;
      status: string;
      dispatch_wave: number;
    }>('SELECT * FROM delivery_offers WHERE id = $1 FOR UPDATE', [offerId]);

    if (!offer) throw new NotFoundError('Delivery offer not found.');
    if (offer.rider_id !== riderId) throw new ForbiddenError('Not authorized to decline this offer.');
    if (offer.status !== 'PENDING') {
      throw new ConflictError(`Offer is already ${offer.status}.`);
    }

    await tx.execute(
      `UPDATE delivery_offers SET status = 'DECLINED', responded_at = $1, declined_at = $1 WHERE id = $2`,
      [nowIso, offerId],
    );

    await tx.execute(
      `UPDATE rider_profiles
       SET declined_offers_count = declined_offers_count + 1,
           operational_state = CASE WHEN availability_status = 'ONLINE' THEN 'ONLINE_AVAILABLE' ELSE operational_state END,
           updated_at = $1
       WHERE id = $2`,
      [nowIso, riderId],
    );

    await logDispatchAudit(tx, {
      dispatchCycleId: offer.dispatch_cycle_id,
      orderId: offer.order_id,
      eventType: 'OFFER_DECLINED',
      dispatchWave: offer.dispatch_wave,
      riderId,
      details: { reason, offerId },
    });

    return { orderId: offer.order_id, cycleId: offer.dispatch_cycle_id };
  });

  emitStructuredLog('info', 'dispatch_rider_declined_offer', {
    tag: '[DISPATCH]',
    message: `[DISPATCH] Rider declined offer`,
    orderId,
    dispatchCycleId: cycleId,
    offerId,
    riderId,
    reason,
  });

  // Check if any other PENDING offers remain in this wave; if 0 remain, advance wave immediately
  const remaining = await getDb().queryOne<{ c: number | string }>(
    `SELECT COUNT(*)::int AS c FROM delivery_offers WHERE dispatch_cycle_id = $1 AND status = 'PENDING'`,
    [cycleId],
  );
  let nextWaveTriggered = false;
  if (Number(remaining?.c ?? 0) === 0) {
    try {
      await dispatchOrderWave(orderId);
      nextWaveTriggered = true;
    } catch (err) {
      const pg = extractPgErrorDetails(err);
      emitStructuredLog('warn', 'dispatch_wave_advance_after_decline_failed', {
        tag: '[DISPATCH]',
        orderId,
        dispatchCycleId: cycleId,
        ...(pg.code ? { dbCode: pg.code } : {}),
        ...(pg.constraint ? { constraint: pg.constraint } : {}),
        ...(pg.table ? { table: pg.table } : {}),
        ...(pg.column ? { column: pg.column } : {}),
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { declined: true, nextWaveTriggered };
}

/**
 * Persistent PostgreSQL expiration & wave-expansion worker.
 * Safe across server restarts — never relies solely on in-memory setTimeout().
 */
export async function processExpiredDispatchOffers(): Promise<{
  expiredOffers: number;
  wavesAdvanced: number;
}> {
  const db = getDb();
  const nowIso = new Date().toISOString();

  const expiredRows = await withTransaction(async (tx) => {
    const res = await tx.query<{
      id: string;
      dispatch_cycle_id: string;
      order_id: string;
      rider_id: string;
      dispatch_wave: number;
    }>(
      `SELECT id, dispatch_cycle_id, order_id, rider_id, dispatch_wave
       FROM delivery_offers
       WHERE status = 'PENDING' AND expires_at <= NOW()
       LIMIT 50`,
    );

    for (const r of res.rows) {
      await tx.execute(
        `UPDATE delivery_offers SET status = 'EXPIRED', responded_at = $1 WHERE id = $2 AND status = 'PENDING'`,
        [nowIso, r.id],
      );
      await tx.execute(
        `UPDATE rider_profiles
         SET expired_offers_count = expired_offers_count + 1,
             operational_state = CASE WHEN operational_state = 'OFFER_RECEIVED' AND availability_status = 'ONLINE' THEN 'ONLINE_AVAILABLE' ELSE operational_state END,
             updated_at = $1
         WHERE id = $2`,
        [nowIso, r.rider_id],
      );
      await logDispatchAudit(tx, {
        dispatchCycleId: r.dispatch_cycle_id,
        orderId: r.order_id,
        eventType: 'OFFER_EXPIRED',
        dispatchWave: r.dispatch_wave,
        riderId: r.rider_id,
        details: { offerId: r.id },
      });

      emitStructuredLog('info', 'dispatch_offer_expired', {
        tag: '[DISPATCH]',
        message: `[DISPATCH] Offer expired`,
        offerId: r.id,
        orderId: r.order_id,
        dispatchCycleId: r.dispatch_cycle_id,
        riderId: r.rider_id,
        dispatchWave: r.dispatch_wave,
      });
    }
    return res.rows;
  });

  await Promise.allSettled(
    expiredRows.map((exp) =>
      publishRealtimeEvent(`rider:${exp.rider_id}`, 'offer:expired', {
        offerId: exp.id,
        orderId: exp.order_id,
      }),
    ),
  );

  const expiredCycleIds = Array.from(new Set(expiredRows.map((exp) => exp.dispatch_cycle_id)));

  // Advance any active cycles whose wave timer elapsed, whose last pending offer just expired,
  // or that were left stranded in SEARCHING/EMERGENCY_RESCUE with next_wave_at IS NULL and 0 pending offers
  const dueCycles = await db.query<{ id: string; order_id: string; is_emergency_rescue: boolean | number }>(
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
    [expiredCycleIds],
  );

  let wavesAdvanced = 0;
  for (const c of dueCycles.rows) {
    try {
      await dispatchOrderWave(c.order_id, {
        isEmergencyRescue: toBool(c.is_emergency_rescue),
      });
      wavesAdvanced += 1;
    } catch (err) {
      const pg = extractPgErrorDetails(err);
      emitStructuredLog('warn', 'dispatch_cycle_wave_advance_skipped', {
        tag: '[DISPATCH]',
        dispatchCycleId: c.id,
        orderId: c.order_id,
        ...(pg.code ? { dbCode: pg.code } : {}),
        ...(pg.constraint ? { constraint: pg.constraint } : {}),
        ...(pg.table ? { table: pg.table } : {}),
        ...(pg.column ? { column: pg.column } : {}),
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  await flushRealtimeBroadcasts();

  return { expiredOffers: expiredRows.length, wavesAdvanced };
}
