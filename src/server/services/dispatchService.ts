import crypto from 'node:crypto';
import { isDemoDataEnabled } from '../config/demoConfig';
import { getAppEnvironment } from '../config/env';
import { getDb, toBool, toInt, toNum, withTransaction, type DbExecutor } from '../db/client';
import { isPostGisEnabled } from '../db/migrations';
import { ConflictError, ForbiddenError, NotFoundError } from '../middleware/errorHandler';
import { emitStructuredLog } from '../middleware/requestLogger';
import { createNotificationSafe } from './jobScheduler';
import { publishRealtimeEvent } from './realtimeService';
import { estimatePickupEtaMatrix, haversineDistanceMeters } from './routingService';
import { GPS_MAX_ACCURACY_METERS, RIDER_LOCATION_STALE_THRESHOLD_MS } from './locationService';
import { resolveOsogboAreaCoordinates } from '../../shared/stateMachines';
import type {
  DeliveryOfferRecord,
  DispatchCandidateDebug,
  DispatchCycleRecord,
  OrderCategory,
} from '../../shared/types';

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

export function getConfiguredDispatchConfig(base: DispatchConfig = DEFAULT_DISPATCH_CONFIG): DispatchConfig {
  const rawKm = process.env.DISPATCH_MAX_RADIUS_KM?.trim();
  if (!rawKm) return base;

  const parsedKm = Number(rawKm);
  if (!Number.isFinite(parsedKm) || parsedKm <= 0) {
    return base;
  }

  const clampedKm = Math.min(500, Math.max(1, parsedKm));
  const maxMeters = Math.round(clampedKm * 1000);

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

  return row;
}

/**
 * Queries candidate riders using PostGIS ST_DWithin when enabled on Supabase PostgreSQL,
 * or an indexed lat/lng bounding box + exact Haversine radius pre-filter in PGlite/PG.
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
    recentOffersCount: number;
    straightLineMeters: number;
  }>;
  exclusions: Array<{ riderId: string; riderName: string; reason: string }>;
}> {
  const db = getDb();
  const postGis = await isPostGisEnabled(db);
  const staleCutoffIso = new Date(Date.now() - RIDER_LOCATION_STALE_THRESHOLD_MS).toISOString();
  const recentOfferCutoffIso = new Date(Date.now() - 30 * 60 * 1000).toISOString();

  // Strictly isolate demo and real rider pools:
  // - When demo mode is disabled, only non-demo riders are ever queried.
  // - When dispatching a demo order, only demo riders may receive offers.
  // - Outside Vitest integration tests, real orders only dispatch to non-demo riders.
  const demoFilterClause = !isDemoDataEnabled()
    ? 'AND rp.is_demo = FALSE'
    : params.orderIsDemo
      ? 'AND rp.is_demo = TRUE'
      : getAppEnvironment() !== 'test'
        ? 'AND rp.is_demo = FALSE'
        : '';

  // Bounding box degree deltas for fast B-tree index pre-filter when PostGIS isn't installed
  const latDelta = params.radiusMeters / 111_000;
  const lngDelta = params.radiusMeters / (111_000 * Math.max(0.2, Math.cos((params.pickupLat * Math.PI) / 180)));

  const rowsRes = await db.query<{
    rider_id: string;
    full_name: string;
    verification_status: string;
    availability_status: string;
    idle_since_at: string | null;
    declined_offers_count: number;
    expired_offers_count: number;
    latitude: number | null;
    longitude: number | null;
    accuracy_meters: number | null;
    received_at: string | null;
    prior_order_offer_count: number;
    recent_offer_count: number;
    active_delivery_count: number;
  }>(
    postGis
      ? `SELECT rp.id AS rider_id, rp.full_name, rp.verification_status, rp.availability_status,
                rp.idle_since_at, rp.declined_offers_count, rp.expired_offers_count,
                rll.latitude, rll.longitude, rll.accuracy_meters, rll.received_at,
                (SELECT COUNT(*)::int FROM delivery_offers do1 WHERE do1.order_id = $1 AND do1.rider_id = rp.id) AS prior_order_offer_count,
                (SELECT COUNT(*)::int FROM delivery_offers do2 WHERE do2.rider_id = rp.id AND do2.created_at >= $2) AS recent_offer_count,
                (SELECT COUNT(*)::int FROM delivery_requests dr WHERE dr.rider_id = rp.id AND dr.status IN ('ASSIGNED','PICKED_UP','IN_TRANSIT')) AS active_delivery_count
         FROM rider_profiles rp
         LEFT JOIN rider_latest_location rll ON rll.rider_id = rp.id
         WHERE rp.verification_status = 'APPROVED'
           ${demoFilterClause}
           AND (rll.geo_point IS NULL OR ST_DWithin(rll.geo_point, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, $5))`
      : `SELECT rp.id AS rider_id, rp.full_name, rp.verification_status, rp.availability_status,
                rp.idle_since_at, rp.declined_offers_count, rp.expired_offers_count,
                rll.latitude, rll.longitude, rll.accuracy_meters, rll.received_at,
                (SELECT COUNT(*)::int FROM delivery_offers do1 WHERE do1.order_id = $1 AND do1.rider_id = rp.id) AS prior_order_offer_count,
                (SELECT COUNT(*)::int FROM delivery_offers do2 WHERE do2.rider_id = rp.id AND do2.created_at >= $2) AS recent_offer_count,
                (SELECT COUNT(*)::int FROM delivery_requests dr WHERE dr.rider_id = rp.id AND dr.status IN ('ASSIGNED','PICKED_UP','IN_TRANSIT')) AS active_delivery_count
         FROM rider_profiles rp
         LEFT JOIN rider_latest_location rll ON rll.rider_id = rp.id
         WHERE rp.verification_status = 'APPROVED'
           ${demoFilterClause}
           AND (rll.latitude IS NULL OR (rll.latitude BETWEEN $3 AND $4 AND rll.longitude BETWEEN $5 AND $6))`,
    postGis
      ? [params.orderId, recentOfferCutoffIso, params.pickupLng, params.pickupLat, params.radiusMeters]
      : [
          params.orderId,
          recentOfferCutoffIso,
          params.pickupLat - latDelta,
          params.pickupLat + latDelta,
          params.pickupLng - lngDelta,
          params.pickupLng + lngDelta,
        ],
  );

  const candidates: Array<{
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
    recentOffersCount: number;
    straightLineMeters: number;
  }> = [];
  const exclusions: Array<{ riderId: string; riderName: string; reason: string }> = [];

  for (const r of rowsRes.rows) {
    if (params.excludeRiderId && r.rider_id === params.excludeRiderId) {
      exclusions.push({ riderId: r.rider_id, riderName: r.full_name, reason: 'Excluded SOS/incident rider' });
      continue;
    }
    if (r.availability_status !== 'ONLINE') {
      exclusions.push({
        riderId: r.rider_id,
        riderName: r.full_name,
        reason: `Unavailable (${r.availability_status})`,
      });
      continue;
    }
    if (toInt(r.active_delivery_count) > 0) {
      exclusions.push({ riderId: r.rider_id, riderName: r.full_name, reason: 'Already on active delivery' });
      continue;
    }
    if (toInt(r.prior_order_offer_count) > 0) {
      exclusions.push({
        riderId: r.rider_id,
        riderName: r.full_name,
        reason: 'Cooldown: already offered this order',
      });
      continue;
    }
    if (r.latitude === null || r.longitude === null || !r.received_at) {
      exclusions.push({ riderId: r.rider_id, riderName: r.full_name, reason: 'No GPS reading recorded' });
      continue;
    }
    if (r.received_at < staleCutoffIso) {
      exclusions.push({ riderId: r.rider_id, riderName: r.full_name, reason: 'Stale GPS position (>5m old)' });
      continue;
    }
    if (toNum(r.accuracy_meters, 999) > GPS_MAX_ACCURACY_METERS) {
      exclusions.push({ riderId: r.rider_id, riderName: r.full_name, reason: 'Insufficient GPS accuracy' });
      continue;
    }

    const straightLineMeters = Math.round(
      haversineDistanceMeters(toNum(r.latitude), toNum(r.longitude), params.pickupLat, params.pickupLng),
    );
    if (straightLineMeters > params.radiusMeters) {
      exclusions.push({
        riderId: r.rider_id,
        riderName: r.full_name,
        reason: `Outside ${params.radiusMeters}m search ring (${straightLineMeters}m)`,
      });
      continue;
    }

    candidates.push({
      riderId: r.rider_id,
      riderName: r.full_name,
      latitude: toNum(r.latitude),
      longitude: toNum(r.longitude),
      accuracyMeters: toNum(r.accuracy_meters),
      receivedAt: r.received_at,
      availabilityStatus: r.availability_status,
      idleSinceAt: r.idle_since_at,
      declinedCount: toInt(r.declined_offers_count),
      expiredCount: toInt(r.expired_offers_count),
      recentOffersCount: toInt(r.recent_offer_count),
      straightLineMeters,
    });
  }

  return { candidates, exclusions };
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

/**
 * Executes or advances the wave-based dispatch engine for an eligible order.
 * Supports initial Wave 1 dispatch, wave expansion (Waves 2..4), and high-priority
 * Emergency Rescue Dispatch.
 */
export async function dispatchOrderWave(
  orderId: string,
  options: {
    forceWave?: number;
    isEmergencyRescue?: boolean;
    excludeRiderId?: string;
    config?: DispatchConfig;
  } = {},
): Promise<DispatchCycleRecord> {
  const cfg = options.config ?? getConfiguredDispatchConfig();
  const db = getDb();
  const order = await loadEligibleOrderForDispatch(db, orderId, {
    isEmergencyRescue: options.isEmergencyRescue,
  });
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Check if already assigned to a rider (unless emergency rescue is explicitly reassigning)
  const existingDelivery = await db.queryOne<{ id: string; rider_id: string | null; status: string }>(
    'SELECT id, rider_id, status FROM delivery_requests WHERE order_id = $1 LIMIT 1',
    [orderId],
  );
  if (existingDelivery && existingDelivery.rider_id && !options.isEmergencyRescue && existingDelivery.status !== 'ISSUE_REPORTED') {
    throw new ConflictError('Order already has an assigned rider.');
  }

  let cycle = await db.queryOne<{
    id: string;
    current_wave: number;
    status: string;
    is_emergency_rescue: boolean | number;
    started_at: string;
  }>('SELECT * FROM dispatch_cycles WHERE order_id = $1 LIMIT 1', [orderId]);

  const targetWave = options.forceWave ?? (cycle ? Math.min(4, toInt(cycle.current_wave) + 1) : 1);
  const waveIdx = Math.max(0, Math.min(3, targetWave - 1));
  const initialRadius = options.isEmergencyRescue ? cfg.waveRadiiMeters[Math.min(3, waveIdx + 1)] : cfg.waveRadiiMeters[waveIdx];

  if (!cycle) {
    const cycleId = crypto.randomUUID();
    await db.execute(
      `INSERT INTO dispatch_cycles (
         id, order_id, current_wave, current_radius_meters, status, is_emergency_rescue, is_demo, started_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
      [
        cycleId,
        orderId,
        targetWave,
        initialRadius,
        options.isEmergencyRescue ? 'EMERGENCY_RESCUE' : 'SEARCHING',
        Boolean(options.isEmergencyRescue),
        toBool(order.is_demo),
        nowIso,
      ],
    );
    cycle = {
      id: cycleId,
      current_wave: targetWave,
      status: options.isEmergencyRescue ? 'EMERGENCY_RESCUE' : 'SEARCHING',
      is_emergency_rescue: Boolean(options.isEmergencyRescue),
      started_at: nowIso,
    };
  }

  const orderIsDemo = toBool(order.is_demo);

  // Progressive radius discovery if Wave 1 has 0 riders within initial 2km ring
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

  // Road-network ETA matrix ranking (never selects solely by straight-line distance)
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
    const workloadPenalty = 0; // Single-active-delivery policy already excludes busy riders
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

  scoredCandidates.sort((a, b) => a.candidateScore - b.candidateScore);

  const excludedDebug: DispatchCandidateDebug[] = geoResult.exclusions.map((ex) => ({
    riderId: ex.riderId,
    riderName: ex.riderName,
    straightLineMeters: 0,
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

  if (selected.length === 0) {
    // Escalate to Operations (Wave 4 / no candidates available) without silently dropping
    await db.execute(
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
        'No eligible approved online riders within search radius; escalated to Operations.',
        JSON.stringify(fullSnapshot),
        nowIso,
        cycle.id,
      ],
    );

    await logDispatchAudit(db, {
      dispatchCycleId: cycle.id,
      orderId,
      eventType: 'DISPATCH_ESCALATED_NO_RIDERS',
      dispatchWave: targetWave,
      details: { chosenRadius, exclusionsCount: excludedDebug.length },
    });

    publishRealtimeEvent('ops:dispatch', 'dispatch:escalated', {
      orderId,
      orderNumber: order.order_number,
      businessName: order.business_name,
      reason: `No eligible online riders within ${Math.round(chosenRadius / 1000)}km; manual or retry dispatch needed.`,
    });
  } else {
    const nextStatus = options.isEmergencyRescue ? 'EMERGENCY_RESCUE' : 'SEARCHING';
    await db.execute(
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
        cycle.id,
      ],
    );

    for (const candidate of selected) {
      const offerId = crypto.randomUUID();
      const idempotencyKey = `offer:${cycle.id}:w${targetWave}:${candidate.riderId}`;
      const rankingSummary = `Wave ${targetWave} · Road ETA ${Math.round(candidate.roadEtaSeconds / 60)}m (${candidate.routingProvider}) · Score ${candidate.candidateScore}`;

      await db.execute(
        `INSERT INTO delivery_offers (
           id, dispatch_cycle_id, order_id, rider_id, dispatch_wave, status,
           estimated_pickup_seconds, estimated_pickup_distance_meters, estimated_earnings_kobo,
           is_emergency_rescue, ranking_summary, idempotency_key, created_at, expires_at
         ) VALUES ($1, $2, $3, $4, $5, 'PENDING', $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [
          offerId,
          cycle.id,
          orderId,
          candidate.riderId,
          targetWave,
          candidate.roadEtaSeconds,
          candidate.roadDistanceMeters,
          earningsKobo,
          Boolean(options.isEmergencyRescue),
          rankingSummary,
          idempotencyKey,
          nowIso,
          expiresAtIso,
        ],
      );

      await db.execute(
        `UPDATE rider_profiles
         SET operational_state = CASE WHEN availability_status = 'ONLINE' THEN 'OFFER_RECEIVED' ELSE operational_state END,
             updated_at = $1
         WHERE id = $2`,
        [nowIso, candidate.riderId],
      );

      const offerPayload: DeliveryOfferRecord = {
        id: offerId,
        orderId,
        orderNumber: order.order_number,
        orderCategory: order.order_category,
        riderId: candidate.riderId,
        dispatchCycleId: cycle.id,
        dispatchWave: targetWave,
        status: 'PENDING',
        pickupBusinessName: order.business_name,
        pickupBusinessArea: order.business_area,
        pickupAddress: order.business_address,
        pickupLat: toNum(order.business_lat),
        pickupLng: toNum(order.business_lng),
        dropoffArea: order.delivery_area,
        dropoffAddress: order.delivery_address,
        dropoffLat: dropoff.lat,
        dropoffLng: dropoff.lng,
        estimatedPickupSeconds: candidate.roadEtaSeconds,
        estimatedPickupDistanceMeters: candidate.roadDistanceMeters,
        estimatedEarningsKobo: earningsKobo,
        isEmergencyRescue: Boolean(options.isEmergencyRescue),
        rankingSummary,
        expiresAt: expiresAtIso,
        createdAt: nowIso,
        respondedAt: null,
        acceptedAt: null,
        declinedAt: null,
      };

      publishRealtimeEvent(`rider:${candidate.riderId}`, 'offer:received', {
        offer: offerPayload,
      });

      const riderUser = await db.queryOne<{ user_id: string }>(
        'SELECT user_id FROM rider_profiles WHERE id = $1',
        [candidate.riderId],
      );
      if (riderUser) {
        await createNotificationSafe({
          userId: riderUser.user_id,
          title: options.isEmergencyRescue
            ? `URGENT Rescue Offer: ${order.order_number}`
            : `New Delivery Offer: ${order.order_number}`,
          message: `Pickup at ${order.business_name} (${Math.ceil(candidate.roadEtaSeconds / 60)} min ride) -> ${order.delivery_area}`,
          category: 'ORDER',
        });
      }

      await logDispatchAudit(db, {
        dispatchCycleId: cycle.id,
        orderId,
        eventType: 'OFFER_SENT',
        dispatchWave: targetWave,
        riderId: candidate.riderId,
        details: {
          roadEtaSeconds: candidate.roadEtaSeconds,
          straightLineMeters: candidate.straightLineMeters,
          score: candidate.candidateScore,
          usedFallback: candidate.usedFallback,
        },
      });
    }

    publishRealtimeEvent('ops:dispatch', 'dispatch:wave_sent', {
      orderId,
      orderNumber: order.order_number,
      wave: targetWave,
      radiusMeters: chosenRadius,
      offersSent: selected.length,
      isEmergencyRescue: Boolean(options.isEmergencyRescue),
    });
  }

  return getDispatchCycleByOrderId(orderId);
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

  return res.rows.map((r) => {
    const dropoff = resolveOsogboAreaCoordinates(String(r.delivery_area));
    return {
      id: String(r.id),
      orderId: String(r.order_id),
      orderNumber: String(r.order_number),
      orderCategory: String(r.order_category) as OrderCategory,
      riderId: String(r.rider_id),
      dispatchCycleId: String(r.dispatch_cycle_id),
      dispatchWave: toInt(r.dispatch_wave),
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
  });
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
      full_name: string;
      phone: string;
      verification_status: string;
      availability_status: string;
    }>(
      'SELECT id, full_name, phone, verification_status, availability_status FROM rider_profiles WHERE id = $1 FOR UPDATE',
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
      };
    }

    if (offer.status !== 'PENDING') {
      throw new ConflictError(`This delivery is no longer available (offer status: ${offer.status}).`);
    }

    if (Date.parse(offer.expires_at) <= Date.now()) {
      await tx.execute(
        `UPDATE delivery_offers SET status = 'EXPIRED', responded_at = $1 WHERE id = $2 AND status = 'PENDING'`,
        [nowIso, offerId],
      );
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
      // Allow reassignment ONLY if the previous delivery hit ISSUE_REPORTED (e.g., emergency rescue)
      if (existingDelivery.status !== 'ISSUE_REPORTED') {
        await tx.execute(
          `UPDATE delivery_offers SET status = 'CANCELLED', responded_at = $1 WHERE id = $2 AND status = 'PENDING'`,
          [nowIso, offerId],
        );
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
    };
  });

  if (!txResult.alreadyAccepted) {
    if (txResult.customerId && !txResult.orderIsDemo) {
      await createNotificationSafe({
        userId: txResult.customerId,
        title: `Rider Assigned · ${txResult.orderNumber}`,
        message: 'Your Nítòsí rider is heading to the business for pickup. Live tracking is now active.',
        category: 'ORDER',
      });
    }

    for (const cancelledRiderId of txResult.cancelledRiderIds) {
      publishRealtimeEvent(`rider:${cancelledRiderId}`, 'offer:cancelled', {
        orderId: txResult.orderId,
        reason: 'Another rider accepted this delivery.',
      });
    }

    publishRealtimeEvent(`order:${txResult.orderId}`, 'delivery:assigned', {
      orderId: txResult.orderId,
      deliveryId: txResult.deliveryId,
      riderId,
    });
    publishRealtimeEvent('ops:dispatch', 'dispatch:assigned', {
      orderId: txResult.orderId,
      orderNumber: txResult.orderNumber,
      riderId,
      deliveryId: txResult.deliveryId,
    });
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
      details: { reason },
    });

    return { orderId: offer.order_id, cycleId: offer.dispatch_cycle_id };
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
      emitStructuredLog('warn', 'dispatch_wave_advance_after_decline_failed', {
        orderId,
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
        details: {},
      });
    }
    return res.rows;
  });

  for (const exp of expiredRows) {
    publishRealtimeEvent(`rider:${exp.rider_id}`, 'offer:expired', {
      offerId: exp.id,
      orderId: exp.order_id,
    });
  }

  // Advance any SEARCHING / EMERGENCY_RESCUE cycles whose wave timer elapsed and have 0 pending offers
  const dueCycles = await db.query<{ order_id: string; is_emergency_rescue: boolean | number }>(
    `SELECT dc.order_id, dc.is_emergency_rescue
     FROM dispatch_cycles dc
     WHERE dc.status IN ('SEARCHING', 'EMERGENCY_RESCUE', 'ESCALATED_TO_OPS')
       AND dc.next_wave_at IS NOT NULL
       AND dc.next_wave_at <= NOW()
       AND NOT EXISTS (
         SELECT 1 FROM delivery_offers df
         WHERE df.dispatch_cycle_id = dc.id AND df.status = 'PENDING'
       )
     LIMIT 20`,
  );

  let wavesAdvanced = 0;
  for (const c of dueCycles.rows) {
    try {
      await dispatchOrderWave(c.order_id, {
        isEmergencyRescue: toBool(c.is_emergency_rescue),
      });
      wavesAdvanced += 1;
    } catch (err) {
      emitStructuredLog('warn', 'dispatch_cycle_wave_advance_skipped', {
        orderId: c.order_id,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { expiredOffers: expiredRows.length, wavesAdvanced };
}
