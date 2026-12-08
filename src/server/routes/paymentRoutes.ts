import { Router, type Request } from 'express';
import { z } from 'zod';
import { entityIdSchema, optionalEntityIdSchema } from '../../shared/validation';
import { requireAuth } from '../middleware/auth';
import { asyncHandler, AppError, UnauthorizedError } from '../middleware/errorHandler';
import { rateLimit } from '../middleware/rateLimit';
import {
  completeSandboxPayment,
  initializeOrderPayment,
  verifyAndProcessPaymentWebhook,
  verifyOrderPaymentWithGateway,
} from '../services/paymentService';

export const paymentRouter = Router();

const paymentLimiter = rateLimit({ keyPrefix: 'payment', windowMs: 60_000, maxRequests: 30 });

function resolveTrustedRequestOrigin(req: Request): string | undefined {
  const forwardedProto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim();
  const forwardedHost = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim();
  const host = forwardedHost || req.get('host') || '';
  if (!host) return undefined;

  const hostname = host.split(':')[0]?.toLowerCase() || '';
  const isLocal = hostname === 'localhost' || hostname === '127.0.0.1';
  const isAllowedHost =
    isLocal ||
    hostname.endsWith('.vercel.app') ||
    hostname.endsWith('.run.app') ||
    hostname === process.env.VERCEL_URL?.trim().toLowerCase() ||
    hostname === process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim().toLowerCase() ||
    (() => {
      try {
        const appUrl = process.env.APP_URL?.trim();
        return appUrl ? new URL(appUrl).hostname.toLowerCase() === hostname : false;
      } catch {
        return false;
      }
    })();

  if (!isAllowedHost) return undefined;
  const proto = forwardedProto === 'https' || forwardedProto === 'http'
    ? forwardedProto
    : isLocal
      ? req.protocol || 'http'
      : 'https';
  return `${proto}://${host}`;
}

const initSchema = z.object({
  orderId: entityIdSchema,
  paymentProvider: z.enum(['FLUTTERWAVE', 'PAYSTACK']).optional(),
});

paymentRouter.post(
  '/initialize',
  requireAuth,
  paymentLimiter,
  asyncHandler(async (req, res) => {
    const { orderId, paymentProvider } = initSchema.parse(req.body);
    const result = await initializeOrderPayment(req.authUser!, orderId, paymentProvider, req.requestId, {
      requestOrigin: resolveTrustedRequestOrigin(req),
    });
    res.json(result);
  }),
);

const verifySchema = z.object({
  reference: z.string().trim().min(3).max(160),
  orderId: optionalEntityIdSchema,
  provider: z.enum(['FLUTTERWAVE', 'PAYSTACK']).optional(),
  transactionId: z.string().trim().max(120).optional(),
  gatewayStatus: z.string().trim().max(40).optional(),
});

paymentRouter.post(
  '/verify',
  requireAuth,
  paymentLimiter,
  asyncHandler(async (req, res) => {
    const body = verifySchema.parse(req.body);
    const result = await verifyOrderPaymentWithGateway(req.authUser!, body, req.requestId);
    res.json(result);
  }),
);

const normalizedWebhookSchema = z.object({
  provider: z.enum(['FLUTTERWAVE', 'PAYSTACK']),
  eventId: z.string().min(3),
  reference: z.string().min(3),
  amountKobo: z.number().int().nonnegative(),
  currency: z.string().trim().min(3).max(12).optional(),
  gatewayTransactionId: z.string().min(2),
  status: z.enum(['successful', 'failed']),
});

const nativeGatewayWebhookSchema = z.object({
  event: z.string().min(3),
  data: z.object({
    id: z.union([z.string(), z.number()]),
    reference: z.string().min(3).optional(),
    tx_ref: z.string().min(3).optional(),
    amount: z.number().nonnegative(),
    charged_amount: z.number().nonnegative().optional(),
    currency: z.string().optional(),
    status: z.string().optional(),
  }),
});

function parseWebhookPayload(req: Request): z.infer<typeof normalizedWebhookSchema> {
  const normalized = normalizedWebhookSchema.safeParse(req.body);
  if (normalized.success) {
    return normalized.data;
  }

  const native = nativeGatewayWebhookSchema.safeParse(req.body);
  if (!native.success) {
    throw normalized.error;
  }

  const { event, data } = native.data;
  const hasPaystackSig = typeof req.headers['x-paystack-signature'] === 'string';
  const hasFlwSig = typeof req.headers['verif-hash'] === 'string';

  const isPaystack =
    (hasPaystackSig && !hasFlwSig) ||
    (!hasFlwSig && Boolean(data.reference) && !data.tx_ref) ||
    event === 'charge.success' ||
    event === 'charge.failed';

  const provider: 'FLUTTERWAVE' | 'PAYSTACK' = isPaystack ? 'PAYSTACK' : 'FLUTTERWAVE';
  const reference = provider === 'PAYSTACK' ? data.reference || data.tx_ref : data.tx_ref || data.reference;

  if (!reference) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Missing transaction reference in webhook payload.');
  }

  const rawStatus = (data.status || '').toLowerCase();
  const status: 'successful' | 'failed' =
    event === 'charge.success' || rawStatus === 'success' || rawStatus === 'successful'
      ? 'successful'
      : 'failed';

  // Paystack sends amount in kobo; Flutterwave sends amount in major currency units (NGN)
  const amountKobo =
    provider === 'PAYSTACK'
      ? Math.round(data.amount)
      : Math.round((data.charged_amount ?? data.amount) * 100);

  return {
    provider,
    eventId: `native:${provider}:${event}:${data.id}:${reference}`,
    reference,
    amountKobo,
    currency: data.currency,
    gatewayTransactionId: String(data.id),
    status,
  };
}

paymentRouter.post(
  '/webhook',
  paymentLimiter,
  asyncHandler(async (req, res) => {
    const body = parseWebhookPayload(req);
    const hasLiveSig =
      typeof req.headers['verif-hash'] === 'string' ||
      typeof req.headers['x-paystack-signature'] === 'string';

    if (req.headers['x-nitosi-sandbox-sig'] && !hasLiveSig) {
      throw new UnauthorizedError('Sandbox signatures are not accepted on the live webhook endpoint.');
    }

    const signatureHeader =
      body.provider === 'FLUTTERWAVE'
        ? (req.headers['verif-hash'] as string | undefined)
        : (req.headers['x-paystack-signature'] as string | undefined);

    const rawBody = (req as unknown as { rawBody?: string }).rawBody;

    const result = await verifyAndProcessPaymentWebhook({
      provider: body.provider,
      eventId: body.eventId,
      reference: body.reference,
      amountKobo: body.amountKobo,
      currency: body.currency,
      gatewayTransactionId: body.gatewayTransactionId,
      status: body.status,
      signatureHeader,
      rawBody,
      requestId: req.requestId,
    });

    res.json(result);
  }),
);

const sandboxCompleteSchema = z.object({
  provider: z.enum(['FLUTTERWAVE', 'PAYSTACK']),
  eventId: z.string().min(3),
  reference: z.string().min(3),
  amountKobo: z.number().int().positive(),
  gatewayTransactionId: z.string().min(2),
  status: z.enum(['successful', 'failed']),
});

paymentRouter.post(
  '/sandbox/complete',
  paymentLimiter,
  asyncHandler(async (req, res) => {
    const body = sandboxCompleteSchema.parse(req.body);
    const sandboxSignatureHeader = req.headers['x-nitosi-sandbox-sig'] as string | undefined;

    const result = await completeSandboxPayment({
      provider: body.provider,
      eventId: body.eventId,
      reference: body.reference,
      amountKobo: body.amountKobo,
      gatewayTransactionId: body.gatewayTransactionId,
      status: body.status,
      sandboxSignatureHeader,
      actor: req.authUser ?? undefined,
      requestId: req.requestId,
    });

    res.json(result);
  }),
);
