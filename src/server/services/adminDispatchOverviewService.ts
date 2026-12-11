import crypto from 'node:crypto';
import { isDemoDataEnabled } from '../config/demoConfig';
import { getDb, toBool, toInt, toNum } from '../db/client';
import { isPostGisEnabled } from '../db/migrations';
import { ForbiddenError, NotFoundError, ConflictError } from '../middleware/errorHandler';
import { listEmergencyIncidents, reportRiderEmergency } from './emergencyService';
import { acceptDeliveryOffer, dispatchOrderWaveDetailed, evaluateFleetDispatchEligibility } from './dispatchService';
import { mapRiderProfileRow } from './riderService';
import { RIDER_LOCATION_STALE_THRESHOLD_MS } from './locationService';
import { estimateMotorcycleRoute } from './routingService';
import { canSubscribeToChannel, getRealtimeServerDiagnosticsWithRls } from './realtimeService';
import { resolveOsogboAreaCoordinates } from '../../shared/stateMachines';
import type { AuthUser, DispatchCandidateDebug } from '../../shared/types';

export async function getAdminDispatchOverview() {
  const db = getDb();
  const [postGisEnabled, fleetEligibility] = await Promise.all([
    isPostGisEnabled(db),
    evaluateFleetDispatchEligibility(),
  ]);
  const demoEnabled = isDemoDataEnabled();
  const nowMs = Date.now();

  const ridersRes = await db.query(
    `SELECT rp.*, u.email,
            rll.latitude AS loc_lat, rll.longitude AS loc_lng,
            rll.accuracy_meters AS loc_acc, rll.heading_degrees AS loc_heading,
            rll.speed_mps AS loc_speed, rll.recorded_at AS loc_recorded_at,
            rll.received_at AS loc_received_at, rll.active_delivery_id AS loc_delivery_id
     FROM rider_profiles rp
     JOIN users u ON u.id = rp.user_id
     LEFT JOIN rider_latest_location rll ON rll.rider_id = rp.id
     ${demoEnabled ? '' : 'WHERE rp.is_demo = FALSE'}
     ORDER BY CASE rp.verification_status
       WHEN 'PENDING_REVIEW' THEN 0
       WHEN 'APPROVED' THEN 1
       WHEN 'REJECTED' THEN 2
       WHEN 'SUSPENDED' THEN 3
       ELSE 4 END,
       rp.updated_at DESC`,
  );

  const docsRes = await db.query(
    `SELECT id, rider_id, document_type, original_filename, mime_type, size_bytes, verification_status, rejection_reason, created_at
     FROM rider_verification_documents
     ORDER BY created_at DESC`,
  );
  const docsByRider = new Map<string, Array<Record<string, unknown>>>();
  for (const d of docsRes.rows) {
    const rid = String(d.rider_id);
    if (!docsByRider.has(rid)) docsByRider.set(rid, []);
    docsByRider.get(rid)!.push({
      id: String(d.id),
      riderId: rid,
      documentType: String(d.document_type),
      originalFilename: String(d.original_filename),
      mimeType: String(d.mime_type),
      sizeBytes: toInt(d.size_bytes),
      verificationStatus: String(d.verification_status),
      rejectionReason: d.rejection_reason ? String(d.rejection_reason) : null,
      createdAt: String(d.created_at),
    });
  }

  const activeDeliveriesRes = await db.query(
    `SELECT dr.id AS delivery_id, dr.order_id, dr.rider_id, dr.status AS delivery_status,
            dr.estimated_minutes, o.order_number, o.delivery_area, o.delivery_address,
            b.name AS business_name, b.latitude AS pickup_lat, b.longitude AS pickup_lng
     FROM delivery_requests dr
     JOIN orders o ON o.id = dr.order_id
     JOIN businesses b ON b.id = o.business_id
     WHERE dr.rider_id IS NOT NULL
       AND dr.status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')
       ${demoEnabled ? '' : 'AND o.is_demo = FALSE'}`,
  );
  const activeDeliveryByRider = new Map<string, Record<string, unknown>>();
  for (const ad of activeDeliveriesRes.rows) {
    const dropoff = resolveOsogboAreaCoordinates(String(ad.delivery_area));
    activeDeliveryByRider.set(String(ad.rider_id), {
      deliveryId: String(ad.delivery_id),
      orderId: String(ad.order_id),
      orderNumber: String(ad.order_number),
      deliveryStatus: String(ad.delivery_status),
      estimatedMinutes: toInt(ad.estimated_minutes),
      businessName: String(ad.business_name),
      pickupLat: toNum(ad.pickup_lat),
      pickupLng: toNum(ad.pickup_lng),
      deliveryArea: String(ad.delivery_area),
      deliveryAddress: String(ad.delivery_address),
      dropoffLat: dropoff.lat,
      dropoffLng: dropoff.lng,
    });
  }

  const riders = ridersRes.rows.map((r) => {
    const profile = mapRiderProfileRow(r);
    const hasLoc = r.loc_lat !== null && r.loc_lng !== null && r.loc_received_at;
    const isStale = hasLoc
      ? nowMs - Date.parse(String(r.loc_received_at)) > RIDER_LOCATION_STALE_THRESHOLD_MS
      : true;

    return {
      ...profile,
      latestLocation: hasLoc
        ? {
            riderId: profile.id,
            latitude: toNum(r.loc_lat),
            longitude: toNum(r.loc_lng),
            accuracyMeters: toNum(r.loc_acc, 15),
            headingDegrees: r.loc_heading !== null ? toNum(r.loc_heading) : null,
            speedMps: r.loc_speed !== null ? toNum(r.loc_speed) : null,
            recordedAt: String(r.loc_recorded_at),
            receivedAt: String(r.loc_received_at),
            activeDeliveryId: r.loc_delivery_id ? String(r.loc_delivery_id) : null,
            isStale,
          }
        : null,
      documents: docsByRider.get(profile.id) || [],
      activeDelivery: activeDeliveryByRider.get(profile.id) || null,
      dispatchEligibility: fleetEligibility.eligibilityByRiderId.get(profile.id),
    };
  });

  const cyclesRes = await db.query(
    `SELECT dc.*, o.order_number, o.order_category, o.delivery_area, o.delivery_address,
            o.is_demo AS order_is_demo,
            b.name AS business_name, b.latitude AS pickup_lat, b.longitude AS pickup_lng
     FROM dispatch_cycles dc
     JOIN orders o ON o.id = dc.order_id
     JOIN businesses b ON b.id = o.business_id
     ${demoEnabled ? '' : 'WHERE dc.is_demo = FALSE AND o.is_demo = FALSE'}
     ORDER BY CASE WHEN dc.status IN ('EMERGENCY_RESCUE', 'ESCALATED_TO_OPS', 'SEARCHING') THEN 0 ELSE 1 END,
              dc.updated_at DESC
     LIMIT 25`,
  );

  const offersRes = await db.query(
    `SELECT df.*, rp.full_name AS rider_name
     FROM delivery_offers df
     JOIN rider_profiles rp ON rp.id = df.rider_id
     ORDER BY df.created_at DESC
     LIMIT 80`,
  );
  const offersByCycle = new Map<string, Array<Record<string, unknown>>>();
  for (const o of offersRes.rows) {
    const cid = String(o.dispatch_cycle_id);
    if (!offersByCycle.has(cid)) offersByCycle.set(cid, []);
    offersByCycle.get(cid)!.push({
      id: String(o.id),
      riderId: String(o.rider_id),
      riderName: String(o.rider_name),
      dispatchWave: toInt(o.dispatch_wave),
      dispatchSource: o.dispatch_source ? String(o.dispatch_source) : 'AUTO_WAVE',
      dispatchedByAdminId: o.dispatched_by_admin_id ? String(o.dispatched_by_admin_id) : null,
      status: String(o.status),
      estimatedPickupSeconds: toInt(o.estimated_pickup_seconds),
      estimatedPickupDistanceMeters: toInt(o.estimated_pickup_distance_meters),
      estimatedEarningsKobo: toInt(o.estimated_earnings_kobo, 60000),
      isEmergencyRescue: toBool(o.is_emergency_rescue),
      rankingSummary: String(o.ranking_summary || ''),
      expiresAt: String(o.expires_at),
      createdAt: String(o.created_at),
    });
  }

  const cycles = cyclesRes.rows.map((c) => {
    const dropoff = resolveOsogboAreaCoordinates(String(c.delivery_area));
    const snapshot =
      typeof c.candidates_snapshot_json === 'string'
        ? (JSON.parse(c.candidates_snapshot_json) as DispatchCandidateDebug[])
        : ((c.candidates_snapshot_json as DispatchCandidateDebug[]) || []);

    return {
      id: String(c.id),
      orderId: String(c.order_id),
      orderNumber: String(c.order_number),
      orderCategory: String(c.order_category),
      businessName: String(c.business_name),
      pickupLat: toNum(c.pickup_lat),
      pickupLng: toNum(c.pickup_lng),
      deliveryArea: String(c.delivery_area),
      deliveryAddress: String(c.delivery_address),
      dropoffLat: dropoff.lat,
      dropoffLng: dropoff.lng,
      currentWave: toInt(c.current_wave),
      currentRadiusMeters: toInt(c.current_radius_meters),
      status: String(c.status),
      isEmergencyRescue: toBool(c.is_emergency_rescue),
      isDemo: toBool(c.is_demo) || toBool(c.order_is_demo),
      startedAt: String(c.started_at),
      nextWaveAt: c.next_wave_at ? String(c.next_wave_at) : null,
      assignedRiderId: c.assigned_rider_id ? String(c.assigned_rider_id) : null,
      assignedAt: c.assigned_at ? String(c.assigned_at) : null,
      escalationReason: c.escalation_reason ? String(c.escalation_reason) : null,
      candidatesSnapshot: snapshot,
      offers: offersByCycle.get(String(c.id)) || [],
    };
  });

  const auditRes = await db.query(
    `SELECT dae.*, o.order_number, rp.full_name AS rider_name
     FROM dispatch_audit_events dae
     LEFT JOIN orders o ON o.id = dae.order_id
     LEFT JOIN rider_profiles rp ON rp.id = dae.rider_id
     ${demoEnabled ? '' : 'WHERE COALESCE(o.is_demo, FALSE) = FALSE AND COALESCE(rp.is_demo, FALSE) = FALSE'}
     ORDER BY dae.created_at DESC
     LIMIT 50`,
  );

  const businessesRes = await db.query(
    `SELECT id, name, type, area, address, latitude, longitude, phone, is_demo
     FROM businesses
     WHERE verification_status = 'VERIFIED'
       ${demoEnabled ? '' : 'AND is_demo = FALSE'}
     ORDER BY name ASC`,
  );

  const ordersRes = await db.query(
    `SELECT o.id, o.order_number, o.order_category, o.status, o.payment_status,
            o.fulfilment_method, o.delivery_area, o.delivery_address,
            o.requires_prescription_validation, o.prescription_verified, o.is_demo,
            b.name AS business_name, b.area AS business_area,
            dr.id AS delivery_id, dr.rider_id, dr.status AS delivery_status,
            dc.status AS cycle_status
     FROM orders o
     JOIN businesses b ON b.id = o.business_id
     LEFT JOIN delivery_requests dr ON dr.order_id = o.id
     LEFT JOIN dispatch_cycles dc ON dc.order_id = o.id
     WHERE o.fulfilment_method = 'DELIVERY'
       ${demoEnabled ? '' : 'AND o.is_demo = FALSE'}
     ORDER BY o.created_at DESC
     LIMIT 25`,
  );

  const activePendingOffersRes = await db.query<{ order_id: string; rider_name: string }>(
    `SELECT df.order_id, rp.full_name AS rider_name
     FROM delivery_offers df
     JOIN rider_profiles rp ON rp.id = df.rider_id
     WHERE df.status = 'PENDING'
       AND df.expires_at > $1
     ORDER BY df.created_at DESC`,
    [new Date().toISOString()],
  );
  const pendingRiderNamesByOrder = new Map<string, string[]>();
  for (const row of activePendingOffersRes.rows) {
    const oid = String(row.order_id);
    if (!pendingRiderNamesByOrder.has(oid)) pendingRiderNamesByOrder.set(oid, []);
    pendingRiderNamesByOrder.get(oid)!.push(String(row.rider_name));
  }

  const [emergencies, realtimeDiagnostics] = await Promise.all([
    listEmergencyIncidents(),
    getRealtimeServerDiagnosticsWithRls(db),
  ]);

  return {
    demoDataEnabled: demoEnabled,
    postGisEnabled,
    dispatchConfig: fleetEligibility.runtimeConfig,
    realtimeDiagnostics,
    routingProvider: process.env.VALHALLA_URL?.trim()
      ? 'VALHALLA'
      : process.env.OSRM_URL?.trim()
        ? 'OSRM'
        : 'OSOGBO_FALLBACK',
    riders,
    cycles,
    emergencies,
    auditEvents: auditRes.rows.map((a) => ({
      id: String(a.id),
      orderId: String(a.order_id),
      orderNumber: a.order_number ? String(a.order_number) : null,
      eventType: String(a.event_type),
      dispatchWave: a.dispatch_wave !== null ? toInt(a.dispatch_wave) : null,
      riderId: a.rider_id ? String(a.rider_id) : null,
      riderName: a.rider_name ? String(a.rider_name) : null,
      details: typeof a.details_json === 'string' ? JSON.parse(a.details_json) : a.details_json || {},
      createdAt: String(a.created_at),
    })),
    businesses: businessesRes.rows.map((b) => ({
      id: String(b.id),
      name: String(b.name),
      type: String(b.type),
      area: String(b.area),
      address: String(b.address),
      latitude: toNum(b.latitude),
      longitude: toNum(b.longitude),
      phone: String(b.phone),
      isDemo: toBool(b.is_demo),
    })),
    orders: ordersRes.rows.map((o) => {
      const orderId = String(o.id);
      const pendingRiderNames = pendingRiderNamesByOrder.get(orderId) || [];
      return {
        id: orderId,
        orderNumber: String(o.order_number),
        orderCategory: String(o.order_category),
        status: String(o.status),
        paymentStatus: String(o.payment_status),
        businessName: String(o.business_name),
        businessArea: String(o.business_area),
        deliveryArea: String(o.delivery_area),
        deliveryAddress: String(o.delivery_address),
        requiresPrescriptionValidation: toBool(o.requires_prescription_validation),
        prescriptionVerified: toBool(o.prescription_verified),
        deliveryId: o.delivery_id ? String(o.delivery_id) : null,
        riderId: o.rider_id ? String(o.rider_id) : null,
        deliveryStatus: o.delivery_status ? String(o.delivery_status) : null,
        cycleStatus: o.cycle_status ? String(o.cycle_status) : null,
        pendingOffersCount: pendingRiderNames.length,
        activeOfferRiderNames: pendingRiderNames,
        isDemo: toBool(o.is_demo),
      };
    }),
  };
}

/**
 * Authorized order tracking endpoint for customers, merchants, assigned riders, and ops admins.
 * Never leaks locations of unrelated riders.
 */
export async function getAuthorizedOrderTracking(actor: AuthUser, orderId: string) {
  const allowed = await canSubscribeToChannel(actor, `order:${orderId}`);
  if (!allowed) {
    throw new ForbiddenError('You do not have permission to track this order.');
  }

  const db = getDb();
  const row = await db.queryOne<{
    id: string;
    order_number: string;
    order_category: string;
    status: string;
    delivery_area: string;
    delivery_address: string;
    business_name: string;
    pickup_lat: number;
    pickup_lng: number;
    delivery_id: string | null;
    delivery_status: string | null;
    estimated_minutes: number | null;
    rider_id: string | null;
    rider_name: string | null;
    rider_phone: string | null;
    vehicle_model: string | null;
    plate_number: string | null;
    rider_lat: number | null;
    rider_lng: number | null;
    heading_degrees: number | null;
    loc_recorded_at: string | null;
  }>(
    `SELECT o.id, o.order_number, o.order_category, o.status, o.delivery_area, o.delivery_address,
            b.name AS business_name, b.latitude AS pickup_lat, b.longitude AS pickup_lng,
            dr.id AS delivery_id, dr.status AS delivery_status, dr.estimated_minutes,
            rp.id AS rider_id, rp.full_name AS rider_name, rp.phone AS rider_phone,
            rp.vehicle_model, rp.plate_number,
            rll.latitude AS rider_lat, rll.longitude AS rider_lng,
            rll.heading_degrees, rll.recorded_at AS loc_recorded_at
     FROM orders o
     JOIN businesses b ON b.id = o.business_id
     LEFT JOIN delivery_requests dr ON dr.order_id = o.id
     LEFT JOIN rider_profiles rp ON rp.id = dr.rider_id
     LEFT JOIN rider_latest_location rll ON rll.rider_id = rp.id
     WHERE o.id = $1 LIMIT 1`,
    [orderId],
  );

  if (!row) throw new NotFoundError('Order not found.');

  const dropoff = resolveOsogboAreaCoordinates(row.delivery_area);
  const pickupLat = toNum(row.pickup_lat);
  const pickupLng = toNum(row.pickup_lng);
  const hasRiderLoc = row.rider_lat !== null && row.rider_lng !== null;

  const route = hasRiderLoc
    ? await estimateMotorcycleRoute(
        toNum(row.rider_lat),
        toNum(row.rider_lng),
        row.delivery_status === 'ASSIGNED' ? pickupLat : dropoff.lat,
        row.delivery_status === 'ASSIGNED' ? pickupLng : dropoff.lng,
      )
    : await estimateMotorcycleRoute(pickupLat, pickupLng, dropoff.lat, dropoff.lng);

  return {
    orderId: row.id,
    orderNumber: row.order_number,
    orderCategory: row.order_category,
    orderStatus: row.status,
    deliveryStatus: row.delivery_status,
    estimatedMinutes: row.estimated_minutes !== null ? toInt(row.estimated_minutes) : Math.ceil(route.durationSeconds / 60),
    pickup: {
      businessName: row.business_name,
      latitude: pickupLat,
      longitude: pickupLng,
    },
    dropoff: {
      area: row.delivery_area,
      address: row.delivery_address,
      latitude: dropoff.lat,
      longitude: dropoff.lng,
    },
    assignedRider: row.rider_id
      ? {
          riderId: row.rider_id,
          fullName: row.rider_name,
          phone: row.rider_phone,
          vehicleModel: row.vehicle_model,
          plateNumber: row.plate_number,
          location: hasRiderLoc
            ? {
                latitude: toNum(row.rider_lat),
                longitude: toNum(row.rider_lng),
                headingDegrees: row.heading_degrees !== null ? toNum(row.heading_degrees) : null,
                recordedAt: row.loc_recorded_at,
              }
            : null,
        }
      : null,
    route,
  };
}

/**
 * Operations helper: creates a realistic paid Osogbo delivery order and immediately launches
 * the real multi-wave Dispatch Engine (never bypassing pharmacist prescription gates).
 */
export async function simulateReadyOrderDispatch(params: {
  category: 'RESTAURANT' | 'PHARMACY';
  deliveryArea: string;
  targetPool?: 'DEMO' | 'LIVE';
}) {
  if (!isDemoDataEnabled()) {
    throw new ForbiddenError('Simulated dispatch orders require ENABLE_DEMO_DATA=true.');
  }

  const targetPool: 'DEMO' | 'LIVE' = params.targetPool === 'LIVE' ? 'LIVE' : 'DEMO';
  const orderIsDemo = targetPool !== 'LIVE';
  const db = getDb();
  const nowIso = new Date().toISOString();

  const customer = await db.queryOne<{ id: string }>(
    orderIsDemo
      ? "SELECT id FROM users WHERE role = 'CUSTOMER' ORDER BY is_demo DESC, created_at ASC LIMIT 1"
      : "SELECT id FROM users WHERE role = 'CUSTOMER' ORDER BY is_demo ASC, created_at ASC LIMIT 1",
  );
  if (!customer) throw new NotFoundError('No customer record found in database.');

  const business = await db.queryOne<{ id: string; name: string }>(
    orderIsDemo
      ? `SELECT id, name FROM businesses
         WHERE type = $1 AND verification_status = 'VERIFIED'
         ORDER BY is_demo DESC, is_featured DESC, created_at ASC LIMIT 1`
      : `SELECT id, name FROM businesses
         WHERE type = $1 AND verification_status = 'VERIFIED'
         ORDER BY is_demo ASC, is_featured DESC, created_at ASC LIMIT 1`,
    [params.category === 'PHARMACY' ? 'PHARMACY' : 'RESTAURANT'],
  );
  if (!business) throw new NotFoundError(`No verified ${params.category} found.`);

  const orderId = crypto.randomUUID();
  const orderNumber = `ORD-OPS-${crypto.randomInt(1000, 9999)}`;
  const paymentRef = `SIM-${crypto.randomUUID().slice(0, 10).toUpperCase()}`;

  if (params.category === 'PHARMACY') {
    const product = await db.queryOne<{ id: string; name: string; indicative_price_kobo: number }>(
      `SELECT id, name, COALESCE(indicative_price_kobo, 180000) AS indicative_price_kobo
       FROM pharmacy_products
       WHERE business_id = $1 AND regulatory_classification <> 'PROHIBITED_CONTROLLED'
       ORDER BY CASE WHEN regulatory_classification = 'ELIGIBLE_ORDINARY' THEN 0 ELSE 1 END LIMIT 1`,
      [business.id],
    );
    if (!product) throw new NotFoundError('No eligible pharmacy product found.');

    const price = toInt(product.indicative_price_kobo, 180000);
    await db.execute(
      `INSERT INTO orders (
         id, order_number, order_category, customer_id, business_id, fulfilment_method,
         delivery_area, delivery_address, delivery_instructions,
         requires_pharmacist_confirmation, requires_prescription_validation, prescription_verified,
         subtotal_kobo, delivery_fee_kobo, service_fee_kobo, total_kobo,
         status, payment_status, payment_provider, payment_reference, is_demo, created_at, updated_at
       ) VALUES ($1, $2, 'PHARMACY', $3, $4, 'DELIVERY', $5, $6, $7, TRUE, FALSE, TRUE, $8, 85000, 4500, $9, 'READY_FOR_DISPATCH', 'PAID', 'PAYSTACK', $10, $11, $12, $12)`,
      [
        orderId,
        orderNumber,
        customer.id,
        business.id,
        params.deliveryArea,
        `Plot 18, ${params.deliveryArea} Junction, Osogbo`,
        'Seal pharmacy pack intact; call recipient on arrival.',
        price,
        price + 89500,
        paymentRef,
        orderIsDemo,
        nowIso,
      ],
    );
    await db.execute(
      `INSERT INTO order_items (id, order_id, menu_item_id, pharmacy_product_id, item_name, unit_price_kobo, quantity, line_total_kobo)
       VALUES ($1, $2, NULL, $3, $4, $5, 1, $5)`,
      [crypto.randomUUID(), orderId, product.id, product.name, price],
    );
  } else {
    const menuItem = await db.queryOne<{ id: string; name: string; price_kobo: number }>(
      'SELECT id, name, price_kobo FROM menu_items WHERE business_id = $1 AND is_available = TRUE LIMIT 1',
      [business.id],
    );
    if (!menuItem) throw new NotFoundError('No available restaurant menu item found.');

    const price = toInt(menuItem.price_kobo, 450000);
    await db.execute(
      `INSERT INTO orders (
         id, order_number, order_category, customer_id, business_id, fulfilment_method,
         delivery_area, delivery_address, delivery_instructions,
         requires_pharmacist_confirmation, requires_prescription_validation, prescription_verified,
         subtotal_kobo, delivery_fee_kobo, service_fee_kobo, total_kobo,
         status, payment_status, payment_provider, payment_reference, is_demo, created_at, updated_at
       ) VALUES ($1, $2, 'RESTAURANT', $3, $4, 'DELIVERY', $5, $6, $7, FALSE, FALSE, FALSE, $8, 80000, 4500, $9, 'READY', 'PAID', 'FLUTTERWAVE', $10, $11, $12, $12)`,
      [
        orderId,
        orderNumber,
        customer.id,
        business.id,
        params.deliveryArea,
        `Suite 4, ${params.deliveryArea} Axis, Osogbo`,
        'Hot meal — deliver promptly.',
        price,
        price + 84500,
        paymentRef,
        orderIsDemo,
        nowIso,
      ],
    );
    await db.execute(
      `INSERT INTO order_items (id, order_id, menu_item_id, pharmacy_product_id, item_name, unit_price_kobo, quantity, line_total_kobo)
       VALUES ($1, $2, $3, NULL, $4, $5, 1, $5)`,
      [crypto.randomUUID(), orderId, menuItem.id, menuItem.name, price],
    );
  }

  const dispatchResult = await dispatchOrderWaveDetailed(orderId, { dispatchSource: 'AUTO_WAVE' });
  return { isDemo: orderIsDemo, targetPool, ...dispatchResult };
}

/**
 * Operations drill: triggers a real SOS incident for an assigned delivery rider (creating and assigning
 * a live delivery first if no rider is currently mid-delivery), causing immediate rescue dispatch.
 */
export async function triggerEmergencyRescueDrill(incidentType: 'ACCIDENT' | 'VEHICLE_BREAKDOWN' | 'MEDICAL') {
  if (!isDemoDataEnabled()) {
    throw new ForbiddenError('Simulated SOS rescue drills require ENABLE_DEMO_DATA=true.');
  }

  const db = getDb();
  let active = await db.queryOne<{
    delivery_id: string;
    rider_id: string;
    user_id: string;
    latitude: number | null;
    longitude: number | null;
  }>(
    `SELECT dr.id AS delivery_id, rp.id AS rider_id, rp.user_id, rll.latitude, rll.longitude
     FROM delivery_requests dr
     JOIN orders o ON o.id = dr.order_id
     JOIN rider_profiles rp ON rp.id = dr.rider_id
     LEFT JOIN rider_latest_location rll ON rll.rider_id = rp.id
     WHERE dr.rider_id IS NOT NULL
       AND dr.status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')
       AND (rp.is_demo = TRUE OR o.is_demo = TRUE)
     ORDER BY dr.updated_at DESC LIMIT 1`,
  );

  if (!active) {
    // Dispatch a demo order and have top wave candidate accept it so the SOS drill tests real live rescue reassignment
    const sim = await simulateReadyOrderDispatch({ category: 'RESTAURANT', deliveryArea: 'Dada Estate', targetPool: 'DEMO' });
    const pendingOffer = await db.queryOne<{ id: string; rider_id: string }>(
      "SELECT id, rider_id FROM delivery_offers WHERE order_id = $1 AND status = 'PENDING' ORDER BY created_at DESC LIMIT 1",
      [sim.orderId],
    );
    if (!pendingOffer) {
      throw new ConflictError('Need at least 2 approved online demo riders to demonstrate SOS rescue reassignment.');
    }
    const accepted = await acceptDeliveryOffer(pendingOffer.rider_id, pendingOffer.id);
    const loc = await db.queryOne<{ latitude: number; longitude: number }>(
      'SELECT latitude, longitude FROM rider_latest_location WHERE rider_id = $1',
      [pendingOffer.rider_id],
    );
    const rp = await db.queryOne<{ user_id: string }>(
      'SELECT user_id FROM rider_profiles WHERE id = $1',
      [pendingOffer.rider_id],
    );
    active = {
      delivery_id: accepted.deliveryId,
      rider_id: pendingOffer.rider_id,
      user_id: rp!.user_id,
      latitude: loc ? toNum(loc.latitude) : 7.7725,
      longitude: loc ? toNum(loc.longitude) : 4.552,
    };
  }

  return reportRiderEmergency(active.rider_id, active.user_id, {
    incidentType,
    severity: 'CRITICAL',
    latitude: active.latitude ?? 7.7725,
    longitude: active.longitude ?? 4.552,
    description:
      incidentType === 'VEHICLE_BREAKDOWN'
        ? 'Motorcycle chain failure near Olaiya Flyover — parcel intact, requesting immediate backup rider.'
        : 'Rider SOS beacon activated near Gbongan Road corridor — urgent backup dispatch requested.',
    deliveryId: active.delivery_id,
    isDemo: true,
  });
}
