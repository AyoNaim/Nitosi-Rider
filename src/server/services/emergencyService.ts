import crypto from 'node:crypto';
import { isDemoDataEnabled } from '../config/demoConfig';
import { getDb, toBool, toNum, withTransaction } from '../db/client';
import { NotFoundError, ForbiddenError, ConflictError } from '../middleware/errorHandler';
import { createNotificationSafe } from './jobScheduler';
import { recordAuditLogSafe } from './adminService';
import { publishRealtimeEvent } from './realtimeService';
import { dispatchOrderWave } from './dispatchService';
import type {
  AuthUser,
  EmergencyIncidentRecord,
  EmergencyIncidentStatus,
  EmergencyIncidentType,
  EmergencySeverity,
} from '../../shared/types';

function mapEmergencyRow(r: Record<string, unknown>): EmergencyIncidentRecord {
  return {
    id: String(r.id),
    riderId: String(r.rider_id),
    riderName: String(r.rider_name || 'Rider'),
    riderPhone: String(r.rider_phone || ''),
    deliveryId: r.delivery_id ? String(r.delivery_id) : null,
    orderId: r.order_id ? String(r.order_id) : null,
    orderNumber: r.order_number ? String(r.order_number) : null,
    incidentType: r.incident_type as EmergencyIncidentType,
    severity: r.severity as EmergencySeverity,
    status: r.status as EmergencyIncidentStatus,
    latitude: toNum(r.latitude),
    longitude: toNum(r.longitude),
    description: String(r.description),
    rescueDispatchTriggered: toBool(r.rescue_dispatch_triggered),
    rescueOfferId: r.rescue_offer_id ? String(r.rescue_offer_id) : null,
    acknowledgedBy: r.acknowledged_by ? String(r.acknowledged_by) : null,
    acknowledgedAt: r.acknowledged_at ? String(r.acknowledged_at) : null,
    resolvedBy: r.resolved_by ? String(r.resolved_by) : null,
    resolvedAt: r.resolved_at ? String(r.resolved_at) : null,
    resolutionNote: r.resolution_note ? String(r.resolution_note) : null,
    isDemo: toBool(r.is_demo),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

/**
 * Triggers an immediate Rider SOS / Emergency Incident.
 * If an active delivery is in progress (food or prescription items in transit/pickup),
 * marks the delivery ISSUE_REPORTED / EMERGENCY_RESCUE, takes the affected rider offline safely,
 * alerts Operations & customer, and automatically launches high-priority Rescue Dispatch
 * to transfer/complete the order via the nearest available motorcycle rider.
 */
export async function reportRiderEmergency(
  riderId: string,
  userId: string,
  input: {
    incidentType: EmergencyIncidentType;
    severity: EmergencySeverity;
    latitude: number;
    longitude: number;
    description: string;
    deliveryId?: string | null;
    isDemo?: boolean;
  },
): Promise<{
  incident: EmergencyIncidentRecord;
  rescueDispatchTriggered: boolean;
}> {
  const nowIso = new Date().toISOString();
  const incidentId = crypto.randomUUID();

  const txData = await withTransaction(async (tx) => {
    const rider = await tx.queryOne<{
      id: string;
      full_name: string;
      phone: string;
      emergency_contact_name: string;
      emergency_contact_phone: string;
      is_demo: boolean | number;
    }>(
      'SELECT id, full_name, phone, emergency_contact_name, emergency_contact_phone, is_demo FROM rider_profiles WHERE id = $1 LIMIT 1',
      [riderId],
    );
    if (!rider) throw new NotFoundError('Rider profile not found.');

    // Find active delivery (either explicit deliveryId or currently assigned active delivery)
    const activeDelivery = await tx.queryOne<{
      delivery_id: string;
      order_id: string;
      order_number: string;
      customer_id: string;
      order_status: string;
      delivery_status: string;
      order_is_demo: boolean | number;
    }>(
      input.deliveryId
        ? `SELECT dr.id AS delivery_id, dr.order_id, o.order_number, o.customer_id,
                  o.status AS order_status, dr.status AS delivery_status, o.is_demo AS order_is_demo
           FROM delivery_requests dr
           JOIN orders o ON o.id = dr.order_id
           WHERE dr.id = $1 AND dr.rider_id = $2 LIMIT 1`
        : `SELECT dr.id AS delivery_id, dr.order_id, o.order_number, o.customer_id,
                  o.status AS order_status, dr.status AS delivery_status, o.is_demo AS order_is_demo
           FROM delivery_requests dr
           JOIN orders o ON o.id = dr.order_id
           WHERE dr.rider_id = $1 AND dr.status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')
           ORDER BY dr.updated_at DESC LIMIT 1`,
      input.deliveryId ? [input.deliveryId, riderId] : [riderId],
    );

    if (input.deliveryId && !activeDelivery) {
      throw new ForbiddenError('Delivery not found or not assigned to this rider.');
    }

    const isDemo = Boolean(input.isDemo || toBool(rider.is_demo) || toBool(activeDelivery?.order_is_demo));

    const shouldTriggerRescue = Boolean(
      activeDelivery &&
        (activeDelivery.delivery_status === 'ASSIGNED' ||
          activeDelivery.delivery_status === 'PICKED_UP' ||
          activeDelivery.delivery_status === 'IN_TRANSIT'),
    );

    await tx.execute(
      `INSERT INTO emergency_incidents (
         id, rider_id, delivery_id, order_id, incident_type, severity, status,
         latitude, longitude, description, rescue_dispatch_triggered, is_demo, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13)`,
      [
        incidentId,
        riderId,
        activeDelivery?.delivery_id ?? null,
        activeDelivery?.order_id ?? null,
        input.incidentType,
        input.severity,
        shouldTriggerRescue ? 'RESCUE_DISPATCHED' : 'OPEN',
        input.latitude,
        input.longitude,
        input.description,
        shouldTriggerRescue,
        isDemo,
        nowIso,
      ],
    );

    // Record accurate SOS coordinates and take affected rider safely OFFLINE
    await tx.execute(
      `INSERT INTO rider_latest_location (
         rider_id, latitude, longitude, accuracy_meters, recorded_at, received_at, active_delivery_id
       ) VALUES ($1, $2, $3, 10, $4, $4, $5)
       ON CONFLICT (rider_id) DO UPDATE SET
         latitude = EXCLUDED.latitude,
         longitude = EXCLUDED.longitude,
         recorded_at = EXCLUDED.recorded_at,
         received_at = EXCLUDED.received_at`,
      [riderId, input.latitude, input.longitude, nowIso, activeDelivery?.delivery_id ?? null],
    );

    await tx.execute(
      `UPDATE rider_profiles
       SET availability_status = 'OFFLINE',
           operational_state = 'OFFLINE',
           updated_at = $1
       WHERE id = $2`,
      [nowIso, riderId],
    );

    await tx.execute(
      `UPDATE delivery_offers
       SET status = 'CANCELLED', responded_at = $1
       WHERE rider_id = $2 AND status = 'PENDING'`,
      [nowIso, riderId],
    );

    if (activeDelivery) {
      await tx.execute(
        `UPDATE delivery_requests
         SET status = 'ISSUE_REPORTED',
             emergency_status = $1,
             issue_report = $2,
             updated_at = $3
         WHERE id = $4`,
        [
          `${input.incidentType}:${input.severity}`,
          `SOS Emergency (${input.incidentType}): ${input.description}`,
          nowIso,
          activeDelivery.delivery_id,
        ],
      );

      await tx.execute(
        `INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          crypto.randomUUID(),
          activeDelivery.order_id,
          activeDelivery.order_status,
          `Rider reported ${input.incidentType.toLowerCase().replace(/_/g, ' ')}; Nítòsí emergency rescue dispatch initiated.`,
          rider.full_name,
          nowIso,
        ],
      );
    }

    return {
      rider,
      activeDelivery,
      shouldTriggerRescue,
      isDemo,
    };
  });

  // Trigger high-priority rescue dispatch outside transaction so routing & realtime events execute cleanly
  if (txData.shouldTriggerRescue && txData.activeDelivery) {
    try {
      await dispatchOrderWave(txData.activeDelivery.order_id, {
        forceWave: 2,
        isEmergencyRescue: true,
        excludeRiderId: riderId,
      });
    } catch {
      // If order wasn't in READY/READY_FOR_DISPATCH (e.g. already OUT_FOR_DELIVERY), create direct rescue wave
      await getDb().execute(
        `UPDATE dispatch_cycles
         SET status = 'EMERGENCY_RESCUE', is_emergency_rescue = TRUE, updated_at = $1
         WHERE order_id = $2`,
        [nowIso, txData.activeDelivery.order_id],
      );
    }

    if (!txData.isDemo) {
      await createNotificationSafe({
        userId: txData.activeDelivery.customer_id,
        title: `Delivery Rescue In Progress · ${txData.activeDelivery.order_number}`,
        message:
          'Your assigned rider experienced an operational issue. A nearby backup Nítòsí rider is being urgently dispatched to complete your delivery.',
        category: 'ORDER',
      });
    }

    publishRealtimeEvent(`order:${txData.activeDelivery.order_id}`, 'delivery:emergency_rescue', {
      orderId: txData.activeDelivery.order_id,
      incidentId,
      incidentType: input.incidentType,
    });
  }

  await recordAuditLogSafe({
    actorId: userId,
    actorRole: 'RIDER',
    action: 'RIDER_SOS_EMERGENCY',
    entityType: 'EMERGENCY_INCIDENT',
    entityId: incidentId,
    details: `${input.severity} ${input.incidentType} at (${input.latitude.toFixed(5)}, ${input.longitude.toFixed(5)}): ${input.description}`,
  });

  const incident = await getEmergencyIncidentById(incidentId);
  publishRealtimeEvent('ops:dispatch', 'emergency:created', { incident });
  publishRealtimeEvent(`rider:${riderId}`, 'emergency:acknowledged_by_server', { incident });

  return {
    incident,
    rescueDispatchTriggered: txData.shouldTriggerRescue,
  };
}

export async function getEmergencyIncidentById(incidentId: string): Promise<EmergencyIncidentRecord> {
  const row = await getDb().queryOne(
    `SELECT ei.*, rp.full_name AS rider_name, rp.phone AS rider_phone, o.order_number
     FROM emergency_incidents ei
     JOIN rider_profiles rp ON rp.id = ei.rider_id
     LEFT JOIN orders o ON o.id = ei.order_id
     WHERE ei.id = $1 LIMIT 1`,
    [incidentId],
  );
  if (!row) throw new NotFoundError('Emergency incident not found.');
  return mapEmergencyRow(row);
}

export async function listEmergencyIncidents(): Promise<EmergencyIncidentRecord[]> {
  const demoFilter = isDemoDataEnabled() ? '' : 'WHERE ei.is_demo = FALSE';
  const res = await getDb().query(
    `SELECT ei.*, rp.full_name AS rider_name, rp.phone AS rider_phone, o.order_number
     FROM emergency_incidents ei
     JOIN rider_profiles rp ON rp.id = ei.rider_id
     LEFT JOIN orders o ON o.id = ei.order_id
     ${demoFilter}
     ORDER BY CASE WHEN ei.status IN ('OPEN', 'RESCUE_DISPATCHED') THEN 0 ELSE 1 END, ei.created_at DESC
     LIMIT 50`,
  );
  return res.rows.map(mapEmergencyRow);
}

export async function acknowledgeEmergencyIncident(
  admin: AuthUser,
  incidentId: string,
  requestId?: string,
): Promise<EmergencyIncidentRecord> {
  const nowIso = new Date().toISOString();
  const res = await getDb().execute(
    `UPDATE emergency_incidents
     SET status = CASE WHEN status IN ('OPEN', 'RESCUE_DISPATCHED') THEN 'ACKNOWLEDGED' ELSE status END,
         acknowledged_by = COALESCE(acknowledged_by, $1),
         acknowledged_at = COALESCE(acknowledged_at, $2),
         updated_at = $2
     WHERE id = $3`,
    [admin.id, nowIso, incidentId],
  );
  if (res.rowCount === 0) throw new NotFoundError('Emergency incident not found.');

  await recordAuditLogSafe({
    actor: admin,
    action: 'EMERGENCY_ACKNOWLEDGED',
    entityType: 'EMERGENCY_INCIDENT',
    entityId: incidentId,
    requestId,
    details: 'Operations acknowledged rider SOS incident.',
  });

  const incident = await getEmergencyIncidentById(incidentId);
  publishRealtimeEvent('ops:dispatch', 'emergency:updated', { incident });
  publishRealtimeEvent(`rider:${incident.riderId}`, 'emergency:updated', { incident });
  return incident;
}

export async function resolveEmergencyIncident(
  admin: AuthUser,
  incidentId: string,
  resolutionNote: string,
  requestId?: string,
): Promise<EmergencyIncidentRecord> {
  const nowIso = new Date().toISOString();
  const existing = await getEmergencyIncidentById(incidentId);
  if (existing.status === 'RESOLVED') {
    throw new ConflictError('Emergency incident is already resolved.');
  }

  await getDb().execute(
    `UPDATE emergency_incidents
     SET status = 'RESOLVED',
         resolved_by = $1,
         resolved_at = $2,
         resolution_note = $3,
         updated_at = $2
     WHERE id = $4`,
    [admin.id, nowIso, resolutionNote, incidentId],
  );

  await recordAuditLogSafe({
    actor: admin,
    action: 'EMERGENCY_RESOLVED',
    entityType: 'EMERGENCY_INCIDENT',
    entityId: incidentId,
    requestId,
    details: `Resolved SOS incident: ${resolutionNote}`,
  });

  const incident = await getEmergencyIncidentById(incidentId);
  publishRealtimeEvent('ops:dispatch', 'emergency:updated', { incident });
  publishRealtimeEvent(`rider:${incident.riderId}`, 'emergency:updated', { incident });
  return incident;
}
