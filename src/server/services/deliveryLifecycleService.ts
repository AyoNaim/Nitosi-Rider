import crypto from 'node:crypto';
import { getDb, toBool, toInt, toNum, withTransaction } from '../db/client';
import { ConflictError, ForbiddenError, NotFoundError } from '../middleware/errorHandler';
import { createNotificationSafe } from './jobScheduler';
import { flushRealtimeBroadcasts, publishRealtimeEvent } from './realtimeService';
import { emitStructuredLog } from '../middleware/requestLogger';
import { estimateMotorcycleRoute, haversineDistanceMeters } from './routingService';
import { resolveOsogboAreaCoordinates } from '../../shared/stateMachines';
import type { OrderCategory, OrderStatus, DeliveryStatus, RiderActiveDeliveryView } from '../../shared/types';

const PICKUP_PROXIMITY_METERS = 350;

export async function getRiderActiveDelivery(riderId: string): Promise<RiderActiveDeliveryView | null> {
  const db = getDb();
  const row = await db.queryOne<{
    delivery_id: string;
    order_id: string;
    delivery_status: DeliveryStatus;
    estimated_minutes: number;
    estimated_earnings_kobo: number;
    is_approaching_destination: boolean | number;
    arrived_pickup_at: string | null;
    picked_up_at: string | null;
    arrived_dropoff_at: string | null;
    completed_at: string | null;
    order_number: string;
    order_category: OrderCategory;
    order_status: OrderStatus;
    business_id: string;
    business_name: string;
    business_phone: string;
    business_area: string;
    business_address: string;
    pickup_lat: number;
    pickup_lng: number;
    customer_name: string;
    customer_phone: string;
    delivery_area: string;
    delivery_address: string;
    delivery_instructions: string;
    requires_pharmacist_confirmation: boolean | number;
    requires_prescription_validation: boolean | number;
    prescription_verified: boolean | number;
  }>(
    `SELECT dr.id AS delivery_id, dr.order_id, dr.status AS delivery_status,
            dr.estimated_minutes, dr.estimated_earnings_kobo, dr.is_approaching_destination,
            dr.arrived_pickup_at, dr.picked_up_at, dr.arrived_dropoff_at, dr.completed_at,
            o.order_number, o.order_category, o.status AS order_status,
            b.id AS business_id, b.name AS business_name, b.phone AS business_phone,
            b.area AS business_area, b.address AS business_address,
            b.latitude AS pickup_lat, b.longitude AS pickup_lng,
            u.full_name AS customer_name, u.phone AS customer_phone,
            o.delivery_area, o.delivery_address, o.delivery_instructions,
            o.requires_pharmacist_confirmation, o.requires_prescription_validation, o.prescription_verified
     FROM delivery_requests dr
     JOIN orders o ON o.id = dr.order_id
     JOIN businesses b ON b.id = o.business_id
     JOIN users u ON u.id = o.customer_id
     WHERE dr.rider_id = $1 AND dr.status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')
     ORDER BY dr.updated_at DESC
     LIMIT 1`,
    [riderId],
  );

  if (!row) return null;

  const itemsRes = await db.query<{ id: string; item_name: string; quantity: number }>(
    'SELECT id, item_name, quantity FROM order_items WHERE order_id = $1',
    [row.order_id],
  );

  const dropoff = resolveOsogboAreaCoordinates(row.delivery_area);
  const pickupLat = toNum(row.pickup_lat);
  const pickupLng = toNum(row.pickup_lng);

  let stage: RiderActiveDeliveryView['stage'] = 'TO_PICKUP';
  if (row.delivery_status === 'PICKED_UP' || row.delivery_status === 'IN_TRANSIT') {
    stage = 'TO_CUSTOMER';
  } else if (row.arrived_pickup_at) {
    stage = 'AT_PICKUP';
  }

  const riderLoc = await db.queryOne<{ latitude: number; longitude: number }>(
    'SELECT latitude, longitude FROM rider_latest_location WHERE rider_id = $1 LIMIT 1',
    [riderId],
  );
  const fromLat = riderLoc ? toNum(riderLoc.latitude) : pickupLat;
  const fromLng = riderLoc ? toNum(riderLoc.longitude) : pickupLng;
  const targetLat = stage === 'TO_CUSTOMER' ? dropoff.lat : pickupLat;
  const targetLng = stage === 'TO_CUSTOMER' ? dropoff.lng : pickupLng;

  const routeToActiveTarget = await estimateMotorcycleRoute(fromLat, fromLng, targetLat, targetLng);

  return {
    deliveryId: row.delivery_id,
    orderId: row.order_id,
    orderNumber: row.order_number,
    orderCategory: row.order_category,
    orderStatus: row.order_status,
    deliveryStatus: row.delivery_status,
    stage,
    businessId: row.business_id,
    businessName: row.business_name,
    businessPhone: row.business_phone,
    businessArea: row.business_area,
    businessAddress: row.business_address,
    pickupLat,
    pickupLng,
    customerName: row.customer_name,
    customerPhone: row.customer_phone,
    deliveryArea: row.delivery_area,
    deliveryAddress: row.delivery_address,
    deliveryInstructions: row.delivery_instructions,
    dropoffLat: dropoff.lat,
    dropoffLng: dropoff.lng,
    requiresPharmacistConfirmation: toBool(row.requires_pharmacist_confirmation),
    requiresPrescriptionValidation: toBool(row.requires_prescription_validation),
    prescriptionVerified: toBool(row.prescription_verified),
    estimatedMinutes: toInt(row.estimated_minutes),
    estimatedEarningsKobo: toInt(row.estimated_earnings_kobo, 60000),
    isApproachingDestination: toBool(row.is_approaching_destination),
    arrivedPickupAt: row.arrived_pickup_at,
    pickedUpAt: row.picked_up_at,
    arrivedDropoffAt: row.arrived_dropoff_at,
    completedAt: row.completed_at,
    items: itemsRes.rows.map((i) => ({
      id: i.id,
      itemName: i.item_name,
      quantity: toInt(i.quantity),
    })),
    routeToActiveTarget,
  };
}

export async function confirmArrivedAtPickup(
  riderId: string,
  deliveryId: string,
  coords?: { latitude?: number; longitude?: number },
): Promise<{ arrivedPickupAt: string; proximityMeters: number | null }> {
  const nowIso = new Date().toISOString();
  const res = await withTransaction(async (tx) => {
    const row = await tx.queryOne<{
      id: string;
      order_id: string;
      rider_id: string;
      status: DeliveryStatus;
      pickup_lat: number;
      pickup_lng: number;
    }>(
      `SELECT dr.id, dr.order_id, dr.rider_id, dr.status, b.latitude AS pickup_lat, b.longitude AS pickup_lng
       FROM delivery_requests dr
       JOIN orders o ON o.id = dr.order_id
       JOIN businesses b ON b.id = o.business_id
       WHERE dr.id = $1 FOR UPDATE`,
      [deliveryId],
    );
    if (!row) throw new NotFoundError('Delivery not found.');
    if (row.rider_id !== riderId) throw new ForbiddenError('Not authorized for this delivery.');
    if (row.status !== 'ASSIGNED') {
      throw new ConflictError(`Cannot mark pickup arrival when delivery is ${row.status}.`);
    }

    const proximityMeters =
      coords?.latitude !== undefined && coords?.longitude !== undefined
        ? Math.round(
            haversineDistanceMeters(
              coords.latitude,
              coords.longitude,
              toNum(row.pickup_lat),
              toNum(row.pickup_lng),
            ),
          )
        : null;

    await tx.execute(
      `UPDATE delivery_requests SET arrived_pickup_at = COALESCE(arrived_pickup_at, $1), updated_at = $1 WHERE id = $2`,
      [nowIso, deliveryId],
    );
    await tx.execute(
      `UPDATE rider_profiles SET operational_state = 'AT_PICKUP', updated_at = $1 WHERE id = $2`,
      [nowIso, riderId],
    );

    return { orderId: row.order_id, proximityMeters };
  });

  publishRealtimeEvent(`order:${res.orderId}`, 'delivery:arrived_pickup', {
    deliveryId,
    orderId: res.orderId,
    proximityMeters: res.proximityMeters,
    withinGeofence: res.proximityMeters !== null ? res.proximityMeters <= PICKUP_PROXIMITY_METERS : null,
  });

  return { arrivedPickupAt: nowIso, proximityMeters: res.proximityMeters };
}

export async function confirmOrderPickedUp(
  riderId: string,
  deliveryId: string,
  proofNote?: string,
): Promise<{ orderId: string; orderNumber: string }> {
  const nowIso = new Date().toISOString();

  const out = await withTransaction(async (tx) => {
    const row = await tx.queryOne<{
      id: string;
      order_id: string;
      order_number: string;
      customer_id: string;
      order_category: OrderCategory;
      order_status: OrderStatus;
      requires_prescription_validation: boolean | number;
      prescription_verified: boolean | number;
      rider_id: string;
      rider_name: string;
      delivery_status: DeliveryStatus;
      emergency_status: string | null;
    }>(
      `SELECT dr.id, dr.order_id, o.order_number, o.customer_id, o.order_category,
              o.status AS order_status, o.requires_prescription_validation, o.prescription_verified,
              dr.rider_id, rp.full_name AS rider_name, dr.status AS delivery_status, dr.emergency_status
       FROM delivery_requests dr
       JOIN orders o ON o.id = dr.order_id
       JOIN rider_profiles rp ON rp.id = dr.rider_id
       WHERE dr.id = $1 FOR UPDATE`,
      [deliveryId],
    );

    if (!row) throw new NotFoundError('Delivery not found.');
    if (row.rider_id !== riderId) throw new ForbiddenError('Not authorized for this delivery.');
    if (row.delivery_status !== 'ASSIGNED') {
      throw new ConflictError(`Cannot confirm pickup when delivery is ${row.delivery_status}.`);
    }
    const rescueHandoverAllowed = Boolean(row.emergency_status) && row.order_status === 'OUT_FOR_DELIVERY';
    if (!rescueHandoverAllowed && row.order_status !== 'READY' && row.order_status !== 'READY_FOR_DISPATCH') {
      throw new ConflictError(
        `Merchant has not released this order for collection yet (order status: ${row.order_status}).`,
      );
    }
    if (
      row.order_category === 'PHARMACY' &&
      toBool(row.requires_prescription_validation) &&
      !toBool(row.prescription_verified)
    ) {
      throw new ForbiddenError('Cannot pick up pharmacy order without verified pharmacist prescription sign-off.');
    }

    await tx.execute(
      `UPDATE delivery_requests
       SET status = 'IN_TRANSIT',
           arrived_pickup_at = COALESCE(arrived_pickup_at, $1),
           picked_up_at = $1,
           proof_note = COALESCE($2, proof_note),
           updated_at = $1
       WHERE id = $3`,
      [nowIso, proofNote ?? null, deliveryId],
    );

    await tx.execute(
      `UPDATE orders SET status = 'OUT_FOR_DELIVERY', updated_at = $1 WHERE id = $2`,
      [nowIso, row.order_id],
    );

    await tx.execute(
      `INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at)
       VALUES ($1, $2, 'OUT_FOR_DELIVERY', $3, $4, $5)`,
      [
        crypto.randomUUID(),
        row.order_id,
        proofNote ? `Picked up by rider (${proofNote})` : 'Picked up by rider and en route to customer.',
        row.rider_name,
        nowIso,
      ],
    );

    await tx.execute(
      `UPDATE rider_profiles SET operational_state = 'TRAVELLING_TO_CUSTOMER', updated_at = $1 WHERE id = $2`,
      [nowIso, riderId],
    );

    return {
      orderId: row.order_id,
      orderNumber: row.order_number,
      customerId: row.customer_id,
    };
  });

  await createNotificationSafe({
    userId: out.customerId,
    title: `Out for Delivery · ${out.orderNumber}`,
    message: 'Your rider has picked up your order and is now on the way to you.',
    category: 'ORDER',
  });

  publishRealtimeEvent(`order:${out.orderId}`, 'delivery:picked_up', {
    deliveryId,
    orderId: out.orderId,
    status: 'OUT_FOR_DELIVERY',
  });
  publishRealtimeEvent('ops:dispatch', 'delivery:picked_up', {
    deliveryId,
    orderId: out.orderId,
    riderId,
  });

  return { orderId: out.orderId, orderNumber: out.orderNumber };
}

export async function confirmArrivedAtDropoff(riderId: string, deliveryId: string): Promise<void> {
  const nowIso = new Date().toISOString();
  const out = await withTransaction(async (tx) => {
    const row = await tx.queryOne<{
      id: string;
      order_id: string;
      order_number: string;
      customer_id: string;
      rider_id: string;
      status: DeliveryStatus;
    }>(
      `SELECT dr.id, dr.order_id, o.order_number, o.customer_id, dr.rider_id, dr.status
       FROM delivery_requests dr
       JOIN orders o ON o.id = dr.order_id
       WHERE dr.id = $1 FOR UPDATE`,
      [deliveryId],
    );
    if (!row) throw new NotFoundError('Delivery not found.');
    if (row.rider_id !== riderId) throw new ForbiddenError('Not authorized for this delivery.');
    if (row.status !== 'PICKED_UP' && row.status !== 'IN_TRANSIT') {
      throw new ConflictError(`Cannot mark drop-off arrival when delivery is ${row.status}.`);
    }

    await tx.execute(
      `UPDATE delivery_requests
       SET status = 'IN_TRANSIT',
           is_approaching_destination = TRUE,
           estimated_minutes = 2,
           arrived_dropoff_at = COALESCE(arrived_dropoff_at, $1),
           updated_at = $1
       WHERE id = $2`,
      [nowIso, deliveryId],
    );

    return {
      orderId: row.order_id,
      orderNumber: row.order_number,
      customerId: row.customer_id,
    };
  });

  await createNotificationSafe({
    userId: out.customerId,
    title: `Wà Nítòsí! Rider Arriving · ${out.orderNumber}`,
    message: 'Your Nítòsí rider has arrived at your drop-off location.',
    category: 'ORDER',
  });

  publishRealtimeEvent(`order:${out.orderId}`, 'delivery:arrived_dropoff', {
    deliveryId,
    orderId: out.orderId,
  });
}

export async function completeDelivery(
  riderId: string,
  deliveryId: string,
  proofNote?: string,
): Promise<{ orderId: string; orderNumber: string; earningsKobo: number }> {
  const nowIso = new Date().toISOString();

  const out = await withTransaction(async (tx) => {
    const row = await tx.queryOne<{
      id: string;
      order_id: string;
      order_number: string;
      customer_id: string;
      rider_id: string;
      rider_name: string;
      delivery_status: DeliveryStatus;
      order_status: OrderStatus;
      estimated_earnings_kobo: number;
    }>(
      `SELECT dr.id, dr.order_id, o.order_number, o.customer_id, dr.rider_id,
              rp.full_name AS rider_name, dr.status AS delivery_status,
              o.status AS order_status, dr.estimated_earnings_kobo
       FROM delivery_requests dr
       JOIN orders o ON o.id = dr.order_id
       JOIN rider_profiles rp ON rp.id = dr.rider_id
       WHERE dr.id = $1 FOR UPDATE`,
      [deliveryId],
    );

    if (!row) throw new NotFoundError('Delivery not found.');
    if (row.rider_id !== riderId) throw new ForbiddenError('Not authorized for this delivery.');
    if (row.delivery_status !== 'PICKED_UP' && row.delivery_status !== 'IN_TRANSIT') {
      throw new ConflictError(
        `Delivery must be picked up / in transit before completion (current status: ${row.delivery_status}).`,
      );
    }

    await tx.execute(
      `UPDATE delivery_requests
       SET status = 'DELIVERED',
           is_approaching_destination = FALSE,
           completed_at = $1,
           proof_note = COALESCE($2, proof_note),
           updated_at = $1
       WHERE id = $3`,
      [nowIso, proofNote ?? 'Delivered to customer', deliveryId],
    );

    await tx.execute(
      `UPDATE orders SET status = 'DELIVERED', updated_at = $1 WHERE id = $2`,
      [nowIso, row.order_id],
    );

    await tx.execute(
      `INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at)
       VALUES ($1, $2, 'DELIVERED', $3, $4, $5)`,
      [
        crypto.randomUUID(),
        row.order_id,
        proofNote || 'Delivered to customer and confirmed by rider.',
        row.rider_name,
        nowIso,
      ],
    );

    await tx.execute(
      `UPDATE rider_profiles
       SET availability_status = 'ONLINE',
           operational_state = 'ONLINE_AVAILABLE',
           idle_since_at = $1,
           completed_deliveries_count = completed_deliveries_count + 1,
           last_active_at = $1,
           updated_at = $1
       WHERE id = $2`,
      [nowIso, riderId],
    );

    await tx.execute(
      `UPDATE rider_latest_location SET active_delivery_id = NULL WHERE rider_id = $1`,
      [riderId],
    );

    return {
      orderId: row.order_id,
      orderNumber: row.order_number,
      customerId: row.customer_id,
      earningsKobo: toInt(row.estimated_earnings_kobo, 60000),
    };
  });

  await createNotificationSafe({
    userId: out.customerId,
    title: `Delivered · ${out.orderNumber}`,
    message: 'Your Nítòsí order has been delivered. Thank you for ordering locally in Osogbo.',
    category: 'ORDER',
  });

  emitStructuredLog('info', 'dispatch_delivery_completed', {
    tag: '[DISPATCH]',
    message: `[DISPATCH] Delivery completed — rider returned to ONLINE_AVAILABLE`,
    deliveryId,
    orderId: out.orderId,
    orderNumber: out.orderNumber,
    riderId,
    deliveryStatus: 'DELIVERED',
  });

  await Promise.allSettled([
    publishRealtimeEvent(`rider:${riderId}`, 'delivery:updated', {
      deliveryId,
      orderId: out.orderId,
      status: 'DELIVERED',
    }),
    publishRealtimeEvent(`order:${out.orderId}`, 'delivery:completed', {
      deliveryId,
      orderId: out.orderId,
      status: 'DELIVERED',
    }),
    publishRealtimeEvent('ops:dispatch', 'delivery:completed', {
      deliveryId,
      orderId: out.orderId,
      riderId,
    }),
  ]);
  await flushRealtimeBroadcasts();

  return {
    orderId: out.orderId,
    orderNumber: out.orderNumber,
    earningsKobo: out.earningsKobo,
  };
}

export async function reportDeliveryIssue(
  riderId: string,
  deliveryId: string,
  issueType: string,
  details: string,
): Promise<void> {
  const nowIso = new Date().toISOString();
  const out = await withTransaction(async (tx) => {
    const row = await tx.queryOne<{
      id: string;
      order_id: string;
      order_number: string;
      customer_id: string;
      rider_id: string;
    }>(
      `SELECT dr.id, dr.order_id, o.order_number, o.customer_id, dr.rider_id
       FROM delivery_requests dr
       JOIN orders o ON o.id = dr.order_id
       WHERE dr.id = $1 FOR UPDATE`,
      [deliveryId],
    );
    if (!row) throw new NotFoundError('Delivery not found.');
    if (row.rider_id !== riderId) throw new ForbiddenError('Not authorized for this delivery.');

    await tx.execute(
      `UPDATE delivery_requests
       SET status = 'ISSUE_REPORTED',
           issue_report = $1,
           updated_at = $2
       WHERE id = $3`,
      [`[${issueType}] ${details}`, nowIso, deliveryId],
    );

    return {
      orderId: row.order_id,
      orderNumber: row.order_number,
      customerId: row.customer_id,
    };
  });

  await createNotificationSafe({
    userId: out.customerId,
    title: `Delivery Update · ${out.orderNumber}`,
    message: `Your rider flagged a delivery issue (${issueType.toLowerCase().replace(/_/g, ' ')}): ${details}`,
    category: 'ORDER',
  });

  publishRealtimeEvent('ops:dispatch', 'delivery:issue_reported', {
    deliveryId,
    orderId: out.orderId,
    riderId,
    issueType,
    details,
  });
}
