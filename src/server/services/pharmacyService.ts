import crypto from 'node:crypto';
import { getDb, toBool, toInt, toIso, toIsoOrNull, withTransaction } from '../db/client';
import type {
  AuthUser,
  AvailabilityConfidence,
  AvailabilityEnquiryRecord,
  EnquiryResponseRecord,
  EnquiryStatus,
  FulfilmentMethod,
} from '../../shared/types';
import { canTransitionEnquiry } from '../../shared/stateMachines';
import { ConflictError, ForbiddenError, NotFoundError } from '../middleware/errorHandler';
import { createNotificationSafe, expireOverdueEnquiries } from './jobScheduler';
import { trackAnalyticsEvent } from './analyticsService';

async function getConfiguredExpiryMinutes(): Promise<number> {
  const db = getDb();
  const row = await db.queryOne<{ value: string }>(
    "SELECT value FROM system_configurations WHERE key = 'enquiry_expiry_minutes' LIMIT 1",
  );
  const parsed = row ? Number(row.value) : 120;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 120;
}

async function hydrateEnquiries(rows: Record<string, unknown>[]): Promise<AvailabilityEnquiryRecord[]> {
  if (rows.length === 0) return [];
  const db = getDb();
  const enquiryIds = rows.map((r) => String(r.id));
  const respRes = await db.query(
    'SELECT * FROM enquiry_responses WHERE enquiry_id = ANY($1::text[])',
    [enquiryIds],
  );
  const respMap = new Map<string, Record<string, unknown>>();
  for (const r of respRes.rows) {
    respMap.set(String(r.enquiry_id), r);
  }

  return rows.map((r) => {
    const respRow = respMap.get(String(r.id));
    const response: EnquiryResponseRecord | null = respRow
      ? {
          id: String(respRow.id),
          enquiryId: String(respRow.enquiry_id),
          responderName: String(respRow.responder_name),
          statusSet: respRow.status_set as EnquiryStatus,
          availabilityConfidence: respRow.availability_confidence as AvailabilityConfidence,
          quotedPriceKobo:
            respRow.quoted_price_kobo !== null && respRow.quoted_price_kobo !== undefined
              ? toInt(respRow.quoted_price_kobo)
              : null,
          collectionReadyText: respRow.collection_ready_text ? String(respRow.collection_ready_text) : null,
          eligibleForLocalDelivery: toBool(respRow.eligible_for_local_delivery),
          pharmacistNote: String(respRow.pharmacist_note),
          createdAt: toIso(respRow.created_at),
        }
      : null;

    return {
      id: String(r.id),
      referenceCode: String(r.reference_code),
      customerId: String(r.customer_id),
      customerName: String(r.customer_name),
      customerPhone: String(r.customer_phone),
      businessId: String(r.business_id),
      businessName: String(r.business_name),
      businessSlug: String(r.business_slug),
      businessPhone: String(r.business_phone),
      businessArea: String(r.business_area),
      pharmacyProductId: r.pharmacy_product_id ? String(r.pharmacy_product_id) : null,
      requestedQuery: String(r.requested_query),
      quantityRequested: toInt(r.quantity_requested),
      customerNote: String(r.customer_note || ''),
      fulfilmentPreference: r.fulfilment_preference as FulfilmentMethod,
      status: r.status as EnquiryStatus,
      expiresAt: toIso(r.expires_at),
      respondedAt: toIsoOrNull(r.responded_at),
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
      response,
    };
  });
}

export async function createAvailabilityEnquiry(
  customer: AuthUser,
  input: {
    businessId: string;
    pharmacyProductId?: string | null;
    requestedQuery: string;
    quantityRequested: number;
    customerNote: string;
    fulfilmentPreference: FulfilmentMethod;
  },
): Promise<AvailabilityEnquiryRecord> {
  const expiryMins = await getConfiguredExpiryMinutes();
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAtIso = new Date(now.getTime() + expiryMins * 60 * 1000).toISOString();
  const id = crypto.randomUUID();
  const referenceCode = `ENQ-OSG-${crypto.randomInt(1000, 9999)}`;

  const { createdRow, staffIds } = await withTransaction(async (tx) => {
    const biz = await tx.queryOne<{
      id: string;
      name: string;
      organisation_id: string;
      type: string;
      verification_status: string;
    }>(
      "SELECT id, name, organisation_id, type, verification_status FROM businesses WHERE id = $1 AND type = 'PHARMACY' LIMIT 1",
      [input.businessId],
    );

    if (!biz) {
      throw new NotFoundError('Participating pharmacy not found.');
    }
    if (biz.verification_status === 'SUSPENDED') {
      throw new ConflictError('This pharmacy listing is currently suspended.');
    }

    if (input.pharmacyProductId) {
      const prod = await tx.queryOne('SELECT id FROM pharmacy_products WHERE id = $1 AND business_id = $2 LIMIT 1', [
        input.pharmacyProductId,
        biz.id,
      ]);
      if (!prod) {
        throw new NotFoundError('Referenced pharmacy product does not belong to this pharmacy.');
      }
    }

    await tx.execute(
      `INSERT INTO availability_enquiries (
        id, reference_code, customer_id, business_id, pharmacy_product_id,
        requested_query, quantity_requested, customer_note, fulfilment_preference,
        status, expires_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING', $10, $11, $12)`,
      [
        id,
        referenceCode,
        customer.id,
        biz.id,
        input.pharmacyProductId ?? null,
        input.requestedQuery,
        input.quantityRequested,
        input.customerNote,
        input.fulfilmentPreference,
        expiresAtIso,
        nowIso,
        nowIso,
      ],
    );

    const row = (await tx.queryOne(
      `SELECT e.*, u.full_name AS customer_name, u.phone AS customer_phone,
              b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
       FROM availability_enquiries e
       JOIN users u ON u.id = e.customer_id
       JOIN businesses b ON b.id = e.business_id
       WHERE e.id = $1`,
      [id],
    ))!;

    const staffRes = await tx.query<{ user_id: string }>(
      'SELECT user_id FROM organisation_memberships WHERE organisation_id = $1',
      [biz.organisation_id],
    );

    return { createdRow: row, staffIds: staffRes.rows.map((s) => s.user_id) };
  });

  for (const userId of staffIds) {
    await createNotificationSafe({
      userId,
      title: `New enquiry ${referenceCode}`,
      message: `A customer submitted an availability enquiry (${input.fulfilmentPreference.toLowerCase()}).`,
      category: 'ENQUIRY',
    });
  }

  await trackAnalyticsEvent('enquiry_submitted', customer.role, {
    fulfilmentPreference: input.fulfilmentPreference,
    businessId: input.businessId,
  });

  return (await hydrateEnquiries([createdRow]))[0];
}

export async function listCustomerEnquiries(customerId: string): Promise<AvailabilityEnquiryRecord[]> {
  await expireOverdueEnquiries();
  const db = getDb();
  const rowsRes = await db.query(
    `SELECT e.*, u.full_name AS customer_name, u.phone AS customer_phone,
            b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
     FROM availability_enquiries e
     JOIN users u ON u.id = e.customer_id
     JOIN businesses b ON b.id = e.business_id
     WHERE e.customer_id = $1
     ORDER BY e.created_at DESC`,
    [customerId],
  );
  return hydrateEnquiries(rowsRes.rows);
}

export async function listMerchantEnquiries(organisationId: string): Promise<AvailabilityEnquiryRecord[]> {
  await expireOverdueEnquiries();
  const db = getDb();
  const rowsRes = await db.query(
    `SELECT e.*, u.full_name AS customer_name, u.phone AS customer_phone,
            b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
     FROM availability_enquiries e
     JOIN users u ON u.id = e.customer_id
     JOIN businesses b ON b.id = e.business_id
     WHERE b.organisation_id = $1
     ORDER BY CASE WHEN e.status = 'PENDING' THEN 0 ELSE 1 END, e.created_at DESC`,
    [organisationId],
  );
  return hydrateEnquiries(rowsRes.rows);
}

export async function respondToEnquiry(
  merchantUser: AuthUser,
  organisationId: string,
  enquiryId: string,
  input: {
    status: 'CONFIRMED_AVAILABLE' | 'UNAVAILABLE' | 'RESPONDED';
    quotedPriceNaira?: number | null;
    collectionReadyText: string;
    eligibleForLocalDelivery: boolean;
    pharmacistNote: string;
  },
): Promise<AvailabilityEnquiryRecord> {
  await expireOverdueEnquiries();
  const nowIso = new Date().toISOString();

  const { fullRow, notifyCustomerId, referenceCode, businessName } = await withTransaction(async (tx) => {
    const row = await tx.queryOne<{
      id: string;
      status: EnquiryStatus;
      customer_id: string;
      reference_code: string;
      organisation_id: string;
      business_name: string;
      pharmacy_product_id: string | null;
    }>(
      `SELECT e.*, b.organisation_id, b.name AS business_name
       FROM availability_enquiries e
       JOIN businesses b ON b.id = e.business_id
       WHERE e.id = $1 LIMIT 1`,
      [enquiryId],
    );

    if (!row) {
      throw new NotFoundError('Availability enquiry not found.');
    }
    if (row.organisation_id !== organisationId) {
      throw new ForbiddenError('Cannot respond to another pharmacy organisation’s enquiry.');
    }
    if (!canTransitionEnquiry(row.status, input.status)) {
      throw new ConflictError(`Cannot transition enquiry from ${row.status} to ${input.status}.`);
    }

    const confidence: AvailabilityConfidence =
      input.status === 'CONFIRMED_AVAILABLE'
        ? 'PROVIDER_CONFIRMED'
        : input.status === 'UNAVAILABLE'
          ? 'UNAVAILABLE'
          : 'AWAITING_CONFIRMATION';

    const quotedPriceKobo =
      typeof input.quotedPriceNaira === 'number' ? Math.round(input.quotedPriceNaira * 100) : null;

    await tx.execute(
      `UPDATE availability_enquiries
       SET status = $1, responded_at = $2, updated_at = $3
       WHERE id = $4`,
      [input.status, nowIso, nowIso, enquiryId],
    );

    await tx.execute(
      `INSERT INTO enquiry_responses (
        id, enquiry_id, responder_user_id, responder_name, status_set,
        availability_confidence, quoted_price_kobo, collection_ready_text,
        eligible_for_local_delivery, pharmacist_note, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      ON CONFLICT(enquiry_id) DO UPDATE SET
        responder_user_id = excluded.responder_user_id,
        responder_name = excluded.responder_name,
        status_set = excluded.status_set,
        availability_confidence = excluded.availability_confidence,
        quoted_price_kobo = excluded.quoted_price_kobo,
        collection_ready_text = excluded.collection_ready_text,
        eligible_for_local_delivery = excluded.eligible_for_local_delivery,
        pharmacist_note = excluded.pharmacist_note,
        created_at = excluded.created_at`,
      [
        crypto.randomUUID(),
        enquiryId,
        merchantUser.id,
        merchantUser.fullName,
        input.status,
        confidence,
        quotedPriceKobo,
        input.collectionReadyText,
        Boolean(input.eligibleForLocalDelivery),
        input.pharmacistNote,
        nowIso,
      ],
    );

    if (row.pharmacy_product_id && (input.status === 'CONFIRMED_AVAILABLE' || input.status === 'UNAVAILABLE')) {
      await tx.execute(
        `UPDATE pharmacy_products
         SET availability_confidence = $1, last_confirmed_at = $2, updated_at = $3
         WHERE id = $4`,
        [confidence, nowIso, nowIso, row.pharmacy_product_id],
      );
    }

    const updatedRow = (await tx.queryOne(
      `SELECT e.*, u.full_name AS customer_name, u.phone AS customer_phone,
              b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
       FROM availability_enquiries e
       JOIN users u ON u.id = e.customer_id
       JOIN businesses b ON b.id = e.business_id
       WHERE e.id = $1`,
      [enquiryId],
    ))!;

    return {
      fullRow: updatedRow,
      notifyCustomerId: row.customer_id,
      referenceCode: row.reference_code,
      businessName: row.business_name,
    };
  });

  await createNotificationSafe({
    userId: notifyCustomerId,
    title: `Pharmacy update on ${referenceCode}`,
    message: `${businessName} marked your enquiry as ${input.status.replace('_', ' ').toLowerCase()}.`,
    category: 'ENQUIRY',
  });

  await trackAnalyticsEvent('enquiry_responded', merchantUser.role, {
    status: input.status,
  });

  return (await hydrateEnquiries([fullRow]))[0];
}

export async function cancelCustomerEnquiry(
  customerId: string,
  enquiryId: string,
): Promise<AvailabilityEnquiryRecord> {
  const nowIso = new Date().toISOString();
  const fullRow = await withTransaction(async (tx) => {
    const existing = await tx.queryOne<{ id: string; customer_id: string; status: EnquiryStatus }>(
      'SELECT id, customer_id, status FROM availability_enquiries WHERE id = $1 LIMIT 1',
      [enquiryId],
    );
    if (!existing) throw new NotFoundError('Enquiry not found.');
    if (existing.customer_id !== customerId) throw new ForbiddenError('Not authorised to cancel this enquiry.');
    if (!canTransitionEnquiry(existing.status, 'CANCELLED')) {
      throw new ConflictError(`Cannot cancel enquiry in ${existing.status} state.`);
    }
    await tx.execute("UPDATE availability_enquiries SET status = 'CANCELLED', updated_at = $1 WHERE id = $2", [
      nowIso,
      enquiryId,
    ]);
    return (await tx.queryOne(
      `SELECT e.*, u.full_name AS customer_name, u.phone AS customer_phone,
              b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
       FROM availability_enquiries e
       JOIN users u ON u.id = e.customer_id
       JOIN businesses b ON b.id = e.business_id
       WHERE e.id = $1`,
      [enquiryId],
    ))!;
  });
  return (await hydrateEnquiries([fullRow]))[0];
}
