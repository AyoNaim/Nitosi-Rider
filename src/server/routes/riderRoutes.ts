import express, { Router } from 'express';
import { z } from 'zod';
import {
  clearSessionCookie,
  rejectIfAuthenticated,
  requireApprovedRider,
  requireAuth,
  requireRiderIdentity,
  revokeAuthSession,
} from '../middleware/auth';
import { AppError, asyncHandler, NotFoundError } from '../middleware/errorHandler';
import { emitStructuredLog } from '../middleware/requestLogger';
import { rateLimit } from '../middleware/rateLimit';
import { getDb, toBool, toNum } from '../db/client';
import {
  registerRiderSchema,
  riderDeliveryActionSchema,
  riderEmergencySchema,
  riderIssueReportSchema,
  riderLocationUpdateSchema,
  riderOfferDeclineSchema,
  riderOnlineSchema,
  updateRiderProfileSchema,
} from '../../shared/validation';
import {
  getAuthorizedRiderDocumentBlob,
  getRiderWorkspaceByUserId,
  listRiderDeliveriesAndEarnings,
  registerRiderAccount,
  setRiderOffline,
  setRiderOnline,
  submitRiderVerification,
  updateRiderProfile,
  uploadRiderVehiclePhoto,
} from '../services/riderService';
import {
  acceptDeliveryOffer,
  declineDeliveryOffer,
  listRiderPendingOffers,
} from '../services/dispatchService';
import { recordRiderLocationUpdate } from '../services/locationService';
import {
  completeDelivery,
  confirmArrivedAtDropoff,
  confirmArrivedAtPickup,
  confirmOrderPickedUp,
  getRiderActiveDelivery,
  reportDeliveryIssue,
} from '../services/deliveryLifecycleService';
import { reportRiderEmergency } from '../services/emergencyService';
import { estimateMotorcycleRoute } from '../services/routingService';
import { MAX_VERIFICATION_IMAGE_BYTES } from '../services/storageService';
import { recordAuditLogSafe } from '../services/adminService';
import {
  getRealtimeServerDiagnosticsWithRls,
  issueRiderSupabaseRealtimeToken,
} from '../services/realtimeService';
import { recordDiagnosticEvents } from '../services/diagnosticsService';
import { isServerlessRuntime } from '../config/env';
import { runPendingBackgroundJobsThrottled } from '../services/jobScheduler';

export const riderRouter = Router();

const riderAuthLimiter = rateLimit({ keyPrefix: 'rider-auth', windowMs: 60_000, maxRequests: 25 });
const riderWriteLimiter = rateLimit({ keyPrefix: 'rider-write', windowMs: 60_000, maxRequests: 120 });

// ============================================================================
// Registration & Profile
// ============================================================================

riderRouter.post(
  '/register',
  riderAuthLimiter,
  asyncHandler(async (req, res) => {
    res.locals.failureStage = 'rider_registration';
    rejectIfAuthenticated(req, 'register a new delivery rider account');
    const input = registerRiderSchema.parse(req.body);
    const requestIp = req.ip || req.socket.remoteAddress || null;
    const result = await registerRiderAccount({
      fullName: input.fullName,
      email: input.email,
      phone: input.phone,
      password: input.password,
      residentialAddress: input.residentialAddress,
      operatingArea: input.operatingArea,
      vehicleType: input.vehicleType,
      plateNumber: input.plateNumber,
      vehicleModel: input.vehicleModel,
      emergencyContactName: input.emergencyContactName,
      emergencyContactPhone: input.emergencyContactPhone,
      requestIp,
      requestId: req.requestId,
    });

    await recordAuditLogSafe({
      actorId: result.user.id,
      actorEmail: result.user.email,
      actorRole: result.user.role,
      action: 'RIDER_REGISTERED_PENDING_VERIFICATION',
      entityType: 'RIDER',
      entityId: result.rider.id,
      requestId: req.requestId,
      details: `Registered rider ${result.rider.fullName} (${result.rider.operatingArea}); awaiting email OTP verification`,
      metadata: { operatingArea: result.rider.operatingArea, vehicleType: result.rider.vehicleType },
    });

    res.status(201).json({
      requiresEmailVerification: true,
      email: result.user.email,
      role: 'RIDER',
      expiresInSeconds: result.expiresInSeconds,
      resendCooldownSeconds: result.resendCooldownSeconds,
      message: result.message,
    });
  }),
);

riderRouter.get(
  '/me',
  asyncHandler(async (req, res) => {
    const ctx = await requireRiderIdentity(req);
    if (ctx.verificationStatus === 'APPROVED' && isServerlessRuntime()) {
      await runPendingBackgroundJobsThrottled(4_000);
    }
    const workspace = await getRiderWorkspaceByUserId(ctx.user.id);
    const [activeDelivery, pendingOffers] =
      ctx.verificationStatus === 'APPROVED'
        ? await Promise.all([getRiderActiveDelivery(ctx.riderId), listRiderPendingOffers(ctx.riderId)])
        : [null, []];

    const serverTime = new Date().toISOString();
    if (pendingOffers.length > 0) {
      emitStructuredLog('info', 'dispatch_rider_fetched_offers', {
        tag: '[DISPATCH]',
        message: `[DISPATCH] Rider acknowledged/fetched pending offers via /me`,
        endpoint: '/api/rider/me',
        riderId: ctx.riderId,
        userId: ctx.user.id,
        pendingOfferCount: pendingOffers.length,
        offerIds: pendingOffers.map((o) => o.id),
      });
    }

    res.json({
      serverTime,
      user: ctx.user,
      rider: workspace.rider,
      documents: workspace.documents,
      activeDelivery,
      pendingOffers,
    });
  }),
);

riderRouter.patch(
  '/profile',
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireRiderIdentity(req);
    const patch = updateRiderProfileSchema.parse(req.body);
    const updated = await updateRiderProfile(ctx.riderId, ctx.user.id, patch);
    res.json({ rider: updated });
  }),
);

riderRouter.post(
  '/logout',
  requireAuth,
  asyncHandler(async (req, res) => {
    await revokeAuthSession(req.authSessionId);
    clearSessionCookie(req, res);
    res.json({ ok: true });
  }),
);

riderRouter.post(
  '/realtime/token',
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const sessionInfo = issueRiderSupabaseRealtimeToken(ctx.user.id, ctx.riderId);
    const diagnostics = await getRealtimeServerDiagnosticsWithRls();
    const rlsBlocked =
      diagnostics.rlsStatus === 'POLICY_MISSING' || diagnostics.rlsStatus === 'RLS_DISABLED';
    emitStructuredLog(
      sessionInfo.mode === 'supabase' && !rlsBlocked ? 'info' : 'warn',
      'rider_realtime_token_issued',
      {
        tag: rlsBlocked ? '[WS]' : '[DISPATCH]',
        message: rlsBlocked
          ? `[WS] Rider realtime token issued (mode=${sessionInfo.mode}), BUT realtime.messages RLS status=${diagnostics.rlsStatus}`
          : `[DISPATCH] Rider realtime token mode=${sessionInfo.mode}`,
        riderId: ctx.riderId,
        userId: ctx.user.id,
        mode: sessionInfo.mode,
        rlsStatus: diagnostics.rlsStatus,
        missingClientTokenVars: diagnostics.missingClientTokenVars,
        missingBroadcastVars: diagnostics.missingBroadcastVars,
      },
    );
    res.json({
      ...sessionInfo,
      rlsStatus: diagnostics.rlsStatus,
    });
  }),
);

const mobileTelemetrySchema = z.object({
  entries: z
    .array(
      z.object({
        level: z.enum(['info', 'warn', 'error']),
        event: z.string().trim().min(1).max(120),
        message: z.string().trim().min(1).max(500),
        route: z.string().trim().max(200).nullable().optional(),
        statusCode: z.number().int().min(0).max(999).nullable().optional(),
        orderId: z.string().trim().max(100).nullable().optional(),
        details: z.record(z.string(), z.unknown()).optional(),
        createdAt: z.string().trim().max(64).optional(),
      }),
    )
    .min(1)
    .max(25),
});

riderRouter.post(
  '/telemetry',
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireRiderIdentity(req);
    const parsed = mobileTelemetrySchema.parse(req.body);
    const workspace = await getRiderWorkspaceByUserId(ctx.user.id).catch(() => null);
    const inserted = await recordDiagnosticEvents(
      parsed.entries.map((entry) => ({
        source: 'MOBILE_APP' as const,
        level: entry.level,
        event: entry.event,
        message: entry.message,
        riderId: ctx.riderId,
        riderName: workspace?.rider.fullName ?? ctx.user.fullName,
        orderId: entry.orderId ?? null,
        route: entry.route ?? null,
        statusCode: entry.statusCode ?? null,
        details: entry.details,
        createdAt: entry.createdAt,
      })),
    );
    res.status(201).json({ accepted: inserted });
  }),
);

// ============================================================================
// Motorcycle Ownership Verification & Private Photo Storage
// ============================================================================

const base64PhotoSchema = z.object({
  imageBase64: z.string().min(16, 'Uploaded photograph data is empty or incomplete.'),
  mimeType: z.string().optional(),
  filename: z.string().trim().max(120).optional(),
});

function safeDecodeFilenameHeader(rawHeader: unknown, fallback = 'motorcycle-ownership.jpg'): string {
  if (typeof rawHeader !== 'string' || !rawHeader.trim()) {
    return fallback;
  }
  const trimmed = rawHeader.trim();
  try {
    return decodeURIComponent(trimmed) || fallback;
  } catch {
    return trimmed.slice(0, 120) || fallback;
  }
}

riderRouter.post(
  '/verification/vehicle-photo',
  riderWriteLimiter,
  express.raw({
    type: ['image/jpeg', 'image/png', 'image/webp', 'application/octet-stream'],
    limit: MAX_VERIFICATION_IMAGE_BYTES + 1024,
  }),
  express.json({
    limit: '7mb',
  }),
  asyncHandler(async (req, res) => {
    res.locals.failureStage = 'vehicle_photo_upload';
    const ctx = await requireRiderIdentity(req);

    const contentTypeHeader =
      typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].toLowerCase() : '';

    if (contentTypeHeader.includes('multipart/form-data')) {
      throw new AppError(
        400,
        'UNSUPPORTED_UPLOAD_FORMAT',
        'Upload your motorcycle photograph as a raw image binary or JSON base64 payload.',
      );
    }

    let buffer: Buffer;
    let declaredMimeType: string | undefined;
    let filename = 'motorcycle-ownership.jpg';

    if (Buffer.isBuffer(req.body) && req.body.length > 0) {
      buffer = req.body;
      declaredMimeType =
        typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined;
      filename = safeDecodeFilenameHeader(req.headers['x-filename'], filename);
    } else if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) && 'imageBase64' in req.body) {
      const parsed = base64PhotoSchema.parse(req.body);
      const cleaned = parsed.imageBase64.replace(/^data:[^;]+;base64,/, '').trim();
      buffer = Buffer.from(cleaned, 'base64');
      if (buffer.length === 0) {
        throw new AppError(400, 'EMPTY_FILE', 'Uploaded photograph file is empty.');
      }
      declaredMimeType = parsed.mimeType;
      if (parsed.filename) filename = parsed.filename;
    } else if (Buffer.isBuffer(req.body) && req.body.length === 0) {
      throw new AppError(400, 'EMPTY_FILE', 'Uploaded photograph file is empty.');
    } else {
      throw new AppError(
        400,
        'MISSING_IMAGE_UPLOAD',
        'Select or capture a valid JPEG, PNG, or WebP photograph of your motorcycle before uploading.',
      );
    }

    const rawIdemKey = req.headers['x-upload-idempotency-key'];
    const idempotencyKey =
      typeof rawIdemKey === 'string' && /^[a-zA-Z0-9._:-]{8,128}$/.test(rawIdemKey.trim())
        ? rawIdemKey.trim()
        : undefined;

    const result = await uploadRiderVehiclePhoto({
      riderId: ctx.riderId,
      uploadedByUserId: ctx.user.id,
      buffer,
      declaredMimeType,
      originalFilename: filename,
      idempotencyKey,
    });

    res.status(201).json(result);
  }),
);

riderRouter.post(
  '/verification/submit',
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    res.locals.failureStage = 'verification_submission';
    const ctx = await requireRiderIdentity(req);
    const rider = await submitRiderVerification(ctx.riderId, ctx.user.id);
    res.json({ rider });
  }),
);

riderRouter.get(
  '/verification/status',
  asyncHandler(async (req, res) => {
    const ctx = await requireRiderIdentity(req);
    const workspace = await getRiderWorkspaceByUserId(ctx.user.id);
    res.json({
      verificationStatus: workspace.rider.verificationStatus,
      rejectionReason: workspace.rider.rejectionReason,
      suspensionReason: workspace.rider.suspensionReason,
      documents: workspace.documents,
    });
  }),
);

riderRouter.get(
  '/verification-photos/:docId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const file = await getAuthorizedRiderDocumentBlob(req.authUser!, String(req.params.docId));
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', `inline; filename="${file.filename.replace(/"/g, '')}"`);
    res.send(file.buffer);
  }),
);

// ============================================================================
// Availability & Live GPS Ingestion
// ============================================================================

riderRouter.get(
  '/availability',
  asyncHandler(async (req, res) => {
    const ctx = await requireRiderIdentity(req);
    const loc = await getDb().queryOne<{
      latitude: number;
      longitude: number;
      accuracy_meters: number;
      heading_degrees: number | null;
      speed_mps: number | null;
      recorded_at: string;
      received_at: string;
      active_delivery_id: string | null;
    }>('SELECT * FROM rider_latest_location WHERE rider_id = $1 LIMIT 1', [ctx.riderId]);

    res.json({
      riderId: ctx.riderId,
      verificationStatus: ctx.verificationStatus,
      availabilityStatus: ctx.availabilityStatus,
      operationalState: ctx.operationalState,
      locationPermissionGranted: ctx.locationPermissionGranted,
      latestLocation: loc
        ? {
            riderId: ctx.riderId,
            latitude: toNum(loc.latitude),
            longitude: toNum(loc.longitude),
            accuracyMeters: toNum(loc.accuracy_meters),
            headingDegrees: loc.heading_degrees !== null ? toNum(loc.heading_degrees) : null,
            speedMps: loc.speed_mps !== null ? toNum(loc.speed_mps) : null,
            recordedAt: String(loc.recorded_at),
            receivedAt: String(loc.received_at),
            activeDeliveryId: loc.active_delivery_id,
          }
        : null,
    });
  }),
);

riderRouter.post(
  '/availability/online',
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const input = riderOnlineSchema.parse(req.body);
    const rider = await setRiderOnline(ctx.riderId, input);
    res.json({ rider });
  }),
);

riderRouter.post(
  '/availability/offline',
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const rider = await setRiderOffline(ctx.riderId);
    res.json({ rider });
  }),
);

riderRouter.post(
  '/location',
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const input = riderLocationUpdateSchema.parse(req.body);
    const result = await recordRiderLocationUpdate(ctx.riderId, {
      latitude: input.latitude,
      longitude: input.longitude,
      accuracyMeters: input.accuracyMeters,
      headingDegrees: input.headingDegrees ?? null,
      speedMps: input.speedMps ?? null,
      recordedAt: input.recordedAt,
      activeDeliveryId: input.activeDeliveryId ?? null,
    });
    res.json(result);
  }),
);

// ============================================================================
// Delivery Offers & Dispatch Jobs (Strictly Approved Riders Only)
// ============================================================================

riderRouter.get(
  '/jobs',
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    if (isServerlessRuntime()) {
      await runPendingBackgroundJobsThrottled(4_000);
    }
    const [offers, activeDelivery] = await Promise.all([
      listRiderPendingOffers(ctx.riderId),
      getRiderActiveDelivery(ctx.riderId),
    ]);
    const serverTime = new Date().toISOString();
    if (offers.length > 0 || ctx.availabilityStatus === 'ONLINE') {
      emitStructuredLog('info', 'dispatch_rider_fetched_jobs', {
        tag: '[DISPATCH]',
        message: `[DISPATCH] Rider queried /jobs`,
        endpoint: '/api/rider/jobs',
        riderId: ctx.riderId,
        userId: ctx.user.id,
        pendingOfferCount: offers.length,
        offerIds: offers.map((o) => o.id),
        hasActiveDelivery: Boolean(activeDelivery),
      });
    }
    res.json({
      serverTime,
      riderId: ctx.riderId,
      availabilityStatus: ctx.availabilityStatus,
      operationalState: ctx.operationalState,
      offers,
      activeDelivery,
    });
  }),
);

riderRouter.get(
  '/offers',
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    if (isServerlessRuntime()) {
      await runPendingBackgroundJobsThrottled(4_000);
    }
    const offers = await listRiderPendingOffers(ctx.riderId);
    const serverTime = new Date().toISOString();
    if (offers.length > 0 || ctx.availabilityStatus === 'ONLINE') {
      emitStructuredLog('info', 'dispatch_rider_polled_offers', {
        tag: '[DISPATCH]',
        message: `[DISPATCH] Rider queried /offers`,
        endpoint: '/api/rider/offers',
        riderId: ctx.riderId,
        userId: ctx.user.id,
        pendingOfferCount: offers.length,
        offerIds: offers.map((o) => o.id),
      });
    }
    res.json({ serverTime, offers });
  }),
);

riderRouter.get(
  '/offers/:offerId',
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    if (isServerlessRuntime()) {
      await runPendingBackgroundJobsThrottled(4_000);
    }
    const offers = await listRiderPendingOffers(ctx.riderId);
    const found = offers.find((o) => o.id === String(req.params.offerId));
    if (!found) {
      throw new NotFoundError('Pending delivery offer not found for your rider account.');
    }
    res.json({ offer: found });
  }),
);

riderRouter.post(
  '/offers/:offerId/accept',
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const result = await acceptDeliveryOffer(ctx.riderId, String(req.params.offerId));
    const activeDelivery = await getRiderActiveDelivery(ctx.riderId);
    res.json({ ...result, activeDelivery });
  }),
);

riderRouter.post(
  '/offers/:offerId/decline',
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const input = riderOfferDeclineSchema.parse(req.body ?? {});
    const result = await declineDeliveryOffer(ctx.riderId, String(req.params.offerId), input.reason);
    res.json(result);
  }),
);

// ============================================================================
// Active Delivery Execution & Navigation Route
// ============================================================================

riderRouter.get(
  '/delivery/active',
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const activeDelivery = await getRiderActiveDelivery(ctx.riderId);
    res.json({ activeDelivery });
  }),
);

riderRouter.post(
  '/delivery/:deliveryId/arrived-pickup',
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const input = riderDeliveryActionSchema.parse(req.body ?? {});
    const result = await confirmArrivedAtPickup(ctx.riderId, String(req.params.deliveryId), {
      latitude: input.latitude,
      longitude: input.longitude,
    });
    res.json(result);
  }),
);

riderRouter.post(
  '/delivery/:deliveryId/picked-up',
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const input = riderDeliveryActionSchema.parse(req.body ?? {});
    const result = await confirmOrderPickedUp(ctx.riderId, String(req.params.deliveryId), input.proofNote);
    res.json(result);
  }),
);

riderRouter.post(
  '/delivery/:deliveryId/arrived-dropoff',
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    await confirmArrivedAtDropoff(ctx.riderId, String(req.params.deliveryId));
    res.json({ ok: true });
  }),
);

riderRouter.post(
  '/delivery/:deliveryId/complete',
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const input = riderDeliveryActionSchema.parse(req.body ?? {});
    const result = await completeDelivery(ctx.riderId, String(req.params.deliveryId), input.proofNote);
    res.json(result);
  }),
);

riderRouter.post(
  '/delivery/:deliveryId/report-issue',
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const input = riderIssueReportSchema.parse(req.body);
    await reportDeliveryIssue(ctx.riderId, String(req.params.deliveryId), input.issueType, input.details);
    res.json({ ok: true });
  }),
);

// ============================================================================
// Emergency SOS & Rescue Dispatch
// ============================================================================

riderRouter.post(
  '/delivery/:deliveryId/emergency',
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const input = riderEmergencySchema.parse(req.body);
    const result = await reportRiderEmergency(ctx.riderId, ctx.user.id, {
      incidentType: input.incidentType,
      severity: input.severity,
      latitude: input.latitude,
      longitude: input.longitude,
      description: input.description,
      deliveryId: String(req.params.deliveryId),
    });
    res.status(201).json(result);
  }),
);

riderRouter.post(
  '/sos',
  riderWriteLimiter,
  asyncHandler(async (req, res) => {
    const ctx = await requireApprovedRider(req);
    const input = riderEmergencySchema.parse(req.body);
    const result = await reportRiderEmergency(ctx.riderId, ctx.user.id, {
      incidentType: input.incidentType,
      severity: input.severity,
      latitude: input.latitude,
      longitude: input.longitude,
      description: input.description,
      deliveryId: input.deliveryId ?? null,
    });
    res.status(201).json(result);
  }),
);

// ============================================================================
// Motorcycle Route Proxy & Earnings History
// ============================================================================

const routeQuerySchema = z.object({
  fromLat: z.coerce.number().min(-90).max(90),
  fromLng: z.coerce.number().min(-180).max(180),
  toLat: z.coerce.number().min(-90).max(90),
  toLng: z.coerce.number().min(-180).max(180),
});

riderRouter.get(
  '/route',
  asyncHandler(async (req, res) => {
    await requireApprovedRider(req);
    const q = routeQuerySchema.parse(req.query);
    const route = await estimateMotorcycleRoute(q.fromLat, q.fromLng, q.toLat, q.toLng);
    res.json({ route });
  }),
);

riderRouter.get(
  '/deliveries',
  asyncHandler(async (req, res) => {
    const ctx = await requireRiderIdentity(req);
    const data = await listRiderDeliveriesAndEarnings(ctx.riderId);
    res.json(data);
  }),
);

riderRouter.get(
  '/earnings',
  asyncHandler(async (req, res) => {
    const ctx = await requireRiderIdentity(req);
    const data = await listRiderDeliveriesAndEarnings(ctx.riderId);
    res.json({ earnings: data.earnings, completedDeliveries: data.deliveries.filter((d) => d.status === 'DELIVERED') });
  }),
);
