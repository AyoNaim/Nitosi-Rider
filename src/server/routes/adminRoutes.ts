import { Router } from 'express';
import { z } from 'zod';
import { isDemoDataEnabled } from '../config/demoConfig';
import { requireRole } from '../middleware/auth';
import { asyncHandler, ForbiddenError } from '../middleware/errorHandler';
import { adminClassifyProductSchema, adminVerifyBusinessSchema } from '../../shared/validation';
import {
  classifyPharmacyProduct,
  getAdminDashboardOverview,
  resolveSupportTicket,
  toggleUserSuspension,
  updateSystemConfiguration,
  verifyOrSuspendBusiness,
} from '../services/adminService';
import {
  findInconsistentPaymentRecords,
  getGatewayDiagnostics,
  reconcilePendingPayments,
  refundOrderPayment,
} from '../services/paymentService';
import { runPendingBackgroundJobs, runPendingBackgroundJobsThrottled } from '../services/jobScheduler';
import { isServerlessRuntime } from '../config/env';
import { adminReviewRiderSchema } from '../../shared/validation';
import { getAuthorizedRiderDocumentBlob, reviewRiderVerification } from '../services/riderService';
import { dispatchOrderWaveDetailed, manualDispatchOrderToRider } from '../services/dispatchService';
import { acknowledgeEmergencyIncident, resolveEmergencyIncident } from '../services/emergencyService';
import {
  getAdminDispatchOverview,
  simulateReadyOrderDispatch,
  triggerEmergencyRescueDrill,
} from '../services/adminDispatchOverviewService';
import {
  clearDiagnosticLogs,
  inspectRiderDispatchFlow,
  listDiagnosticLogs,
} from '../services/diagnosticsService';

export const adminRouter = Router();

adminRouter.use(requireRole('ADMIN'));

adminRouter.get(
  '/overview',
  asyncHandler(async (_req, res) => {
    res.json(await getAdminDashboardOverview());
  }),
);

adminRouter.get(
  '/dispatch/overview',
  asyncHandler(async (_req, res) => {
    if (isServerlessRuntime()) {
      await runPendingBackgroundJobsThrottled(4_000);
    }
    res.json(await getAdminDispatchOverview());
  }),
);

adminRouter.get(
  '/dispatch/logs',
  asyncHandler(async (req, res) => {
    const logs = await listDiagnosticLogs({
      source: typeof req.query.source === 'string' ? req.query.source : undefined,
      level: typeof req.query.level === 'string' ? req.query.level : undefined,
      riderId: typeof req.query.riderId === 'string' ? req.query.riderId : undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      limit: typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined,
    });
    res.json({ logs });
  }),
);

adminRouter.delete(
  '/dispatch/logs',
  asyncHandler(async (_req, res) => {
    const deletedCount = await clearDiagnosticLogs();
    res.json({ deletedCount });
  }),
);

adminRouter.get(
  '/dispatch/riders/:riderId/inspect',
  asyncHandler(async (req, res) => {
    if (isServerlessRuntime()) {
      await runPendingBackgroundJobsThrottled(4_000);
    }
    const snapshot = await inspectRiderDispatchFlow(String(req.params.riderId));
    res.json(snapshot);
  }),
);

adminRouter.get(
  '/riders/:id/documents/:docId',
  asyncHandler(async (req, res) => {
    const file = await getAuthorizedRiderDocumentBlob(req.authUser!, String(req.params.docId));
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', `inline; filename="${file.filename.replace(/"/g, '')}"`);
    res.send(file.buffer);
  }),
);

adminRouter.post(
  '/riders/:id/review',
  asyncHandler(async (req, res) => {
    const input = adminReviewRiderSchema.parse(req.body);
    const rider = await reviewRiderVerification(
      req.authUser!,
      String(req.params.id),
      input.decision,
      input.reason,
      req.requestId,
    );
    res.json({ rider });
  }),
);

adminRouter.post(
  '/dispatch/orders/:orderId/trigger',
  asyncHandler(async (req, res) => {
    const result = await dispatchOrderWaveDetailed(String(req.params.orderId), {
      dispatchSource: 'RECOVERY_RETRY',
      dispatchedByAdminId: req.authUser!.id,
    });
    res.json(result);
  }),
);

adminRouter.post(
  '/dispatch/orders/:orderId/dispatch-rider',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        riderId: z.string().trim().min(1),
        replacePendingOffers: z.boolean().optional(),
        allowDeclineOverride: z.boolean().optional(),
        expirySeconds: z.number().int().min(30).max(300).optional(),
      })
      .parse(req.body ?? {});

    const result = await manualDispatchOrderToRider({
      orderId: String(req.params.orderId),
      riderId: input.riderId,
      adminActor: req.authUser!,
      replacePendingOffers: input.replacePendingOffers,
      allowDeclineOverride: input.allowDeclineOverride,
      expirySeconds: input.expirySeconds,
    });
    res.status(201).json(result);
  }),
);

adminRouter.post(
  '/dispatch/orders/simulate',
  asyncHandler(async (req, res) => {
    if (!isDemoDataEnabled()) {
      throw new ForbiddenError('Simulated dispatch orders are disabled while ENABLE_DEMO_DATA=false.');
    }
    const input = z
      .object({
        category: z.enum(['RESTAURANT', 'PHARMACY']).default('RESTAURANT'),
        deliveryArea: z.string().trim().min(2).max(60).default('Ring Road / Lameco'),
        targetPool: z.enum(['DEMO', 'LIVE']).default('DEMO'),
      })
      .parse(req.body ?? {});
    const result = await simulateReadyOrderDispatch(input);
    res.status(201).json(result);
  }),
);

adminRouter.post(
  '/emergencies/simulate-sos',
  asyncHandler(async (req, res) => {
    if (!isDemoDataEnabled()) {
      throw new ForbiddenError('Simulated SOS rescue drills are disabled while ENABLE_DEMO_DATA=false.');
    }
    const input = z
      .object({
        incidentType: z.enum(['ACCIDENT', 'VEHICLE_BREAKDOWN', 'MEDICAL']).default('VEHICLE_BREAKDOWN'),
      })
      .parse(req.body ?? {});
    const result = await triggerEmergencyRescueDrill(input.incidentType);
    res.status(201).json(result);
  }),
);

adminRouter.post(
  '/emergencies/:id/acknowledge',
  asyncHandler(async (req, res) => {
    const incident = await acknowledgeEmergencyIncident(req.authUser!, String(req.params.id), req.requestId);
    res.json({ incident });
  }),
);

adminRouter.post(
  '/emergencies/:id/resolve',
  asyncHandler(async (req, res) => {
    const { resolutionNote } = z
      .object({ resolutionNote: z.string().trim().min(3).max(400) })
      .parse(req.body);
    const incident = await resolveEmergencyIncident(
      req.authUser!,
      String(req.params.id),
      resolutionNote,
      req.requestId,
    );
    res.json({ incident });
  }),
);

adminRouter.post(
  '/pharmacy-products/:id/classify',
  asyncHandler(async (req, res) => {
    const input = adminClassifyProductSchema.parse(req.body);
    await classifyPharmacyProduct(
      req.authUser!,
      String(req.params.id),
      {
        regulatoryClassification: input.regulatoryClassification,
        listingStatus: input.listingStatus,
        reason: input.reason,
      },
      req.requestId,
    );
    res.json({ ok: true });
  }),
);

adminRouter.post(
  '/businesses/:id/verify',
  asyncHandler(async (req, res) => {
    const input = adminVerifyBusinessSchema.parse(req.body);
    await verifyOrSuspendBusiness(
      req.authUser!,
      String(req.params.id),
      {
        verificationStatus: input.verificationStatus,
        hoursVerified: input.hoursVerified,
        reviewNote: input.reviewNote,
      },
      req.requestId,
    );
    res.json({ ok: true });
  }),
);

adminRouter.post(
  '/users/:id/suspend',
  asyncHandler(async (req, res) => {
    const { suspended } = z.object({ suspended: z.boolean() }).parse(req.body);
    await toggleUserSuspension(req.authUser!, String(req.params.id), suspended, req.requestId);
    res.json({ ok: true });
  }),
);

adminRouter.post(
  '/tickets/:id/resolve',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        status: z.enum(['IN_PROGRESS', 'RESOLVED']),
        resolutionNote: z.string().trim().min(3).max(400),
      })
      .parse(req.body);
    await resolveSupportTicket(req.authUser!, String(req.params.id), input.status, input.resolutionNote, req.requestId);
    res.json({ ok: true });
  }),
);

adminRouter.post(
  '/orders/:id/refund',
  asyncHandler(async (req, res) => {
    const { reason } = z.object({ reason: z.string().trim().min(4).max(240) }).parse(req.body);
    const result = await refundOrderPayment(req.authUser!, String(req.params.id), reason, req.requestId);
    res.json(result);
  }),
);

adminRouter.patch(
  '/config/:key',
  asyncHandler(async (req, res) => {
    const { value } = z.object({ value: z.string().trim().min(1).max(120) }).parse(req.body);
    await updateSystemConfiguration(req.authUser!, String(req.params.key), value, req.requestId);
    res.json({ ok: true });
  }),
);

adminRouter.post(
  '/jobs/run-expiry',
  asyncHandler(async (_req, res) => {
    const result = await runPendingBackgroundJobs();
    res.json(result);
  }),
);

adminRouter.get(
  '/payments/inconsistent',
  asyncHandler(async (_req, res) => {
    const report = await findInconsistentPaymentRecords();
    res.json(report);
  }),
);

adminRouter.post(
  '/payments/reconcile',
  asyncHandler(async (req, res) => {
    const body = z.object({ limit: z.number().int().min(1).max(100).optional() }).optional().parse(req.body);
    const summary = await reconcilePendingPayments(req.authUser!, {
      limit: body?.limit,
      requestId: req.requestId,
    });
    res.json(summary);
  }),
);

adminRouter.get(
  '/payments/gateway-diagnostics',
  asyncHandler(async (req, res) => {
    const probe = req.query.probe === 'true';
    const diagnostics = await getGatewayDiagnostics({ probe });
    res.json(diagnostics);
  }),
);

