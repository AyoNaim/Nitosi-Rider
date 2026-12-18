import crypto from 'node:crypto';
import path from 'node:path';
import { getDb, toBool, toInt, withTransaction } from '../db/client';
import {
  isCanonicalRequiredColumn,
  reconcileRiderTableConstraints,
  registerRiderSchemaCacheResetListener,
} from '../db/reconcileRiderConstraints';
import {
  AppError,
  ConflictError,
  extractPgErrorDetails,
  ForbiddenError,
  NotFoundError,
} from '../middleware/errorHandler';
import { hashPassword, revokeAllUserSessions } from '../middleware/auth';
import { validateVerificationImageBuffer } from './storageService';
import { createNotificationSafe } from './jobScheduler';
import { recordAuditLogSafe } from './adminService';
import { resolveOrLinkUserForRiderRegistration } from './betterAuthBridge';
import { sendEmailVerificationOtp } from './emailService';
import {
  formatRoleAccountLabel,
  issueOtpCodeRecord,
  OTP_RESEND_COOLDOWN_SECONDS,
  OTP_TTL_MINUTES,
  OTP_TTL_SECONDS,
} from './otpAuthService';
import { validateIncomingGpsPoint } from './locationService';
import { flushRealtimeBroadcasts, publishRealtimeEvent } from './realtimeService';
import { emitStructuredLog } from '../middleware/requestLogger';
import type {
  AuthUser,
  RiderProfileRecord,
  RiderVerificationDocumentRecord,
  RiderVerificationStatus,
} from '../../shared/types';
import { canTransitionRiderVerification } from '../../shared/stateMachines';

function sanitizeFilename(name: string): string {
  const base = path.basename(name || 'motorcycle-photo.jpg');
  return base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'motorcycle-photo.jpg';
}

let cachedHasDocUploadedByCol: boolean | null = null;
registerRiderSchemaCacheResetListener(() => {
  cachedHasDocUploadedByCol = null;
});

async function hasRiderDocUploadedByColumn(): Promise<boolean> {
  if (cachedHasDocUploadedByCol !== null) {
    return cachedHasDocUploadedByCol;
  }
  try {
    const row = await getDb().queryOne<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name = 'rider_verification_documents'
         AND column_name = 'uploaded_by'
       LIMIT 1`,
    );
    cachedHasDocUploadedByCol = Boolean(row);
  } catch {
    cachedHasDocUploadedByCol = false;
  }
  return cachedHasDocUploadedByCol;
}

async function runWithConstraintRecovery<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const pgDetails = extractPgErrorDetails(err);
    const pgCode = pgDetails.code;
    const isRecoverableNotNull =
      pgCode === '23502' && !isCanonicalRequiredColumn(pgDetails.table, pgDetails.column);
    if (pgCode === '23514' || pgCode === '22001' || isRecoverableNotNull) {
      await reconcileRiderTableConstraints();
      return fn();
    }
    throw err;
  }
}

interface CachedPhotoUploadEntry {
  docId: string;
  reapprovalTriggered: boolean;
  expiresAtMs: number;
}

const PHOTO_UPLOAD_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const recentVehiclePhotoUploads = new Map<string, CachedPhotoUploadEntry>();

function prunePhotoUploadCache(nowMs: number): void {
  for (const [key, entry] of recentVehiclePhotoUploads.entries()) {
    if (entry.expiresAtMs <= nowMs) {
      recentVehiclePhotoUploads.delete(key);
    }
  }
  while (recentVehiclePhotoUploads.size > 500) {
    const oldest = recentVehiclePhotoUploads.keys().next().value;
    if (!oldest) break;
    recentVehiclePhotoUploads.delete(oldest);
  }
}

export function mapRiderProfileRow(row: Record<string, unknown>, emailOverride?: string): RiderProfileRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    fullName: String(row.full_name),
    email: String(emailOverride ?? row.email ?? ''),
    phone: String(row.phone),
    residentialAddress: String(row.residential_address || ''),
    operatingArea: String(row.operating_area),
    vehicleType: 'MOTORCYCLE',
    plateNumber: String(row.plate_number || ''),
    vehicleModel: String(row.vehicle_model || 'Motorcycle'),
    emergencyContactName: String(row.emergency_contact_name || ''),
    emergencyContactPhone: String(row.emergency_contact_phone || ''),
    verificationStatus: row.verification_status as RiderVerificationStatus,
    availabilityStatus: row.availability_status as RiderProfileRecord['availabilityStatus'],
    operationalState: row.operational_state as RiderProfileRecord['operationalState'],
    locationPermissionGranted: toBool(row.location_permission_granted),
    approvedAt: row.approved_at ? String(row.approved_at) : null,
    approvedBy: row.approved_by ? String(row.approved_by) : null,
    rejectedAt: row.rejected_at ? String(row.rejected_at) : null,
    rejectionReason: row.rejection_reason ? String(row.rejection_reason) : null,
    suspendedAt: row.suspended_at ? String(row.suspended_at) : null,
    suspensionReason: row.suspension_reason ? String(row.suspension_reason) : null,
    lastActiveAt: row.last_active_at ? String(row.last_active_at) : null,
    idleSinceAt: row.idle_since_at ? String(row.idle_since_at) : null,
    completedDeliveriesCount: toInt(row.completed_deliveries_count),
    declinedOffersCount: toInt(row.declined_offers_count),
    expiredOffersCount: toInt(row.expired_offers_count),
    isDemo: toBool(row.is_demo),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapRiderDocRow(row: Record<string, unknown>): RiderVerificationDocumentRecord {
  return {
    id: String(row.id),
    riderId: String(row.rider_id),
    documentType: row.document_type as RiderVerificationDocumentRecord['documentType'],
    originalFilename: String(row.original_filename),
    mimeType: row.mime_type as RiderVerificationDocumentRecord['mimeType'],
    sizeBytes: toInt(row.size_bytes),
    storagePath: String(row.storage_path),
    verificationStatus: row.verification_status as RiderVerificationStatus,
    reviewedBy: row.reviewed_by ? String(row.reviewed_by) : null,
    reviewedAt: row.reviewed_at ? String(row.reviewed_at) : null,
    rejectionReason: row.rejection_reason ? String(row.rejection_reason) : null,
    createdAt: String(row.created_at),
  };
}

export async function registerRiderAccount(input: {
  fullName: string;
  email: string;
  phone: string;
  password?: string;
  residentialAddress?: string;
  operatingArea?: string;
  vehicleType?: 'MOTORCYCLE';
  plateNumber?: string;
  vehicleModel?: string;
  emergencyContactName?: string;
  emergencyContactPhone?: string;
  requestIp?: string | null;
  requestId?: string;
}): Promise<{
  user: AuthUser;
  rider: RiderProfileRecord;
  requiresEmailVerification: true;
  expiresInSeconds: number;
  resendCooldownSeconds: number;
  message: string;
}> {
  const passwordHash = input.password
    ? hashPassword(input.password)
    : `!OAUTH_OR_MOBILE_${crypto.randomBytes(16).toString('hex')}`;
  const normalizedEmail = input.email.trim().toLowerCase();
  const residentialAddress = (input.residentialAddress || '').trim();
  const operatingArea = (input.operatingArea || 'Oke-Fia').trim() || 'Oke-Fia';
  const plateNumber = (input.plateNumber || '').trim().toUpperCase();
  const vehicleModel = (input.vehicleModel || 'Motorcycle').trim() || 'Motorcycle';
  const emergencyContactName = (input.emergencyContactName || '').trim();
  const emergencyContactPhone = (input.emergencyContactPhone || '').trim();

  const normalizedPhone = input.phone.trim().replace(/\s+/g, ' ');
  const nowIso = new Date().toISOString();
  const riderId = crypto.randomUUID();

  let txResult: { user: AuthUser; riderRow: Record<string, unknown> };
  try {
    txResult = await runWithConstraintRecovery(() =>
      withTransaction(async (tx) => {
        let bridgeResult: { user: AuthUser; token: string | null; linkedExisting: boolean };
        try {
          bridgeResult = await resolveOrLinkUserForRiderRegistration({
            email: normalizedEmail,
            fullName: input.fullName,
            phone: normalizedPhone,
            rawPassword: input.password,
            passwordHash,
            defaultArea: operatingArea,
            residentialAddress,
            requireEmailVerification: true,
            txExecutor: tx,
          });
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('CONFLICT:')) {
            throw new ConflictError(err.message.slice('CONFLICT:'.length));
          }
          if (err instanceof Error && err.message.startsWith('FORBIDDEN:')) {
            throw new ForbiddenError(err.message.slice('FORBIDDEN:'.length));
          }
          throw err;
        }

        await tx.execute(
          `INSERT INTO rider_profiles (
             id, user_id, full_name, phone, residential_address, operating_area,
             vehicle_type, plate_number, vehicle_model, emergency_contact_name, emergency_contact_phone,
             verification_status, availability_status, operational_state, location_permission_granted,
             created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, 'MOTORCYCLE', $7, $8, $9, $10, 'NOT_SUBMITTED', 'OFFLINE', 'OFFLINE', FALSE, $11, $12)`,
          [
            riderId,
            bridgeResult.user.id,
            input.fullName,
            normalizedPhone,
            residentialAddress,
            operatingArea,
            plateNumber,
            vehicleModel,
            emergencyContactName,
            emergencyContactPhone,
            nowIso,
            nowIso,
          ],
        );

        const riderRow = (await tx.queryOne(
          `SELECT rp.*, u.email FROM rider_profiles rp JOIN users u ON u.id = rp.user_id WHERE rp.id = $1`,
          [riderId],
        ))!;

        const { code } = await issueOtpCodeRecord(tx, {
          userId: bridgeResult.user.id,
          email: normalizedEmail,
          purpose: 'EMAIL_VERIFY',
          ip: input.requestIp ?? null,
          requestId: input.requestId,
          skipCooldown: true,
        });

        await sendEmailVerificationOtp({
          to: normalizedEmail,
          fullName: input.fullName,
          code,
          accountTypeLabel: formatRoleAccountLabel('RIDER'),
          expiresMinutes: OTP_TTL_MINUTES,
          requestId: input.requestId,
        });

        return {
          user: bridgeResult.user,
          riderRow,
        };
      }),
    );
  } catch (err) {
    if (err && typeof err === 'object') {
      (err as { failureStage?: string }).failureStage = 'rider_registration';
    }
    throw err;
  }

  return {
    user: txResult.user,
    rider: mapRiderProfileRow(txResult.riderRow),
    requiresEmailVerification: true,
    expiresInSeconds: OTP_TTL_SECONDS,
    resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
    message: `We sent a 6-digit verification code to ${normalizedEmail}. Verify your email to continue your rider application.`,
  };
}

export async function getRiderWorkspaceByUserId(userId: string): Promise<{
  rider: RiderProfileRecord;
  documents: RiderVerificationDocumentRecord[];
}> {
  const db = getDb();
  const riderRow = await db.queryOne(
    `SELECT rp.*, u.email FROM rider_profiles rp JOIN users u ON u.id = rp.user_id WHERE rp.user_id = $1 LIMIT 1`,
    [userId],
  );
  if (!riderRow) {
    throw new ForbiddenError('Rider profile not found for this account.');
  }
  const docsRes = await db.query(
    'SELECT * FROM rider_verification_documents WHERE rider_id = $1 ORDER BY created_at DESC',
    [String(riderRow.id)],
  );
  return {
    rider: mapRiderProfileRow(riderRow),
    documents: docsRes.rows.map(mapRiderDocRow),
  };
}

export async function updateRiderProfile(
  riderId: string,
  userId: string,
  patch: {
    fullName?: string;
    phone?: string;
    residentialAddress?: string;
    operatingArea?: string;
    plateNumber?: string;
    vehicleModel?: string;
    emergencyContactName?: string;
    emergencyContactPhone?: string;
  },
): Promise<RiderProfileRecord> {
  const nowIso = new Date().toISOString();
  await withTransaction(async (tx) => {
    const current = await tx.queryOne<{
      id: string;
      full_name: string;
      phone: string;
      residential_address: string;
      operating_area: string;
      plate_number: string;
      vehicle_model: string;
      emergency_contact_name: string;
      emergency_contact_phone: string;
      verification_status: RiderVerificationStatus;
    }>('SELECT * FROM rider_profiles WHERE id = $1 LIMIT 1', [riderId]);
    if (!current) throw new NotFoundError('Rider profile not found.');

    const nextPlateNumber =
      patch.plateNumber !== undefined ? patch.plateNumber.trim().toUpperCase() : current.plate_number;
    const nextVehicleModel =
      patch.vehicleModel !== undefined ? patch.vehicleModel.trim() : current.vehicle_model;

    const vehicleChanged =
      nextPlateNumber !== (current.plate_number || '').trim().toUpperCase() ||
      nextVehicleModel !== (current.vehicle_model || '').trim();

    // Changing motorcycle details on an already approved account requires reapproval
    const nextStatus =
      vehicleChanged && current.verification_status === 'APPROVED'
        ? 'PENDING_REVIEW'
        : current.verification_status;
    const nextAvailability = vehicleChanged && current.verification_status === 'APPROVED' ? 'OFFLINE' : undefined;

    await tx.execute(
      `UPDATE rider_profiles
       SET full_name = $1,
           phone = $2,
           residential_address = $3,
           operating_area = $4,
           plate_number = $5,
           vehicle_model = $6,
           emergency_contact_name = $7,
           emergency_contact_phone = $8,
           verification_status = $9,
           availability_status = COALESCE($10, availability_status),
           updated_at = $11
       WHERE id = $12`,
      [
        patch.fullName ?? current.full_name,
        patch.phone ?? current.phone,
        patch.residentialAddress ?? current.residential_address,
        patch.operatingArea ?? current.operating_area,
        nextPlateNumber,
        nextVehicleModel,
        patch.emergencyContactName ?? current.emergency_contact_name,
        patch.emergencyContactPhone ?? current.emergency_contact_phone,
        nextStatus,
        nextAvailability ?? null,
        nowIso,
        riderId,
      ],
    );

    await tx.execute(
      `UPDATE users SET full_name = $1, phone = $2, default_area = $3, updated_at = $4 WHERE id = $5`,
      [
        patch.fullName ?? current.full_name,
        patch.phone ?? current.phone,
        patch.operatingArea ?? current.operating_area,
        nowIso,
        userId,
      ],
    );
  });

  const updated = (await getDb().queryOne(
    `SELECT rp.*, u.email FROM rider_profiles rp JOIN users u ON u.id = rp.user_id WHERE rp.id = $1`,
    [riderId],
  ))!;
  return mapRiderProfileRow(updated);
}

export async function uploadRiderVehiclePhoto(params: {
  riderId: string;
  uploadedByUserId?: string;
  buffer: Buffer;
  declaredMimeType?: string;
  originalFilename: string;
  idempotencyKey?: string;
}): Promise<{ document: RiderVerificationDocumentRecord; reapprovalTriggered: boolean }> {
  const cleanIdempotencyKey = params.idempotencyKey?.trim();
  const cacheKey = cleanIdempotencyKey ? `${params.riderId}:${cleanIdempotencyKey}` : null;
  if (cacheKey) {
    const nowMs = Date.now();
    prunePhotoUploadCache(nowMs);
    const cached = recentVehiclePhotoUploads.get(cacheKey);
    if (cached && cached.expiresAtMs > nowMs) {
      const existingDoc = await getDb().queryOne(
        'SELECT * FROM rider_verification_documents WHERE id = $1 AND rider_id = $2 LIMIT 1',
        [cached.docId, params.riderId],
      );
      if (existingDoc) {
        return {
          document: mapRiderDocRow(existingDoc),
          reapprovalTriggered: cached.reapprovalTriggered,
        };
      }
      recentVehiclePhotoUploads.delete(cacheKey);
    }
  }

  const validated = validateVerificationImageBuffer({
    buffer: params.buffer,
    declaredMimeType: params.declaredMimeType,
  });

  const docId = crypto.randomUUID();
  const storagePath = `private/riders/${params.riderId}/${validated.storageKey}`;
  const cleanName = sanitizeFilename(params.originalFilename);
  const nowIso = new Date().toISOString();

  let reapprovalTriggered: boolean;
  try {
    reapprovalTriggered = await runWithConstraintRecovery(async () => {
      const includeUploadedBy = await hasRiderDocUploadedByColumn();
      return withTransaction(async (tx) => {
        const rider = await tx.queryOne<{
          id: string;
          user_id: string;
          verification_status: RiderVerificationStatus;
          availability_status: string;
        }>(
          'SELECT id, user_id, verification_status, availability_status FROM rider_profiles WHERE id = $1 LIMIT 1',
          [params.riderId],
        );
        if (!rider) throw new NotFoundError('Rider profile not found.');
        if (rider.verification_status === 'SUSPENDED') {
          throw new ForbiddenError('Suspended rider accounts cannot upload verification documents.');
        }
        if (rider.availability_status === 'ON_DELIVERY') {
          throw new ConflictError('Cannot replace vehicle ownership photograph during an active delivery.');
        }

        if (includeUploadedBy) {
          await tx.execute(
            `INSERT INTO rider_verification_documents (
               id, rider_id, document_type, original_filename, mime_type, size_bytes,
               storage_path, verification_status, uploaded_by, created_at
             ) VALUES ($1, $2, 'MOTORCYCLE_OWNERSHIP', $3, $4, $5, $6, 'PENDING_REVIEW', $7, $8)`,
            [
              docId,
              params.riderId,
              cleanName,
              validated.mimeType,
              validated.sizeBytes,
              storagePath,
              params.uploadedByUserId || rider.user_id,
              nowIso,
            ],
          );
        } else {
          await tx.execute(
            `INSERT INTO rider_verification_documents (
               id, rider_id, document_type, original_filename, mime_type, size_bytes,
               storage_path, verification_status, created_at
             ) VALUES ($1, $2, 'MOTORCYCLE_OWNERSHIP', $3, $4, $5, $6, 'PENDING_REVIEW', $7)`,
            [docId, params.riderId, cleanName, validated.mimeType, validated.sizeBytes, storagePath, nowIso],
          );
        }

        await tx.execute(
          `INSERT INTO rider_verification_photo_blobs (storage_path, mime_type, size_bytes, data, created_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [storagePath, validated.mimeType, validated.sizeBytes, params.buffer, nowIso],
        );

        const wasApproved = rider.verification_status === 'APPROVED';
        if (wasApproved) {
          await tx.execute(
            `UPDATE rider_profiles
             SET verification_status = 'PENDING_REVIEW',
                 availability_status = 'OFFLINE',
                 operational_state = 'OFFLINE',
                 updated_at = $1
             WHERE id = $2`,
            [nowIso, params.riderId],
          );
        }

        return wasApproved;
      });
    });
  } catch (err) {
    if (err && typeof err === 'object') {
      (err as { failureStage?: string }).failureStage = 'vehicle_photo_upload';
    }
    throw err;
  }

  const docRow = (await getDb().queryOne('SELECT * FROM rider_verification_documents WHERE id = $1', [docId]))!;
  if (cacheKey) {
    recentVehiclePhotoUploads.set(cacheKey, {
      docId,
      reapprovalTriggered,
      expiresAtMs: Date.now() + PHOTO_UPLOAD_IDEMPOTENCY_TTL_MS,
    });
  }
  return {
    document: mapRiderDocRow(docRow),
    reapprovalTriggered,
  };
}

export async function submitRiderVerification(riderId: string, userId: string): Promise<RiderProfileRecord> {
  const nowIso = new Date().toISOString();
  let wasAlreadyPending = false;

  try {
    await runWithConstraintRecovery(() =>
      withTransaction(async (tx) => {
        const rider = await tx.queryOne<{
          id: string;
          verification_status: RiderVerificationStatus;
        }>('SELECT id, verification_status FROM rider_profiles WHERE id = $1 LIMIT 1', [riderId]);
        if (!rider) throw new NotFoundError('Rider profile not found.');

        if (rider.verification_status === 'SUSPENDED') {
          throw new ForbiddenError('Suspended rider accounts must contact operations.');
        }
        if (rider.verification_status === 'APPROVED') {
          throw new ConflictError('Your rider profile is already approved.');
        }

        const docsCount = await tx.queryOne<{ c: number | string }>(
          `SELECT COUNT(*)::int AS c FROM rider_verification_documents
           WHERE rider_id = $1 AND document_type = 'MOTORCYCLE_OWNERSHIP'`,
          [riderId],
        );
        if (Number(docsCount?.c ?? 0) === 0) {
          throw new AppError(
            400,
            'VEHICLE_PHOTO_REQUIRED',
            'Upload photographic proof of motorcycle ownership before submitting for review.',
          );
        }

        if (rider.verification_status === 'PENDING_REVIEW') {
          wasAlreadyPending = true;
          return;
        }

        await tx.execute(
          `UPDATE rider_profiles
           SET verification_status = 'PENDING_REVIEW',
               rejection_reason = NULL,
               updated_at = $1
           WHERE id = $2`,
          [nowIso, riderId],
        );
      }),
    );
  } catch (err) {
    if (err && typeof err === 'object') {
      (err as { failureStage?: string }).failureStage = 'verification_submission';
    }
    throw err;
  }

  if (!wasAlreadyPending) {
    await createNotificationSafe({
      userId,
      title: 'Verification Submitted',
      message: 'Your motorcycle ownership document is queued for Nítòsí operations review.',
      category: 'SYSTEM',
    });

    publishRealtimeEvent('ops:dispatch', 'rider:verification_submitted', { riderId });
  }

  const updated = (await getDb().queryOne(
    `SELECT rp.*, u.email FROM rider_profiles rp JOIN users u ON u.id = rp.user_id WHERE rp.id = $1`,
    [riderId],
  ))!;
  return mapRiderProfileRow(updated);
}

export async function getAuthorizedRiderDocumentBlob(
  actor: AuthUser,
  docId: string,
): Promise<{ buffer: Buffer; mimeType: string; filename: string }> {
  const db = getDb();
  const row = await db.queryOne<{
    id: string;
    rider_id: string;
    user_id: string;
    original_filename: string;
    mime_type: string;
    data: Buffer | Uint8Array;
  }>(
    `SELECT d.id, d.rider_id, rp.user_id, d.original_filename, d.mime_type, b.data
     FROM rider_verification_documents d
     JOIN rider_profiles rp ON rp.id = d.rider_id
     JOIN rider_verification_photo_blobs b ON b.storage_path = d.storage_path
     WHERE d.id = $1
     LIMIT 1`,
    [docId],
  );
  if (!row) {
    throw new NotFoundError('Verification document not found.');
  }
  if (actor.role !== 'ADMIN' && row.user_id !== actor.id) {
    throw new ForbiddenError('You do not have permission to view this private verification document.');
  }
  return {
    buffer: Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data),
    mimeType: row.mime_type,
    filename: row.original_filename,
  };
}

export async function reviewRiderVerification(
  admin: AuthUser,
  riderId: string,
  decision: 'APPROVED' | 'REJECTED' | 'SUSPENDED',
  reason: string,
  requestId?: string,
): Promise<RiderProfileRecord> {
  const nowIso = new Date().toISOString();
  const targetUserId = await withTransaction(async (tx) => {
    const rider = await tx.queryOne<{
      id: string;
      user_id: string;
      verification_status: RiderVerificationStatus;
      availability_status: string;
    }>('SELECT id, user_id, verification_status, availability_status FROM rider_profiles WHERE id = $1 LIMIT 1', [
      riderId,
    ]);
    if (!rider) throw new NotFoundError('Rider profile not found.');

    if (
      rider.verification_status !== decision &&
      !canTransitionRiderVerification(rider.verification_status, decision)
    ) {
      throw new ConflictError(
        `Cannot transition rider verification from ${rider.verification_status} to ${decision}.`,
      );
    }

    if (decision === 'APPROVED') {
      await tx.execute(
        `UPDATE rider_profiles
         SET verification_status = 'APPROVED',
             approved_at = $1,
             approved_by = $2,
             rejection_reason = NULL,
             suspension_reason = NULL,
             updated_at = $1
         WHERE id = $3`,
        [nowIso, admin.id, riderId],
      );
    } else if (decision === 'REJECTED') {
      await tx.execute(
        `UPDATE rider_profiles
         SET verification_status = 'REJECTED',
             availability_status = 'OFFLINE',
             operational_state = 'OFFLINE',
             rejected_at = $1,
             rejection_reason = $2,
             updated_at = $1
         WHERE id = $3`,
        [nowIso, reason, riderId],
      );
    } else {
      await tx.execute(
        `UPDATE rider_profiles
         SET verification_status = 'SUSPENDED',
             availability_status = 'OFFLINE',
             operational_state = 'OFFLINE',
             suspended_at = $1,
             suspension_reason = $2,
             updated_at = $1
         WHERE id = $3`,
        [nowIso, reason, riderId],
      );
      // Cancel any pending delivery offers immediately when suspended
      await tx.execute(
        `UPDATE delivery_offers
         SET status = 'CANCELLED', responded_at = $1
         WHERE rider_id = $2 AND status = 'PENDING'`,
        [nowIso, riderId],
      );
    }

    await tx.execute(
      `UPDATE rider_verification_documents
       SET verification_status = $1, reviewed_by = $2, reviewed_at = $3,
           rejection_reason = $4
       WHERE id = (
         SELECT id FROM rider_verification_documents
         WHERE rider_id = $5
         ORDER BY created_at DESC LIMIT 1
       )`,
      [decision, admin.id, nowIso, decision === 'APPROVED' ? null : reason, riderId],
    );

    return rider.user_id;
  });

  if (decision === 'SUSPENDED') {
    await revokeAllUserSessions(targetUserId);
  }

  await createNotificationSafe({
    userId: targetUserId,
    title:
      decision === 'APPROVED'
        ? 'Rider Account Approved'
        : decision === 'REJECTED'
          ? 'Verification Requires Resubmission'
          : 'Rider Account Suspended',
    message:
      decision === 'APPROVED'
        ? 'You are approved to go online and accept Osogbo delivery offers.'
        : reason,
    category: 'SYSTEM',
  });

  await recordAuditLogSafe({
    actor: admin,
    action: `RIDER_${decision}`,
    entityType: 'RIDER',
    entityId: riderId,
    requestId,
    details: `Admin set rider verification to ${decision}: ${reason}`,
  });

  publishRealtimeEvent(`rider:${riderId}`, 'rider:verification_updated', {
    verificationStatus: decision,
    reason,
  });
  publishRealtimeEvent('ops:dispatch', 'rider:verification_updated', {
    riderId,
    verificationStatus: decision,
  });

  const updated = (await getDb().queryOne(
    `SELECT rp.*, u.email FROM rider_profiles rp JOIN users u ON u.id = rp.user_id WHERE rp.id = $1`,
    [riderId],
  ))!;
  return mapRiderProfileRow(updated);
}

export async function dispatchWaitingEscalatedOrdersForRider(
  riderId: string,
  riderIsDemo: boolean,
  triggerReason: 'rider_online' | 'gps_recovery' = 'rider_online',
): Promise<string[]> {
  const db = getDb();
  const waitingOrders = await db.query<{ order_id: string }>(
    `SELECT dc.order_id
     FROM dispatch_cycles dc
     JOIN orders o ON o.id = dc.order_id
     LEFT JOIN delivery_requests dr ON dr.order_id = o.id
     WHERE (
         dc.status = 'ESCALATED_TO_OPS'
         OR (
           dc.status IN ('SEARCHING', 'EMERGENCY_RESCUE')
           AND dc.next_wave_at IS NULL
           AND dc.updated_at <= NOW() - INTERVAL '30 seconds'
         )
       )
       AND o.fulfilment_method = 'DELIVERY'
       AND o.payment_status = 'PAID'
       AND o.status IN ('READY', 'READY_FOR_DISPATCH')
       AND o.is_demo = $1
       AND dc.updated_at >= NOW() - INTERVAL '24 hours'
       AND (dr.id IS NULL OR dr.rider_id IS NULL)
       AND NOT EXISTS (
         SELECT 1 FROM delivery_offers df
         WHERE df.dispatch_cycle_id = dc.id AND df.status = 'PENDING'
       )
     ORDER BY dc.started_at ASC
     LIMIT 5`,
    [riderIsDemo],
  );

  const dispatchedOrderIds: string[] = [];
  if (waitingOrders.rows.length > 0) {
    const { dispatchOrderWaveDetailed } = await import('./dispatchService');
    for (const row of waitingOrders.rows) {
      try {
        const result = await dispatchOrderWaveDetailed(row.order_id, { dispatchSource: 'RECOVERY_RETRY' });
        if (result.dispatched && result.offersCreatedCount > 0) {
          dispatchedOrderIds.push(row.order_id);
          emitStructuredLog('info', 'rider_waiting_order_dispatch_completed', {
            tag: '[DISPATCH]',
            message: `[DISPATCH] Waiting order recovery dispatched ${result.offersCreatedCount} offer(s)`,
            triggerReason,
            riderId,
            orderId: row.order_id,
            offersCreatedCount: result.offersCreatedCount,
          });
        }
      } catch (err) {
        const pg = extractPgErrorDetails(err);
        emitStructuredLog('warn', 'rider_waiting_order_dispatch_skipped', {
          tag: '[DISPATCH]',
          triggerReason,
          riderId,
          orderId: row.order_id,
          ...(pg.code ? { dbCode: pg.code } : {}),
          ...(pg.constraint ? { constraint: pg.constraint } : {}),
          ...(pg.table ? { table: pg.table } : {}),
          ...(pg.column ? { column: pg.column } : {}),
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  return dispatchedOrderIds;
}

export async function setRiderOnline(
  riderId: string,
  input: {
    locationPermissionGranted: boolean;
    latitude?: number;
    longitude?: number;
    accuracyMeters?: number;
  },
): Promise<RiderProfileRecord> {
  if (!input.locationPermissionGranted) {
    throw new AppError(
      400,
      'LOCATION_PERMISSION_REQUIRED',
      'Foreground and background location permission must be granted before going online.',
    );
  }

  const nowIso = new Date().toISOString();
  const db = getDb();
  const rider = await db.queryOne<{
    id: string;
    user_id: string;
    verification_status: RiderVerificationStatus;
    availability_status: string;
    is_demo: boolean | number;
  }>('SELECT id, user_id, verification_status, availability_status, is_demo FROM rider_profiles WHERE id = $1 LIMIT 1', [
    riderId,
  ]);

  if (!rider) throw new NotFoundError('Rider profile not found.');
  if (rider.verification_status !== 'APPROVED') {
    throw new ForbiddenError('Only administratively approved riders can go online.');
  }

  if (input.latitude !== undefined && input.longitude !== undefined) {
    validateIncomingGpsPoint({
      latitude: input.latitude,
      longitude: input.longitude,
      accuracyMeters: input.accuracyMeters ?? 15,
    });
    await db.execute(
      `INSERT INTO rider_latest_location (
         rider_id, latitude, longitude, accuracy_meters, heading_degrees, speed_mps, recorded_at, received_at
       ) VALUES ($1, $2, $3, $4, NULL, NULL, $5, $5)
       ON CONFLICT (rider_id) DO UPDATE SET
         latitude = EXCLUDED.latitude,
         longitude = EXCLUDED.longitude,
         accuracy_meters = EXCLUDED.accuracy_meters,
         recorded_at = EXCLUDED.recorded_at,
         received_at = EXCLUDED.received_at`,
      [riderId, input.latitude, input.longitude, input.accuracyMeters ?? 15, nowIso],
    );
  }

  const nextAvailability = rider.availability_status === 'ON_DELIVERY' ? 'ON_DELIVERY' : 'ONLINE';
  await db.execute(
    `UPDATE rider_profiles
     SET availability_status = $1,
         operational_state = CASE WHEN $1 = 'ON_DELIVERY' THEN operational_state ELSE 'ONLINE_AVAILABLE' END,
         location_permission_granted = TRUE,
         idle_since_at = COALESCE(idle_since_at, $2),
         last_active_at = $2,
         updated_at = $2
     WHERE id = $3`,
    [nextAvailability, nowIso, riderId],
  );

  emitStructuredLog('info', 'rider_went_online', {
    tag: '[DISPATCH]',
    message: `[DISPATCH] Rider online`,
    riderId,
    userId: rider.user_id,
    availabilityStatus: nextAvailability,
    hasCoords: input.latitude !== undefined && input.longitude !== undefined,
  });

  await Promise.allSettled([
    publishRealtimeEvent('ops:dispatch', 'rider:availability', {
      riderId,
      availabilityStatus: nextAvailability,
    }),
    publishRealtimeEvent(`rider:${riderId}`, 'rider:availability', {
      riderId,
      availabilityStatus: nextAvailability,
    }),
  ]);
  await flushRealtimeBroadcasts();

  // If approved rider just came online available, check for waiting ESCALATED_TO_OPS orders
  if (nextAvailability === 'ONLINE') {
    await dispatchWaitingEscalatedOrdersForRider(riderId, toBool(rider.is_demo), 'rider_online');
  }

  const updated = (await db.queryOne(
    `SELECT rp.*, u.email FROM rider_profiles rp JOIN users u ON u.id = rp.user_id WHERE rp.id = $1`,
    [riderId],
  ))!;
  return mapRiderProfileRow(updated);
}

export async function setRiderOffline(riderId: string): Promise<RiderProfileRecord> {
  const nowIso = new Date().toISOString();
  const db = getDb();

  const activeDelivery = await db.queryOne<{ id: string }>(
    `SELECT id FROM delivery_requests
     WHERE rider_id = $1 AND status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')
     LIMIT 1`,
    [riderId],
  );
  if (activeDelivery) {
    throw new ConflictError(
      'You cannot go offline while committed to an active delivery. Complete the delivery or report an emergency.',
    );
  }

  await db.execute(
    `UPDATE rider_profiles
     SET availability_status = 'OFFLINE',
         operational_state = 'OFFLINE',
         idle_since_at = NULL,
         updated_at = $1
     WHERE id = $2`,
    [nowIso, riderId],
  );

  // Expire/cancel any pending unaccepted offers for this rider
  await db.execute(
    `UPDATE delivery_offers
     SET status = 'CANCELLED', responded_at = $1
     WHERE rider_id = $2 AND status = 'PENDING'`,
    [nowIso, riderId],
  );

  await Promise.allSettled([
    publishRealtimeEvent('ops:dispatch', 'rider:availability', {
      riderId,
      availabilityStatus: 'OFFLINE',
    }),
    publishRealtimeEvent(`rider:${riderId}`, 'rider:availability', {
      riderId,
      availabilityStatus: 'OFFLINE',
    }),
  ]);
  await flushRealtimeBroadcasts();

  const updated = (await db.queryOne(
    `SELECT rp.*, u.email FROM rider_profiles rp JOIN users u ON u.id = rp.user_id WHERE rp.id = $1`,
    [riderId],
  ))!;
  return mapRiderProfileRow(updated);
}

export async function listRiderDeliveriesAndEarnings(riderId: string) {
  const db = getDb();
  const res = await db.query(
    `SELECT dr.id AS delivery_id, dr.order_id, dr.status AS delivery_status,
            dr.estimated_earnings_kobo, dr.accepted_at, dr.picked_up_at, dr.completed_at,
            dr.proof_note, dr.issue_report,
            o.order_number, o.order_category, o.delivery_area, o.delivery_address,
            b.name AS business_name, b.area AS business_area
     FROM delivery_requests dr
     JOIN orders o ON o.id = dr.order_id
     JOIN businesses b ON b.id = o.business_id
     WHERE dr.rider_id = $1
     ORDER BY dr.updated_at DESC
     LIMIT 50`,
    [riderId],
  );

  const completedDeliveries = res.rows.filter((r) => r.delivery_status === 'DELIVERED');
  const totalEarningsKobo = completedDeliveries.reduce(
    (sum, r) => sum + toInt(r.estimated_earnings_kobo, 60000),
    0,
  );

  return {
    deliveries: res.rows.map((r) => ({
      deliveryId: String(r.delivery_id),
      orderId: String(r.order_id),
      orderNumber: String(r.order_number),
      orderCategory: String(r.order_category),
      businessName: String(r.business_name),
      businessArea: String(r.business_area),
      deliveryArea: String(r.delivery_area),
      deliveryAddress: String(r.delivery_address),
      status: String(r.delivery_status),
      earningsKobo: toInt(r.estimated_earnings_kobo, 60000),
      acceptedAt: r.accepted_at ? String(r.accepted_at) : null,
      pickedUpAt: r.picked_up_at ? String(r.picked_up_at) : null,
      completedAt: r.completed_at ? String(r.completed_at) : null,
      proofNote: r.proof_note ? String(r.proof_note) : null,
    })),
    earnings: {
      completedCount: completedDeliveries.length,
      totalEarningsKobo,
      currency: 'NGN',
    },
  };
}
