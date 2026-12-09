import crypto from 'node:crypto';
import { getDb } from '../db/client';

const FORBIDDEN_HEALTH_KEYS = new Set([
  'requestedQuery',
  'medicineName',
  'diagnosis',
  'prescription',
  'pharmacistNote',
  'customerNote',
  'productName',
]);

export async function trackAnalyticsEvent(
  eventName: string,
  actorRole: string | null,
  metadata: Record<string, string | number | boolean | null> = {},
): Promise<void> {
  try {
    const sanitized: Record<string, string | number | boolean | null> = {};
    for (const [key, val] of Object.entries(metadata)) {
      if (!FORBIDDEN_HEALTH_KEYS.has(key)) {
        sanitized[key] = val;
      }
    }
    const db = getDb();
    await db.execute(
      'INSERT INTO analytics_events (id, event_name, actor_role, metadata_json, created_at) VALUES ($1, $2, $3, $4::jsonb, $5)',
      [crypto.randomUUID(), eventName, actorRole, JSON.stringify(sanitized), new Date().toISOString()],
    );
  } catch {
    // Analytics failure must never interrupt core commerce workflows
  }
}

export async function getAnalyticsSummary(): Promise<{
  totalSearches: number;
  enquiriesSubmitted: number;
  enquiriesConfirmed: number;
  ordersPlaced: number;
  ordersPaid: number;
}> {
  const db = getDb();
  const searches = await db.queryOne<{ c: number | string }>(
    "SELECT COUNT(*)::int AS c FROM analytics_events WHERE event_name = 'universal_search'",
  );
  const enquiries = await db.queryOne<{ c: number | string }>(
    `SELECT COUNT(*)::int AS c
     FROM availability_enquiries e
     JOIN businesses b ON b.id = e.business_id
     JOIN users u ON u.id = e.customer_id
     WHERE b.is_demo = FALSE AND u.is_demo = FALSE`,
  );
  const confirmed = await db.queryOne<{ c: number | string }>(
    `SELECT COUNT(*)::int AS c
     FROM availability_enquiries e
     JOIN businesses b ON b.id = e.business_id
     JOIN users u ON u.id = e.customer_id
     WHERE e.status = 'CONFIRMED_AVAILABLE' AND b.is_demo = FALSE AND u.is_demo = FALSE`,
  );
  const orders = await db.queryOne<{ c: number | string }>(
    'SELECT COUNT(*)::int AS c FROM orders WHERE is_demo = FALSE',
  );
  const paid = await db.queryOne<{ c: number | string }>(
    "SELECT COUNT(*)::int AS c FROM orders WHERE payment_status = 'PAID' AND is_demo = FALSE",
  );

  return {
    totalSearches: Number(searches?.c ?? 0),
    enquiriesSubmitted: Number(enquiries?.c ?? 0),
    enquiriesConfirmed: Number(confirmed?.c ?? 0),
    ordersPlaced: Number(orders?.c ?? 0),
    ordersPaid: Number(paid?.c ?? 0),
  };
}
