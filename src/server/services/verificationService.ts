import crypto from 'node:crypto';
import path from 'node:path';
import { getDb, toInt, toIso, toIsoOrNull, withTransaction } from '../db/client';
import type {
  AuthUser,
  BusinessCategoryChoice,
  BusinessType,
  BusinessVerificationRecord,
  VerificationPhotoRecord,
  VerificationStatus,
} from '../../shared/types';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  AppError,
} from '../middleware/errorHandler';
import {
  deleteVerificationImage,
  readVerificationImage,
  saveVerificationImageBlob,
  validateVerificationImageBuffer,
} from './storageService';
import { createNotificationSafe } from './jobScheduler';
import { recordAuditLogSafe } from './adminService';

const CATEGORY_MAP: Record<
  BusinessCategoryChoice,
  { businessType: BusinessType; categoryLabel: string }
> = {
  PHARMACY: { businessType: 'PHARMACY', categoryLabel: 'Community Pharmacy' },
  RESTAURANT: { businessType: 'RESTAURANT', categoryLabel: 'Independent Kitchen' },
  RETAIL: { businessType: 'LOCAL_BUSINESS', categoryLabel: 'Retail Store' },
  OTHER_LOCAL_BUSINESS: { businessType: 'LOCAL_BUSINESS', categoryLabel: 'Other Local Business' },
};

function sanitizeFilename(raw: string): string {
  const base = path.basename(raw || 'premises.jpg').replace(/[^\w.-]+/g, '_');
  return base.slice(0, 120) || 'premises.jpg';
}

function mapPhotoRow(r: Record<string, unknown>): VerificationPhotoRecord {
  return {
    id: String(r.id),
    businessId: String(r.business_id),
    verificationId: r.verification_id ? String(r.verification_id) : null,
    originalFilename: String(r.original_filename),
    mimeType: String(r.mime_type),
    sizeBytes: toInt(r.size_bytes),
    createdAt: toIso(r.created_at),
  };
}

export async function getLatestVerificationForBusiness(businessId: string): Promise<BusinessVerificationRecord | null> {
  const db = getDb();
  const row = await db.queryOne<Record<string, unknown>>(
    `SELECT bv.*, u.email AS reviewer_email
     FROM business_verifications bv
     LEFT JOIN users u ON u.id = bv.reviewer_id
     WHERE bv.business_id = $1
     ORDER BY COALESCE(bv.reviewed_at, bv.submitted_at, bv.created_at) DESC, bv.created_at DESC, bv.id DESC
     LIMIT 1`,
    [businessId],
  );

  if (!row) return null;

  const photoRes = await db.query(
    `SELECT id, business_id, verification_id, original_filename, mime_type, size_bytes, created_at
     FROM business_verification_photos
     WHERE business_id = $1 AND verification_id = $2
     ORDER BY created_at ASC`,
    [businessId, String(row.id)],
  );

  return {
    id: String(row.id),
    businessId: String(row.business_id),
    submittedBusinessName: String(row.submitted_business_name || ''),
    submittedCategory: String(row.submitted_category || ''),
    submittedAddress: String(row.submitted_address || ''),
    submittedArea: String(row.submitted_area || ''),
    submittedPhone: String(row.submitted_phone || ''),
    submittedLicenseRef: String(row.submitted_license_ref || ''),
    submittedPharmacistName: String(row.submitted_pharmacist_name || ''),
    decisionStatus: row.decision_status as VerificationStatus,
    reviewNote: String(row.review_note || ''),
    reviewerId: row.reviewer_id ? String(row.reviewer_id) : null,
    reviewerEmail: row.reviewer_email ? String(row.reviewer_email) : null,
    submittedAt: toIsoOrNull(row.submitted_at),
    reviewedAt: toIsoOrNull(row.reviewed_at),
    photos: photoRes.rows.map(mapPhotoRow),
  };
}

export async function getMerchantVerificationWorkspace(organisationId: string): Promise<{
  verificationStatus: VerificationStatus;
  latestVerification: BusinessVerificationRecord | null;
  draftPhotos: VerificationPhotoRecord[];
}> {
  const db = getDb();
  const biz = await db.queryOne<{ id: string; verification_status: VerificationStatus }>(
    'SELECT id, verification_status FROM businesses WHERE organisation_id = $1 LIMIT 1',
    [organisationId],
  );

  if (!biz) throw new NotFoundError('Business not found for organisation.');

  const latestVerification = await getLatestVerificationForBusiness(biz.id);
  const draftRes = await db.query(
    `SELECT id, business_id, verification_id, original_filename, mime_type, size_bytes, created_at
     FROM business_verification_photos
     WHERE business_id = $1 AND verification_id IS NULL
     ORDER BY created_at ASC`,
    [biz.id],
  );

  return {
    verificationStatus: biz.verification_status,
    latestVerification,
    draftPhotos: draftRes.rows.map(mapPhotoRow),
  };
}

export async function uploadBusinessVerificationPhoto(params: {
  organisationId: string;
  userId: string;
  buffer: Buffer;
  declaredMimeType?: string;
  originalFilename: string;
}): Promise<VerificationPhotoRecord> {
  const validated = validateVerificationImageBuffer({
    buffer: params.buffer,
    declaredMimeType: params.declaredMimeType,
  });

  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const cleanName = sanitizeFilename(params.originalFilename);

  const businessId = await withTransaction(async (tx) => {
    const biz = await tx.queryOne<{ id: string; verification_status: VerificationStatus }>(
      'SELECT id, verification_status FROM businesses WHERE organisation_id = $1 LIMIT 1',
      [params.organisationId],
    );

    if (!biz) throw new NotFoundError('Business not found.');
    if (biz.verification_status === 'PENDING' || biz.verification_status === 'PENDING_REVIEW') {
      throw new ConflictError('Verification is currently under review. Modifications are locked until review finishes.');
    }

    const countRow = await tx.queryOne<{ c: number | string }>(
      'SELECT COUNT(*)::int AS c FROM business_verification_photos WHERE business_id = $1 AND verification_id IS NULL',
      [biz.id],
    );
    if (Number(countRow?.c ?? 0) >= 8) {
      throw new AppError(400, 'TOO_MANY_DRAFT_PHOTOS', 'Remove an unused draft photo before uploading another.');
    }

    await tx.execute(
      `INSERT INTO business_verification_photos (
        id, business_id, verification_id, original_filename, mime_type, size_bytes, storage_key, uploaded_by, created_at
      ) VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8)`,
      [id, biz.id, cleanName, validated.mimeType, validated.sizeBytes, validated.storageKey, params.userId, createdAt],
    );

    await saveVerificationImageBlob(
      {
        storageKey: validated.storageKey,
        mimeType: validated.mimeType,
        buffer: params.buffer,
      },
      tx,
    );

    return biz.id;
  });

  return {
    id,
    businessId,
    verificationId: null,
    originalFilename: cleanName,
    mimeType: validated.mimeType,
    sizeBytes: validated.sizeBytes,
    createdAt,
  };
}

export async function removeBusinessVerificationPhoto(organisationId: string, photoId: string): Promise<void> {
  const row = await withTransaction(async (tx) => {
    const found = await tx.queryOne<{
      id: string;
      storage_key: string;
      verification_id: string | null;
      organisation_id: string;
      verification_status: VerificationStatus;
    }>(
      `SELECT p.id, p.storage_key, p.verification_id, b.organisation_id, b.verification_status
       FROM business_verification_photos p
       JOIN businesses b ON b.id = p.business_id
       WHERE p.id = $1
       LIMIT 1`,
      [photoId],
    );

    if (!found) throw new NotFoundError('Photograph not found.');
    if (found.organisation_id !== organisationId) {
      throw new ForbiddenError('You can only manage photographs for your own business.');
    }
    if (found.verification_status === 'PENDING' || found.verification_status === 'PENDING_REVIEW') {
      throw new ConflictError('Cannot delete photographs while verification is under administrative review.');
    }

    await tx.execute('DELETE FROM business_verification_photos WHERE id = $1', [photoId]);
    return found;
  });

  if (!row.verification_id) {
    await deleteVerificationImage(row.storage_key);
  }
}

export async function submitBusinessVerification(params: {
  organisationId: string;
  userId: string;
  userEmail?: string;
  userRole?: string;
  requestId?: string;
  input: {
    businessName: string;
    businessCategory: BusinessCategoryChoice;
    address: string;
    area: string;
    phone: string;
    photoIds: string[];
    pcnLicenseRef?: string;
    superintendentPharmacist?: string;
  };
}): Promise<BusinessVerificationRecord> {
  const nowIso = new Date().toISOString();
  const uniquePhotoIds = Array.from(new Set(params.input.photoIds));
  const categoryInfo = CATEGORY_MAP[params.input.businessCategory];

  const businessId = await withTransaction(async (tx) => {
    const biz = await tx.queryOne<{
      id: string;
      verification_status: VerificationStatus;
      pcn_license_ref: string | null;
      superintendent_pharmacist: string | null;
    }>(
      'SELECT id, verification_status, pcn_license_ref, superintendent_pharmacist FROM businesses WHERE organisation_id = $1 LIMIT 1',
      [params.organisationId],
    );

    if (!biz) throw new NotFoundError('Business profile not found.');

    if (biz.verification_status === 'PENDING' || biz.verification_status === 'PENDING_REVIEW') {
      throw new ConflictError('Verification details are already pending administrative review.');
    }
    if (biz.verification_status === 'VERIFIED') {
      throw new ConflictError('Your business is already verified.');
    }

    const ownedPhotosRes = await tx.query(
      `SELECT id, business_id, verification_id, original_filename, mime_type, size_bytes, storage_key, created_at
       FROM business_verification_photos
       WHERE id = ANY($1::text[]) AND business_id = $2`,
      [uniquePhotoIds, biz.id],
    );

    if (ownedPhotosRes.rows.length !== uniquePhotoIds.length) {
      throw new AppError(
        400,
        'INVALID_VERIFICATION_PHOTOS',
        'One or more uploaded premises photographs could not be verified for your business.',
      );
    }

    const verificationId = crypto.randomUUID();
    const cleanPcn = params.input.pcnLicenseRef?.trim() || biz.pcn_license_ref || '';
    const cleanPharm = params.input.superintendentPharmacist?.trim() || biz.superintendent_pharmacist || '';

    await tx.execute(
      `INSERT INTO business_verifications (
        id, business_id, submitted_business_name, submitted_category, submitted_address, submitted_area,
        submitted_phone, submitted_license_ref, submitted_pharmacist_name, submitted_by, submitted_at,
        reviewer_id, decision_status, review_note, reviewed_at, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NULL, 'PENDING', '', NULL, $12)`,
      [
        verificationId,
        biz.id,
        params.input.businessName,
        params.input.businessCategory,
        params.input.address,
        params.input.area,
        params.input.phone,
        cleanPcn,
        cleanPharm,
        params.userId,
        nowIso,
        nowIso,
      ],
    );

    for (const pRow of ownedPhotosRes.rows) {
      if (pRow.verification_id === null) {
        await tx.execute('UPDATE business_verification_photos SET verification_id = $1 WHERE id = $2', [
          verificationId,
          String(pRow.id),
        ]);
      } else {
        const baseStorageKey = String(pRow.storage_key).includes('-ref-')
          ? String(pRow.storage_key).slice(String(pRow.storage_key).lastIndexOf('-ref-') + 5)
          : String(pRow.storage_key);
        await tx.execute(
          `INSERT INTO business_verification_photos (
            id, business_id, verification_id, original_filename, mime_type, size_bytes, storage_key, uploaded_by, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            crypto.randomUUID(),
            biz.id,
            verificationId,
            String(pRow.original_filename),
            String(pRow.mime_type),
            toInt(pRow.size_bytes),
            `${crypto.randomUUID()}-ref-${baseStorageKey}`,
            params.userId,
            nowIso,
          ],
        );
      }
    }

    await tx.execute(
      `UPDATE businesses
       SET name = $1,
           type = $2,
           category_label = $3,
           address = $4,
           area = $5,
           phone = $6,
           pcn_license_ref = NULLIF($7, ''),
           superintendent_pharmacist = NULLIF($8, ''),
           verification_status = 'PENDING',
           updated_at = $9
       WHERE id = $10`,
      [
        params.input.businessName,
        categoryInfo.businessType,
        categoryInfo.categoryLabel,
        params.input.address,
        params.input.area,
        params.input.phone,
        cleanPcn,
        cleanPharm,
        nowIso,
        biz.id,
      ],
    );

    return biz.id;
  });

  await createNotificationSafe({
    userId: params.userId,
    title: 'Verification submitted',
    message: `${params.input.businessName} is now pending review by Nítòsí Operations.`,
    category: 'SYSTEM',
  });

  await recordAuditLogSafe({
    actorId: params.userId,
    actorEmail: params.userEmail || '',
    actorRole: params.userRole || 'MERCHANT_OWNER',
    action: 'BUSINESS_VERIFICATION_SUBMITTED',
    entityType: 'BUSINESS',
    entityId: businessId,
    requestId: params.requestId,
    details: `${params.input.businessName} (${params.input.businessCategory}) submitted with ${uniquePhotoIds.length} premises photo(s).`,
  });

  return (await getLatestVerificationForBusiness(businessId))!;
}

export async function getAuthorizedVerificationPhoto(
  actor: AuthUser,
  photoId: string,
): Promise<{ buffer: Buffer; mimeType: string; filename: string }> {
  const db = getDb();
  const row = await db.queryOne<{
    id: string;
    original_filename: string;
    mime_type: string;
    storage_key: string;
    organisation_id: string;
  }>(
    `SELECT p.id, p.original_filename, p.mime_type, p.storage_key, b.organisation_id
     FROM business_verification_photos p
     JOIN businesses b ON b.id = p.business_id
     WHERE p.id = $1
     LIMIT 1`,
    [photoId],
  );

  if (!row) {
    throw new NotFoundError('Verification photograph not found.');
  }

  const isAdmin = actor.role === 'ADMIN';
  const isOwner = Boolean(actor.organisationId && actor.organisationId === row.organisation_id);
  if (!isAdmin && !isOwner) {
    throw new ForbiddenError('Access to private verification photographs is restricted.');
  }

  const actualKey = row.storage_key.includes('-ref-')
    ? row.storage_key.slice(row.storage_key.lastIndexOf('-ref-') + 5)
    : row.storage_key;

  const buffer = await readVerificationImage(actualKey);
  if (!buffer) {
    throw new NotFoundError('Photograph file is no longer present in storage.');
  }

  return {
    buffer,
    mimeType: row.mime_type,
    filename: row.original_filename,
  };
}
