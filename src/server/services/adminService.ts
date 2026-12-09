import crypto from 'node:crypto';
import { getDb, toBool, toIso, withTransaction, type DbExecutor } from '../db/client';
import type {
  AuditLogRecord,
  AuthUser,
  PharmacyProductItem,
  ProductListingStatus,
  ProductRegulatoryClassification,
  SupportTicketRecord,
  VerificationStatus,
} from '../../shared/types';
import { NotFoundError, ConflictError } from '../middleware/errorHandler';
import { sanitizeLogValue } from '../middleware/requestLogger';
import { listBusinesses, mapPharmacyProductRow } from './searchService';
import { hydrateOrders } from './orderService';
import { getAnalyticsSummary } from './analyticsService';
import { expireOverdueEnquiries, createNotificationSafe } from './jobScheduler';
import { isDemoDataEnabled } from '../config/demoConfig';
import { revokeAllUserSessions } from '../middleware/auth';
import { getLatestVerificationForBusiness } from './verificationService';

export interface RecordAuditParams {
  actor?: Pick<AuthUser, 'id' | 'email' | 'role'> | null;
  actorId?: string;
  actorEmail?: string;
  actorRole?: string;
  action: string;
  entityType: string;
  entityId: string;
  details: string;
  outcome?: 'SUCCESS' | 'FAILURE';
  requestId?: string | null;
  metadata?: Record<string, unknown>;
}

export async function recordAuditLog(params: RecordAuditParams, executor?: DbExecutor): Promise<void> {
  const db = executor ?? getDb();
  const id = crypto.randomUUID();
  const eventId = crypto.randomUUID();
  const actorId = params.actor?.id ?? params.actorId ?? 'anonymous';
  const actorEmail = params.actor?.email ?? params.actorEmail ?? '';
  const actorRole = params.actor?.role ?? params.actorRole ?? 'SYSTEM';
  const outcome = params.outcome ?? 'SUCCESS';
  const safeMeta = params.metadata ? sanitizeLogValue(params.metadata) : {};

  await db.execute(
    `INSERT INTO audit_logs (
      id, event_id, actor_id, actor_email, actor_role, action,
      entity_type, entity_id, outcome, request_id, details, metadata_json, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, NOW())`,
    [
      id,
      eventId,
      actorId,
      actorEmail,
      actorRole,
      params.action,
      params.entityType,
      params.entityId,
      outcome,
      params.requestId ?? null,
      params.details,
      JSON.stringify(safeMeta),
    ],
  );
}

export async function recordAuditLogSafe(params: RecordAuditParams, executor?: DbExecutor): Promise<void> {
  try {
    await recordAuditLog(params, executor);
  } catch {
    // Non-blocking audit fallback for failure logging
  }
}

export async function getAdminDashboardOverview() {
  await expireOverdueEnquiries();
  const db = getDb();
  const demoEnabled = isDemoDataEnabled();

  const usersRes = await db.query(
    `SELECT id, email, full_name, phone, role, default_area, is_suspended, is_demo, created_at
     FROM users
     ${demoEnabled ? '' : 'WHERE is_demo = FALSE'}
     ORDER BY created_at DESC LIMIT 100`,
  );

  const businesses = await listBusinesses({
    includeSuspended: true,
    includeUnverified: true,
    includeDemo: demoEnabled,
  });
  const bizMap = new Map(businesses.map((b) => [b.id, b]));

  const productRes = await db.query(
    `SELECT * FROM pharmacy_products
     ORDER BY CASE WHEN listing_status = 'PENDING_ADMIN_APPROVAL' THEN 0 ELSE 1 END, created_at DESC`,
  );

  const pharmacyProducts: PharmacyProductItem[] = productRes.rows
    .filter((p) => bizMap.has(String(p.business_id)))
    .map((p) => {
      const b = bizMap.get(String(p.business_id))!;
      return mapPharmacyProductRow(p, b);
    });

  const enquiriesRes = await db.query(
    `SELECT e.id, e.reference_code, e.requested_query, e.status, e.fulfilment_preference,
            e.created_at, e.expires_at, b.name AS business_name, b.is_demo AS business_is_demo,
            u.full_name AS customer_name, u.is_demo AS customer_is_demo
     FROM availability_enquiries e
     JOIN businesses b ON b.id = e.business_id
     JOIN users u ON u.id = e.customer_id
     ${demoEnabled ? '' : 'WHERE b.is_demo = FALSE AND u.is_demo = FALSE'}
     ORDER BY e.created_at DESC LIMIT 60`,
  );

  const orderRes = await db.query(
    `SELECT o.*, u.full_name AS customer_name, u.phone AS customer_phone,
            b.name AS business_name, b.slug AS business_slug, b.phone AS business_phone, b.area AS business_area
     FROM orders o
     JOIN users u ON u.id = o.customer_id
     JOIN businesses b ON b.id = o.business_id
     ${demoEnabled ? '' : 'WHERE o.is_demo = FALSE'}
     ORDER BY o.created_at DESC LIMIT 60`,
  );
  const orders = await hydrateOrders(orderRes.rows);

  const ticketsRes = await db.query(
    `SELECT t.*, u.full_name AS user_name
     FROM support_tickets t
     JOIN users u ON u.id = t.user_id
     ${demoEnabled ? '' : 'WHERE u.is_demo = FALSE'}
     ORDER BY CASE WHEN t.status = 'OPEN' THEN 0 ELSE 1 END, t.created_at DESC`,
  );

  const mappedTickets: SupportTicketRecord[] = ticketsRes.rows.map((t) => ({
    id: String(t.id),
    referenceCode: String(t.reference_code),
    userId: String(t.user_id),
    userName: String(t.user_name),
    subject: String(t.subject),
    category: t.category as SupportTicketRecord['category'],
    description: String(t.description),
    status: t.status as SupportTicketRecord['status'],
    resolutionNote: t.resolution_note ? String(t.resolution_note) : null,
    createdAt: toIso(t.created_at),
    updatedAt: toIso(t.updated_at),
  }));

  const auditRes = await db.query('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 100');

  const auditLogs: AuditLogRecord[] = auditRes.rows.map((a) => ({
    id: String(a.id),
    actorId: String(a.actor_id),
    actorEmail: String(a.actor_email),
    actorRole: String(a.actor_role),
    action: String(a.action),
    entityType: String(a.entity_type),
    entityId: String(a.entity_id),
    details: String(a.details),
    createdAt: toIso(a.created_at),
  }));

  const configRes = await db.query('SELECT * FROM system_configurations ORDER BY key ASC');

  const verificationsByBusinessId: Record<string, Awaited<ReturnType<typeof getLatestVerificationForBusiness>>> = {};
  for (const b of businesses) {
    verificationsByBusinessId[b.id] = await getLatestVerificationForBusiness(b.id);
  }

  return {
    demoDataEnabled: demoEnabled,
    users: usersRes.rows.map((u) => ({
      ...u,
      is_demo: toBool(u.is_demo),
      is_suspended: toBool(u.is_suspended) ? 1 : 0,
      created_at: toIso(u.created_at),
    })),
    businesses,
    verificationsByBusinessId,
    pharmacyProducts,
    enquiries: enquiriesRes.rows.map((e) => ({
      ...e,
      is_demo: toBool(e.business_is_demo) || toBool(e.customer_is_demo),
      created_at: toIso(e.created_at),
      expires_at: toIso(e.expires_at),
    })),
    orders,
    tickets: mappedTickets,
    auditLogs,
    configurations: configRes.rows.map((c) => ({ ...c, updated_at: toIso(c.updated_at) })),
    analytics: await getAnalyticsSummary(),
  };
}

export async function classifyPharmacyProduct(
  admin: AuthUser,
  productId: string,
  input: {
    regulatoryClassification: ProductRegulatoryClassification;
    listingStatus: ProductListingStatus;
    reason: string;
  },
  requestId?: string,
): Promise<void> {
  const nowIso = new Date().toISOString();
  await withTransaction(async (tx) => {
    const existing = await tx.queryOne<{ id: string; name: string }>(
      'SELECT id, name FROM pharmacy_products WHERE id = $1 LIMIT 1',
      [productId],
    );
    if (!existing) throw new NotFoundError('Pharmacy product not found.');

    const requiresRx = input.regulatoryClassification === 'REQUIRES_PRESCRIPTION';
    const requiresReview =
      input.regulatoryClassification === 'REQUIRES_PHARMACIST_REVIEW' ||
      input.regulatoryClassification === 'REQUIRES_PRESCRIPTION';
    const effectiveListingStatus: ProductListingStatus =
      input.regulatoryClassification === 'PROHIBITED_CONTROLLED' ? 'PAUSED' : input.listingStatus;

    await tx.execute(
      `UPDATE pharmacy_products
       SET regulatory_classification = $1, listing_status = $2, requires_prescription = $3, requires_pharmacist_review = $4, updated_at = $5
       WHERE id = $6`,
      [input.regulatoryClassification, effectiveListingStatus, requiresRx, requiresReview, nowIso, productId],
    );
  });

  await recordAuditLog({
    actor: admin,
    action: `PHARMACY_PRODUCT_${input.regulatoryClassification}`,
    entityType: 'PHARMACY_PRODUCT',
    entityId: productId,
    requestId,
    details: `${input.listingStatus} · ${input.reason}`,
  });
}

export async function verifyOrSuspendBusiness(
  admin: AuthUser,
  businessId: string,
  input: {
    verificationStatus: VerificationStatus;
    hoursVerified: boolean;
    reviewNote: string;
  },
  requestId?: string,
): Promise<void> {
  const nowIso = new Date().toISOString();
  const outcome = await withTransaction(async (tx) => {
    const biz = await tx.queryOne<{
      id: string;
      organisation_id: string;
      name: string;
      type: string;
      area: string;
      address: string;
      phone: string;
      verification_status: VerificationStatus;
      pcn_license_ref: string | null;
      superintendent_pharmacist: string | null;
    }>(
      `SELECT id, organisation_id, name, type, area, address, phone, verification_status, pcn_license_ref, superintendent_pharmacist
       FROM businesses WHERE id = $1 LIMIT 1`,
      [businessId],
    );
    if (!biz) throw new NotFoundError('Business not found.');

    if (
      biz.verification_status === input.verificationStatus &&
      (input.verificationStatus === 'VERIFIED' ||
        input.verificationStatus === 'REJECTED' ||
        input.verificationStatus === 'RESUBMISSION_REQUIRED' ||
        input.verificationStatus === 'SUSPENDED')
    ) {
      throw new ConflictError(
        `Business is already marked ${input.verificationStatus.toLowerCase().replace(/_/g, ' ')}.`,
      );
    }

    await tx.execute(
      'UPDATE businesses SET verification_status = $1, hours_verified = $2, updated_at = $3 WHERE id = $4',
      [input.verificationStatus, Boolean(input.hoursVerified), nowIso, businessId],
    );

    const pendingRow = await tx.queryOne<{ id: string }>(
      `SELECT id FROM business_verifications
       WHERE business_id = $1 AND decision_status IN ('PENDING', 'PENDING_REVIEW')
       ORDER BY COALESCE(submitted_at, created_at) DESC, created_at DESC, id DESC
       LIMIT 1`,
      [businessId],
    );

    if (pendingRow) {
      await tx.execute(
        `UPDATE business_verifications
         SET reviewer_id = $1, decision_status = $2, review_note = $3, reviewed_at = $4
         WHERE id = $5`,
        [admin.id, input.verificationStatus, input.reviewNote, nowIso, pendingRow.id],
      );
    } else {
      await tx.execute(
        `INSERT INTO business_verifications (
          id, business_id, submitted_business_name, submitted_category, submitted_address, submitted_area, submitted_phone,
          submitted_license_ref, submitted_pharmacist_name, submitted_by, submitted_at,
          reviewer_id, decision_status, review_note, reviewed_at, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, NULL, $10, $11, $12, $13, $14)`,
        [
          crypto.randomUUID(),
          businessId,
          biz.name,
          biz.type,
          biz.address,
          biz.area,
          biz.phone,
          biz.pcn_license_ref || '',
          biz.superintendent_pharmacist || '',
          admin.id,
          input.verificationStatus,
          input.reviewNote,
          nowIso,
          nowIso,
        ],
      );
    }

    return biz;
  });

  const db = getDb();
  const membersRes = await db.query<{ user_id: string }>(
    'SELECT user_id FROM organisation_memberships WHERE organisation_id = $1',
    [outcome.organisation_id],
  );

  const statusHeadline =
    input.verificationStatus === 'VERIFIED'
      ? 'Business verified & live in discovery'
      : input.verificationStatus === 'RESUBMISSION_REQUIRED'
        ? 'Additional information requested'
        : input.verificationStatus === 'REJECTED'
          ? 'Verification declined'
          : input.verificationStatus === 'SUSPENDED'
            ? 'Business listing suspended'
            : 'Verification status updated';

  for (const m of membersRes.rows) {
    await createNotificationSafe({
      userId: m.user_id,
      title: statusHeadline,
      message: `${outcome.name}: ${input.reviewNote}`,
      category: 'SYSTEM',
    });
  }

  await recordAuditLog({
    actor: admin,
    action: `BUSINESS_${input.verificationStatus}`,
    entityType: 'BUSINESS',
    entityId: businessId,
    requestId,
    details: input.reviewNote,
    metadata: { verificationStatus: input.verificationStatus, hoursVerified: input.hoursVerified },
  });
}

export async function toggleUserSuspension(
  admin: AuthUser,
  userId: string,
  suspended: boolean,
  requestId?: string,
): Promise<void> {
  const db = getDb();
  const res = await db.execute('UPDATE users SET is_suspended = $1, updated_at = $2 WHERE id = $3', [
    Boolean(suspended),
    new Date().toISOString(),
    userId,
  ]);
  if (res.rowCount === 0) throw new NotFoundError('User not found.');
  if (suspended) {
    await revokeAllUserSessions(userId);
  }
  await recordAuditLog({
    actor: admin,
    action: suspended ? 'USER_SUSPENDED' : 'USER_RESTORED',
    entityType: 'USER',
    entityId: userId,
    requestId,
    details: suspended ? 'Account suspended by Nítòsí operations administrator' : 'Account restored',
  });
}

export async function resolveSupportTicket(
  admin: AuthUser,
  ticketId: string,
  status: 'IN_PROGRESS' | 'RESOLVED',
  resolutionNote: string,
  requestId?: string,
): Promise<void> {
  const nowIso = new Date().toISOString();
  const db = getDb();
  const res = await db.execute(
    'UPDATE support_tickets SET status = $1, resolution_note = $2, updated_at = $3 WHERE id = $4',
    [status, resolutionNote, nowIso, ticketId],
  );
  if (res.rowCount === 0) throw new NotFoundError('Support ticket not found.');

  await recordAuditLog({
    actor: admin,
    action: `TICKET_${status}`,
    entityType: 'SUPPORT_TICKET',
    entityId: ticketId,
    requestId,
    details: resolutionNote,
  });
}

export async function updateSystemConfiguration(
  admin: AuthUser,
  key: string,
  value: string,
  requestId?: string,
): Promise<void> {
  const nowIso = new Date().toISOString();
  const db = getDb();
  const res = await db.execute('UPDATE system_configurations SET value = $1, updated_at = $2 WHERE key = $3', [
    value,
    nowIso,
    key,
  ]);
  if (res.rowCount === 0) throw new NotFoundError('Configuration key not found.');

  await recordAuditLog({
    actor: admin,
    action: 'SYSTEM_CONFIG_UPDATED',
    entityType: 'CONFIG',
    entityId: key,
    requestId,
    details: `Updated ${key} = ${value}`,
  });
}
