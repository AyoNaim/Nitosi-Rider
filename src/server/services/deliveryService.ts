import crypto from 'node:crypto';
import { getDb, toBool, withTransaction, type DbExecutor } from '../db/client';
import type { AuthUser, DeliveryStatus } from '../../shared/types';
import { ConflictError, ForbiddenError, NotFoundError } from '../middleware/errorHandler';
import { createNotificationSafe } from './jobScheduler';

export async function assignPartnerDeliveryForOrder(
  db: DbExecutor,
  orderId: string,
  deliveryArea: string,
): Promise<void> {
  const existing = await db.queryOne('SELECT id FROM delivery_requests WHERE order_id = $1 LIMIT 1', [orderId]);
  if (existing) return;

  const partnersRes = await db.query<{ id: string; zone: string }>(
    'SELECT id, zone FROM delivery_partners WHERE is_active = TRUE',
  );
  if (partnersRes.rows.length === 0) return;

  const matched =
    partnersRes.rows.find((p) => p.zone.toLowerCase().includes(deliveryArea.toLowerCase())) || partnersRes.rows[0];
  const nowIso = new Date().toISOString();
  await db.execute(
    `INSERT INTO delivery_requests (id, order_id, partner_id, status, estimated_minutes, is_approaching_destination, created_at, updated_at)
     VALUES ($1, $2, $3, 'ASSIGNED', 25, FALSE, $4, $5)`,
    [crypto.randomUUID(), orderId, matched.id, nowIso, nowIso],
  );
}

export async function updateDeliveryProgress(
  actor: AuthUser,
  orderId: string,
  input: {
    status: DeliveryStatus;
    isApproachingDestination?: boolean;
    proofNote?: string;
    issueReport?: string;
  },
): Promise<void> {
  const nowIso = new Date().toISOString();
  const notification = await withTransaction(async (tx) => {
    const reqRow = await tx.queryOne<{
      id: string;
      customer_id: string;
      order_number: string;
      order_status: string;
      organisation_id: string;
    }>(
      `SELECT d.id, o.customer_id, o.order_number, o.status AS order_status, b.organisation_id
       FROM delivery_requests d
       JOIN orders o ON o.id = d.order_id
       JOIN businesses b ON b.id = o.business_id
       WHERE d.order_id = $1 LIMIT 1`,
      [orderId],
    );

    if (!reqRow) throw new NotFoundError('Delivery request not found for this order.');
    if (actor.role !== 'ADMIN' && reqRow.organisation_id !== actor.organisationId) {
      throw new ForbiddenError('Not authorised to update this delivery.');
    }

    if (input.isApproachingDestination && input.status !== 'IN_TRANSIT') {
      throw new ConflictError('Approaching destination can only be marked while delivery is in transit.');
    }

    const approaching = input.status === 'IN_TRANSIT' && Boolean(input.isApproachingDestination);

    await tx.execute(
      `UPDATE delivery_requests
       SET status = $1,
           is_approaching_destination = $2,
           estimated_minutes = CASE WHEN $3 THEN 4 ELSE estimated_minutes END,
           proof_note = COALESCE($4, proof_note),
           issue_report = COALESCE($5, issue_report),
           updated_at = $6
       WHERE id = $7`,
      [input.status, approaching, approaching, input.proofNote ?? null, input.issueReport ?? null, nowIso, reqRow.id],
    );

    if (input.status === 'IN_TRANSIT' && reqRow.order_status !== 'OUT_FOR_DELIVERY') {
      await tx.execute("UPDATE orders SET status = 'OUT_FOR_DELIVERY', updated_at = $1 WHERE id = $2", [
        nowIso,
        orderId,
      ]);
    }

    if (input.status === 'DELIVERED') {
      await tx.execute("UPDATE orders SET status = 'DELIVERED', updated_at = $1 WHERE id = $2", [nowIso, orderId]);
    }

    return {
      userId: reqRow.customer_id,
      title: `Delivery update for ${reqRow.order_number}`,
      message: input.issueReport
        ? `Delivery issue noted: ${input.issueReport}`
        : approaching
          ? `Your order ${reqRow.order_number} wà nítòsí! Rider is nearly at your drop-off point.`
          : input.status === 'IN_TRANSIT'
            ? 'Your order is on its way!'
            : `Partner delivery status: ${input.status.replace(/_/g, ' ').toLowerCase()}.`,
    };
  });

  await createNotificationSafe({
    ...notification,
    category: 'ORDER',
  });
}

export async function listDeliveryPartners() {
  const res = await getDb().query('SELECT * FROM delivery_partners ORDER BY name ASC');
  return res.rows.map((r) => ({ ...r, is_active: toBool(r.is_active) ? 1 : 0 }));
}
