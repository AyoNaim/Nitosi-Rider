import crypto from 'node:crypto';
import { isDemoDataEnabled } from '../config/demoConfig';
import {
  getAppBaseUrl,
  getAppEnvironment,
  getRequiredSessionSecret,
  inspectGatewayCredential,
  isProductionLikeRuntime,
  sanitizeGatewaySecret,
} from '../config/env';
import { getDb, toBool, toInt, withTransaction } from '../db/client';
import type { AuthUser } from '../../shared/types';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
  UnauthorizedError,
} from '../middleware/errorHandler';
import { emitStructuredLog } from '../middleware/requestLogger';
import { createNotificationSafe } from './jobScheduler';
import { trackAnalyticsEvent } from './analyticsService';
import { recordAuditLogSafe } from './adminService';

const DEFAULT_GATEWAY_TIMEOUT_MS = 12_000;

export interface PaymentInitializationResult {
  provider: 'FLUTTERWAVE' | 'PAYSTACK';
  reference: string;
  amountKobo: number;
  currency: 'NGN';
  mode: 'LIVE' | 'SANDBOX';
  checkoutUrl: string | null;
  sandboxVerificationToken?: string;
}

export interface PaymentVerificationResult {
  idempotentDuplicate: boolean;
  orderId: string;
  orderNumber: string;
  provider: 'FLUTTERWAVE' | 'PAYSTACK';
  reference: string;
  orderStatus: string;
  paymentStatus: string;
  message?: string;
}

export interface UssdBankChargeResult {
  provider: 'FLUTTERWAVE';
  reference: string;
  orderNumber: string;
  amountKobo: number;
  bankCode: string;
  bankLabel: string;
  mode: 'LIVE' | 'SANDBOX';
  failed: boolean;
  errorCode?: string;
  bankInstruction: string;
  sandboxVerificationToken?: string;
}

export interface PaymentInconsistencyReport {
  checkedAt: string;
  initializedOrdersWithoutInitializedPayment: Array<{
    orderId: string;
    orderNumber: string;
    orderPaymentStatus: string;
    paymentStatus: string | null;
    provider: string;
    reference: string;
  }>;
  pendingReconciliationPayments: Array<{
    orderId: string;
    orderNumber: string;
    provider: string;
    reference: string;
    reconciliationNote: string | null;
    lastErrorCode: string | null;
  }>;
  providerOrReferenceMismatches: Array<{
    orderId: string;
    orderNumber: string;
    orderProvider: string;
    paymentProvider: string | null;
    orderReference: string;
    paymentReference: string | null;
  }>;
  amountMismatches: Array<{
    orderId: string;
    orderNumber: string;
    orderTotalKobo: number;
    paymentAmountKobo: number | null;
  }>;
  paidWithoutVerifiedGatewayRecord: Array<{
    orderId: string;
    orderNumber: string;
    orderPaymentStatus: string;
    paymentStatus: string | null;
    paymentMode: string | null;
    gatewayTransactionId: string | null;
    verifiedWebhookEventsCount: number;
  }>;
  paidParityMismatches: Array<{
    orderId: string;
    orderNumber: string;
    orderPaymentStatus: string;
    paymentStatus: string | null;
  }>;
  duplicateReferenceWebhookEvents: Array<{
    reference: string;
    eventCount: number;
  }>;
}

export interface PaymentReconciliationItemResult {
  orderId: string;
  orderNumber: string;
  provider: 'FLUTTERWAVE' | 'PAYSTACK';
  reference: string;
  outcome: 'SETTLED' | 'MARKED_FAILED' | 'STILL_PENDING' | 'UNRESOLVED';
  detail: string;
}

export interface PaymentReconciliationSummary {
  checkedCount: number;
  settledCount: number;
  failedCount: number;
  unresolvedCount: number;
  results: PaymentReconciliationItemResult[];
}

class GatewayTimeoutError extends Error {
  constructor(message = 'Gateway request timed out.') {
    super(message);
    this.name = 'GatewayTimeoutError';
  }
}

const orderPaymentLocks = new Map<string, Promise<void>>();

async function withOrderPaymentLock<T>(orderId: string, fn: () => Promise<T>): Promise<T> {
  const previous = orderPaymentLocks.get(orderId) || Promise.resolve();
  let releaseCurrent!: () => void;
  const currentDone = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const chained = previous.catch(() => undefined).then(() => currentDone);
  orderPaymentLocks.set(orderId, chained);

  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    releaseCurrent();
    if (orderPaymentLocks.get(orderId) === chained) {
      orderPaymentLocks.delete(orderId);
    }
  }
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs = DEFAULT_GATEWAY_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const externalSignal = init.signal;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new GatewayTimeoutError(`Gateway request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (
      timedOut ||
      err instanceof GatewayTimeoutError ||
      (err instanceof Error && err.name === 'AbortError' && timedOut)
    ) {
      throw new GatewayTimeoutError(`Gateway request timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

async function parseGatewayJsonResponse(
  resp: Response,
  provider: 'FLUTTERWAVE' | 'PAYSTACK',
  requestId?: string,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; rawSnippet: string }> {
  const rawText = await resp.text().catch(() => '');
  if (!rawText || !rawText.trim()) {
    emitStructuredLog('error', 'payment_gateway_empty_response', {
      requestId,
      provider,
      httpStatus: resp.status,
    });
    return { ok: false, rawSnippet: '' };
  }
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      emitStructuredLog('error', 'payment_gateway_malformed_response', {
        requestId,
        provider,
        httpStatus: resp.status,
      });
      return { ok: false, rawSnippet: rawText.slice(0, 120) };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    emitStructuredLog('error', 'payment_gateway_invalid_json', {
      requestId,
      provider,
      httpStatus: resp.status,
    });
    return { ok: false, rawSnippet: rawText.slice(0, 120) };
  }
}

function isGatewayAuthFailure(httpStatus: number, message: string): boolean {
  if (httpStatus === 401 || httpStatus === 403) return true;
  return /invalid\s+(authorization\s+)?key|invalid\s+secret|unauthorized|authentication\s+failed|bearer/i.test(
    message,
  );
}

export function generatePaymentReference(provider: 'FLUTTERWAVE' | 'PAYSTACK'): string {
  const prefix = provider === 'FLUTTERWAVE' ? 'FLW' : 'PSK';
  const timePart = Date.now().toString(36).toUpperCase().slice(-5);
  const randPart = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}-NIT-${timePart}${randPart}`;
}

export function canUseSandboxPaymentFallback(): boolean {
  if (getAppEnvironment() === 'test') {
    return true;
  }
  if (!isProductionLikeRuntime() && process.env.NITOSI_PAYMENT_MODE?.trim().toUpperCase() === 'SANDBOX') {
    return true;
  }
  return false;
}

function resolveCheckoutOrigin(requestOrigin?: string): string {
  if (requestOrigin) {
    try {
      const parsed = new URL(requestOrigin);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return parsed.origin;
      }
    } catch {
      // Fall back below
    }
  }
  return getAppBaseUrl() || 'http://localhost:3000';
}

function resolveGatewayCustomerEmail(customer: Pick<AuthUser, 'id' | 'email'>): string {
  const raw = customer.email?.trim() || '';
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
    return raw;
  }
  const cleanId = customer.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12) || 'guest';
  return `customer-${cleanId}@nitosi.ng`;
}

export function sanitizeHttpsCheckoutUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function timingSafeHexOrStringEqual(actual: string, expected: string): boolean {
  if (!actual || !expected) return false;
  const aBuf = Buffer.from(actual, 'utf8');
  const bBuf = Buffer.from(expected, 'utf8');
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function getDeterministicSandboxWebhookSecret(): string {
  return crypto
    .createHmac('sha256', getRequiredSessionSecret())
    .update('nitosi-sandbox-webhook-v1')
    .digest('hex');
}

export function getSandboxWebhookSecret(): string {
  if (!canUseSandboxPaymentFallback()) {
    throw new ForbiddenError('Sandbox payment verification is disabled in this environment.');
  }
  return getDeterministicSandboxWebhookSecret();
}

export function signSandboxWebhookPayload(
  _provider: 'FLUTTERWAVE' | 'PAYSTACK',
  reference: string,
  amountKobo: number,
): string {
  return crypto
    .createHmac('sha256', getSandboxWebhookSecret())
    .update(`${reference}:${amountKobo}`)
    .digest('hex');
}

// Live gateway webhook secrets only. Never falls back to sandbox secrets.
export function getWebhookSecret(provider: 'FLUTTERWAVE' | 'PAYSTACK'): string {
  if (provider === 'FLUTTERWAVE') {
    return sanitizeGatewaySecret(process.env.FLW_WEBHOOK_HASH);
  }
  return sanitizeGatewaySecret(process.env.PAYSTACK_SECRET_KEY);
}

async function recordPaymentErrorDiagnosticBestEffort(params: {
  orderId: string;
  errorCode: string;
  errorMessage: string;
  pendingReconciliationNote?: string;
}): Promise<void> {
  try {
    const db = getDb();
    const nowIso = new Date().toISOString();
    if (params.pendingReconciliationNote) {
      await db.execute(
        `UPDATE payments
         SET reconciliation_status = 'PENDING_RECONCILIATION',
             reconciliation_note = $1,
             last_error_code = $2,
             last_error_message = $3,
             updated_at = $4
         WHERE order_id = $5`,
        [
          params.pendingReconciliationNote.slice(0, 400),
          params.errorCode.slice(0, 80),
          params.errorMessage.slice(0, 300),
          nowIso,
          params.orderId,
        ],
      );
    } else {
      await db.execute(
        `UPDATE payments
         SET last_error_code = $1,
             last_error_message = $2,
             updated_at = $3
         WHERE order_id = $4`,
        [params.errorCode.slice(0, 80), params.errorMessage.slice(0, 300), nowIso, params.orderId],
      );
    }
  } catch (err) {
    emitStructuredLog('error', 'payment_diagnostic_update_failed', {
      orderId: params.orderId,
      errorCode: params.errorCode,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

function getInvalidCredentialUserMessage(
  provider: 'FLUTTERWAVE' | 'PAYSTACK',
  issue: string,
): string {
  const label = provider === 'PAYSTACK' ? 'Paystack' : 'Flutterwave';
  const expectedPrefix = provider === 'PAYSTACK' ? 'sk_live_... or sk_test_...' : 'FLWSECK-... or FLWSECK_TEST-...';
  if (issue === 'PUBLIC_KEY_USED') {
    return `${label} secret key is misconfigured (a public key was provided instead of a secret key).`;
  }
  if (issue === 'WRONG_PROVIDER_KEY') {
    const other = provider === 'PAYSTACK' ? 'Flutterwave' : 'Paystack';
    return `${label} secret key is misconfigured (a ${other} key was provided instead of a ${label} secret key).`;
  }
  if (issue === 'INVALID_PREFIX') {
    return `${label} secret key has an invalid format (expected a ${label} secret key starting with ${expectedPrefix}).`;
  }
  if (issue === 'CONTAINS_WHITESPACE') {
    return `${label} secret key contains invalid whitespace or formatting.`;
  }
  if (issue === 'PLACEHOLDER') {
    return `${label} secret key uses a placeholder value and is not ready for checkout.`;
  }
  return `${label} credentials are invalid on the server.`;
}

export async function initializeOrderPayment(
  customer: AuthUser,
  orderId: string,
  overrideProvider?: 'FLUTTERWAVE' | 'PAYSTACK',
  requestId?: string,
  options?: {
    requestOrigin?: string;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<PaymentInitializationResult> {
  const cleanOrderId = orderId.trim();

  return withOrderPaymentLock(cleanOrderId, async () => {
    const db = getDb();
    const order = await db.queryOne<{
      id: string;
      customer_id: string;
      order_number: string;
      total_kobo: number;
      status: string;
      payment_status: string;
      payment_provider: 'FLUTTERWAVE' | 'PAYSTACK';
      payment_reference: string;
      requires_pharmacist_confirmation: boolean | number;
      requires_prescription_validation: boolean | number;
      is_demo: boolean | number;
      reconciliation_status: string | null;
    }>(
      `SELECT o.id, o.customer_id, o.order_number, o.total_kobo, o.status, o.payment_status,
              o.payment_provider, o.payment_reference,
              o.requires_pharmacist_confirmation, o.requires_prescription_validation, o.is_demo,
              p.reconciliation_status
       FROM orders o
       LEFT JOIN payments p ON p.order_id = o.id
       WHERE o.id = $1
       LIMIT 1`,
      [cleanOrderId],
    );

    if (!order) throw new NotFoundError('Order not found.');
    if (toBool(order.is_demo) && (!isDemoDataEnabled() || isProductionLikeRuntime())) {
      throw new ForbiddenError('Demo orders cannot initiate live payment transactions.');
    }
    if (order.customer_id !== customer.id) throw new ForbiddenError('Cannot initialize payment for another customer.');
    if (order.payment_status === 'PAID') throw new ConflictError('Order is already paid.');
    if (order.payment_status === 'REFUNDED' || order.status === 'CANCELLED' || order.status === 'REJECTED') {
      throw new ConflictError('This order can no longer be paid.');
    }

    const totalKobo = toInt(order.total_kobo);
    if (totalKobo <= 0) {
      throw new ConflictError('Order total must be greater than zero to initialize payment.');
    }

    const provider = overrideProvider || order.payment_provider;
    const cred = inspectGatewayCredential(provider);
    const providerLabel = provider === 'PAYSTACK' ? 'Paystack' : 'Flutterwave';
    const envVarName = provider === 'PAYSTACK' ? 'PAYSTACK_SECRET_KEY' : 'FLW_SECRET_KEY';

    if (!cred.configured) {
      if (!canUseSandboxPaymentFallback()) {
        emitStructuredLog('error', 'payment_gateway_not_configured', {
          requestId,
          orderId: cleanOrderId,
          provider,
          keyConfigured: false,
          prefixClassification: cred.prefixClassification,
        });
        await recordPaymentErrorDiagnosticBestEffort({
          orderId: cleanOrderId,
          errorCode: 'PAYMENT_GATEWAY_NOT_CONFIGURED',
          errorMessage: `${envVarName} is missing in ${getAppEnvironment()} environment.`,
        });
        throw new ServiceUnavailableError(
          'PAYMENT_GATEWAY_NOT_CONFIGURED',
          `${providerLabel} checkout is not configured on the server. Set ${envVarName} in environment variables.`,
        );
      }
    } else if (!cred.validFormat || !cred.key) {
      emitStructuredLog('error', 'payment_gateway_invalid_credential', {
        requestId,
        orderId: cleanOrderId,
        provider,
        keyConfigured: true,
        issue: cred.issue,
        prefixClassification: cred.prefixClassification,
      });
      const safeMessage = getInvalidCredentialUserMessage(provider, cred.issue);
      await recordPaymentErrorDiagnosticBestEffort({
        orderId: cleanOrderId,
        errorCode: 'PAYMENT_GATEWAY_AUTH_ERROR',
        errorMessage: `${cred.issue} (${cred.prefixClassification})`,
      });
      throw new AppError(502, 'PAYMENT_GATEWAY_AUTH_ERROR', safeMessage);
    }

    const shouldRotateReference =
      order.payment_status !== 'PENDING' ||
      order.status === 'PAYMENT_FAILED' ||
      provider !== order.payment_provider ||
      order.reconciliation_status === 'PENDING_RECONCILIATION';

    const paymentReference = shouldRotateReference
      ? generatePaymentReference(provider)
      : order.payment_reference;

    const restoredStatus =
      order.status === 'PAYMENT_FAILED'
        ? toBool(order.requires_prescription_validation)
          ? 'AWAITING_PRESCRIPTION_VERIFICATION'
          : toBool(order.requires_pharmacist_confirmation)
            ? 'AWAITING_PHARMACY_CONFIRMATION'
            : 'PENDING'
        : order.status;

    const fetchImpl = options?.fetchFn || fetch;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_GATEWAY_TIMEOUT_MS;
    const appOrigin = resolveCheckoutOrigin(options?.requestOrigin);
    const customerEmail = resolveGatewayCustomerEmail(customer);
    const callbackUrl = `${appOrigin}/?payment_provider=${provider}&payment_ref=${encodeURIComponent(paymentReference)}&order_id=${encodeURIComponent(cleanOrderId)}`;

    let liveCheckoutUrl: string | null = null;

    if (cred.validFormat && cred.key) {
      try {
        const endpointUrl =
          provider === 'FLUTTERWAVE'
            ? 'https://api.flutterwave.com/v3/payments'
            : 'https://api.paystack.co/transaction/initialize';

        const payload =
          provider === 'FLUTTERWAVE'
            ? {
                tx_ref: paymentReference,
                amount: Number((totalKobo / 100).toFixed(2)),
                currency: 'NGN',
                redirect_url: callbackUrl,
                customer: {
                  email: customerEmail,
                  name: customer.fullName,
                  phonenumber: customer.phone || '',
                },
                meta: {
                  orderId: cleanOrderId,
                  orderNumber: order.order_number,
                  customerId: customer.id,
                },
                customizations: {
                  title: 'Nítòsí Osogbo Order',
                  description: `Order ${order.order_number}`,
                },
              }
            : {
                reference: paymentReference,
                amount: totalKobo,
                currency: 'NGN',
                email: customerEmail,
                callback_url: callbackUrl,
                metadata: {
                  orderId: cleanOrderId,
                  orderNumber: order.order_number,
                  customerId: customer.id,
                },
              };

        const resp = await fetchWithTimeout(
          fetchImpl,
          endpointUrl,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${cred.key}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
          },
          timeoutMs,
        );

        const parsed = await parseGatewayJsonResponse(resp, provider, requestId);
        if (!parsed.ok) {
          await recordPaymentErrorDiagnosticBestEffort({
            orderId: cleanOrderId,
            errorCode: 'PAYMENT_GATEWAY_INVALID_RESPONSE',
            errorMessage: `${providerLabel} returned an unreadable response (HTTP ${resp.status}).`,
          });
          throw new AppError(
            502,
            'PAYMENT_GATEWAY_INVALID_RESPONSE',
            `${providerLabel} returned a malformed response while starting checkout. Please try again.`,
          );
        }

        const json = parsed.data as {
          status?: boolean | string;
          message?: string;
          data?: { authorization_url?: string; link?: string };
        };

        const rawGatewayMessage = typeof json.message === 'string' ? json.message.trim() : '';
        const gatewayAccepted =
          provider === 'FLUTTERWAVE'
            ? resp.ok && json.status === 'success'
            : resp.ok && json.status === true;

        if (!gatewayAccepted) {
          const authFailed = isGatewayAuthFailure(resp.status, rawGatewayMessage);
          const errorCode = authFailed ? 'PAYMENT_GATEWAY_AUTH_ERROR' : 'PAYMENT_GATEWAY_ERROR';

          emitStructuredLog('error', 'payment_gateway_init_rejected', {
            requestId,
            orderId: cleanOrderId,
            provider,
            keyConfigured: true,
            prefixClassification: cred.prefixClassification,
            keyLength: cred.keyLength,
            httpStatus: resp.status,
            errorCategory: errorCode,
            gatewayMessage: rawGatewayMessage || null,
          });

          await recordPaymentErrorDiagnosticBestEffort({
            orderId: cleanOrderId,
            errorCode,
            errorMessage: rawGatewayMessage || `${providerLabel} HTTP ${resp.status}`,
          });

          throw new AppError(
            502,
            errorCode,
            authFailed
              ? `${providerLabel} gateway rejected authentication${rawGatewayMessage ? ` ("${rawGatewayMessage}")` : ''}. Please verify your ${providerLabel} secret key configuration or try another payment method.`
              : rawGatewayMessage || `${providerLabel} could not initialize this payment session. Please try again.`,
          );
        }

        const rawCheckoutUrl =
          provider === 'FLUTTERWAVE' ? json.data?.link : json.data?.authorization_url;
        const checkoutUrl = sanitizeHttpsCheckoutUrl(rawCheckoutUrl);
        if (!checkoutUrl) {
          emitStructuredLog('error', 'payment_gateway_missing_checkout_url', {
            requestId,
            orderId: cleanOrderId,
            provider,
            httpStatus: resp.status,
          });
          await recordPaymentErrorDiagnosticBestEffort({
            orderId: cleanOrderId,
            errorCode: 'PAYMENT_GATEWAY_INVALID_RESPONSE',
            errorMessage: `${providerLabel} accepted initialization without a valid HTTPS checkout URL.`,
          });
          throw new AppError(
            502,
            'PAYMENT_GATEWAY_INVALID_RESPONSE',
            `${providerLabel} did not return a valid secure checkout URL. Please try again.`,
          );
        }

        liveCheckoutUrl = checkoutUrl;
      } catch (err) {
        if (err instanceof AppError) throw err;

        if (err instanceof GatewayTimeoutError) {
          emitStructuredLog('error', 'payment_gateway_timeout', {
            requestId,
            orderId: cleanOrderId,
            provider,
            reference: paymentReference,
            prefixClassification: cred.prefixClassification,
          });
          await recordPaymentErrorDiagnosticBestEffort({
            orderId: cleanOrderId,
            errorCode: 'PAYMENT_GATEWAY_TIMEOUT',
            errorMessage: err.message,
            pendingReconciliationNote: `Attempted ${provider} checkout (${paymentReference}) timed out awaiting gateway response.`,
          });
          throw new AppError(
            504,
            'PAYMENT_GATEWAY_TIMEOUT',
            `${providerLabel} took too long to respond. Your order is saved safely — please retry payment.`,
          );
        }

        emitStructuredLog('error', 'payment_gateway_network_error', {
          requestId,
          orderId: cleanOrderId,
          provider,
          prefixClassification: cred.prefixClassification,
          message: err instanceof Error ? err.message : String(err),
        });
        await recordPaymentErrorDiagnosticBestEffort({
          orderId: cleanOrderId,
          errorCode: 'PAYMENT_GATEWAY_NETWORK_ERROR',
          errorMessage: err instanceof Error ? err.message : 'Network error',
        });
        throw new AppError(
          502,
          'PAYMENT_GATEWAY_NETWORK_ERROR',
          `Unable to reach ${providerLabel} payment gateway right now. Please try again.`,
        );
      }
    }

    const paymentMode: 'LIVE' | 'SANDBOX' = liveCheckoutUrl ? 'LIVE' : 'SANDBOX';
    const nowIso = new Date().toISOString();

    try {
      await withTransaction(async (tx) => {
        const lockedOrder = await tx.queryOne<{ payment_status: string }>(
          'SELECT payment_status FROM orders WHERE id = $1 LIMIT 1 FOR UPDATE',
          [cleanOrderId],
        );
        if (!lockedOrder) throw new NotFoundError('Order not found.');
        if (lockedOrder.payment_status === 'PAID') {
          throw new ConflictError('Order is already paid.');
        }

        await tx.execute(
          `UPDATE orders
           SET payment_status = 'INITIALIZED',
               payment_provider = $1,
               payment_reference = $2,
               status = $3,
               updated_at = $4
           WHERE id = $5`,
          [provider, paymentReference, restoredStatus, nowIso, cleanOrderId],
        );

        await tx.execute(
          `UPDATE payments
           SET status = 'INITIALIZED',
               provider = $1,
               reference = $2,
               payment_mode = $3,
               reconciliation_status = 'NONE',
               reconciliation_note = NULL,
               last_error_code = NULL,
               last_error_message = NULL,
               updated_at = $4
           WHERE order_id = $5`,
          [provider, paymentReference, paymentMode, nowIso, cleanOrderId],
        );
      });
    } catch (err) {
      if (err instanceof AppError) throw err;

      emitStructuredLog('error', 'payment_state_persistence_failed', {
        requestId,
        orderId: cleanOrderId,
        provider,
        reference: paymentReference,
        mode: paymentMode,
        message: err instanceof Error ? err.message : String(err),
      });

      if (liveCheckoutUrl) {
        await recordPaymentErrorDiagnosticBestEffort({
          orderId: cleanOrderId,
          errorCode: 'PAYMENT_STATE_PERSISTENCE_ERROR',
          errorMessage: err instanceof Error ? err.message : 'Failed to persist initialized payment state.',
          pendingReconciliationNote: `${provider} checkout session (${paymentReference}) was created by the gateway, but persisting INITIALIZED state failed.`,
        });
      }

      throw new AppError(
        500,
        'PAYMENT_STATE_PERSISTENCE_ERROR',
        'Checkout session could not be recorded safely. Please check your order status or retry payment.',
      );
    }

    await recordAuditLogSafe({
      actor: customer,
      action: 'PAYMENT_INITIALIZED',
      entityType: 'ORDER',
      entityId: cleanOrderId,
      requestId,
      details: `Payment initialized via ${provider} (${paymentMode}) for ${order.order_number}`,
      metadata: { provider, reference: paymentReference, amountKobo: totalKobo, mode: paymentMode },
    });

    if (liveCheckoutUrl) {
      return {
        provider,
        reference: paymentReference,
        amountKobo: totalKobo,
        currency: 'NGN',
        mode: 'LIVE',
        checkoutUrl: liveCheckoutUrl,
      };
    }

    const sandboxSig = signSandboxWebhookPayload(provider, paymentReference, totalKobo);

    return {
      provider,
      reference: paymentReference,
      amountKobo: totalKobo,
      currency: 'NGN',
      mode: 'SANDBOX',
      checkoutUrl: null,
      sandboxVerificationToken: sandboxSig,
    };
  });
}

export const NIGERIAN_USSD_BANKS = [
  { code: '058', label: 'GTBank', dialHint: '*737#' },
  { code: '044', label: 'Access Bank', dialHint: '*901#' },
  { code: '011', label: 'First Bank', dialHint: '*894#' },
  { code: '033', label: 'UBA', dialHint: '*919#' },
  { code: '057', label: 'Zenith Bank', dialHint: '*966#' },
  { code: '050', label: 'Ecobank', dialHint: '*326#' },
] as const;

export async function initializeUssdBankCharge(params: {
  orderId: string;
  customerId: string;
  bankCode: string;
  customerPhone: string;
  customerEmail?: string | null;
  customerName?: string;
  requestId?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<UssdBankChargeResult> {
  const bank = NIGERIAN_USSD_BANKS.find((b) => b.code === params.bankCode);
  if (!bank) {
    throw new ConflictError('Unsupported Nigerian bank USSD code.');
  }

  return withOrderPaymentLock(params.orderId.trim(), async () => {
    const db = getDb();
    const order = await db.queryOne<{
      id: string;
      customer_id: string;
      order_number: string;
      total_kobo: number;
      status: string;
      payment_status: string;
      payment_provider: 'FLUTTERWAVE' | 'PAYSTACK';
      payment_reference: string;
      reconciliation_status: string | null;
    }>(
      `SELECT o.id, o.customer_id, o.order_number, o.total_kobo, o.status, o.payment_status,
              o.payment_provider, o.payment_reference, p.reconciliation_status
       FROM orders o
       LEFT JOIN payments p ON p.order_id = o.id
       WHERE o.id = $1 LIMIT 1`,
      [params.orderId.trim()],
    );

    if (!order) throw new NotFoundError('Order not found.');
    if (order.customer_id !== params.customerId) {
      throw new ForbiddenError('Cannot initialize USSD payment for another customer.');
    }
    if (order.payment_status === 'PAID') {
      throw new ConflictError('Order is already paid.');
    }

    const totalKobo = toInt(order.total_kobo);
    if (totalKobo <= 0) {
      throw new ConflictError('Order total must be greater than zero to initialize payment.');
    }

    const cred = inspectGatewayCredential('FLUTTERWAVE');
    if (!cred.configured) {
      if (!canUseSandboxPaymentFallback()) {
        emitStructuredLog('error', 'ussd_gateway_not_configured', {
          requestId: params.requestId,
          orderId: order.id,
          provider: 'FLUTTERWAVE',
          keyConfigured: false,
        });
        await recordPaymentErrorDiagnosticBestEffort({
          orderId: order.id,
          errorCode: 'PAYMENT_GATEWAY_NOT_CONFIGURED',
          errorMessage: 'FLW_SECRET_KEY is missing in environment variables.',
        });
        throw new ServiceUnavailableError(
          'PAYMENT_GATEWAY_NOT_CONFIGURED',
          'Flutterwave USSD checkout is not configured on the server. Set FLW_SECRET_KEY in environment variables.',
        );
      }
    } else if (!cred.validFormat || !cred.key) {
      emitStructuredLog('error', 'ussd_gateway_invalid_credential', {
        requestId: params.requestId,
        orderId: order.id,
        provider: 'FLUTTERWAVE',
        issue: cred.issue,
        prefixClassification: cred.prefixClassification,
      });
      const safeMsg = getInvalidCredentialUserMessage('FLUTTERWAVE', cred.issue);
      await recordPaymentErrorDiagnosticBestEffort({
        orderId: order.id,
        errorCode: 'PAYMENT_GATEWAY_AUTH_ERROR',
        errorMessage: `${cred.issue} (${cred.prefixClassification})`,
      });
      throw new AppError(502, 'PAYMENT_GATEWAY_AUTH_ERROR', safeMsg);
    }

    const shouldRotateReference =
      order.payment_provider !== 'FLUTTERWAVE' ||
      order.payment_status !== 'PENDING' ||
      order.status === 'PAYMENT_FAILED' ||
      order.reconciliation_status === 'PENDING_RECONCILIATION';

    const paymentReference = shouldRotateReference
      ? generatePaymentReference('FLUTTERWAVE')
      : order.payment_reference;

    const email = resolveGatewayCustomerEmail({
      id: order.customer_id,
      email: params.customerEmail || '',
    });
    const fetchImpl = params.fetchFn || fetch;
    const timeoutMs = params.timeoutMs ?? DEFAULT_GATEWAY_TIMEOUT_MS;

    const markUssdFailure = async (errorCode: string, errorMessage: string) => {
      const failIso = new Date().toISOString();
      await withTransaction(async (tx) => {
        await tx.execute(
          `UPDATE orders
           SET payment_status = 'FAILED',
               payment_provider = 'FLUTTERWAVE',
               payment_reference = $1,
               updated_at = $2
           WHERE id = $3`,
          [paymentReference, failIso, order.id],
        );
        await tx.execute(
          `UPDATE payments
           SET status = 'FAILED',
               provider = 'FLUTTERWAVE',
               reference = $1,
               payment_mode = 'LIVE',
               reconciliation_status = 'NONE',
               last_error_code = $2,
               last_error_message = $3,
               failed_at = $4,
               updated_at = $4
           WHERE order_id = $5`,
          [paymentReference, errorCode.slice(0, 80), errorMessage.slice(0, 300), failIso, order.id],
        );
      });
    };

    if (cred.validFormat && cred.key) {
      try {
        const resp = await fetchWithTimeout(
          fetchImpl,
          'https://api.flutterwave.com/v3/charges?type=ussd',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${cred.key}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              tx_ref: paymentReference,
              account_bank: bank.code,
              amount: Number((totalKobo / 100).toFixed(2)),
              currency: 'NGN',
              email,
              phone_number: params.customerPhone,
              fullname: params.customerName || 'Nitosi Customer',
            }),
          },
          timeoutMs,
        );

        const parsed = await parseGatewayJsonResponse(resp, 'FLUTTERWAVE', params.requestId);
        if (!parsed.ok) {
          await markUssdFailure(
            'PAYMENT_GATEWAY_INVALID_RESPONSE',
            `Flutterwave USSD returned unreadable JSON (HTTP ${resp.status})`,
          );
          return {
            provider: 'FLUTTERWAVE',
            reference: paymentReference,
            orderNumber: order.order_number,
            amountKobo: totalKobo,
            bankCode: bank.code,
            bankLabel: bank.label,
            mode: 'LIVE',
            failed: true,
            errorCode: 'PAYMENT_GATEWAY_INVALID_RESPONSE',
            bankInstruction: 'Bank USSD service returned an unreadable response. Please retry or choose another bank.',
          };
        }

        const json = parsed.data as {
          status?: string;
          message?: string;
          meta?: { authorization?: { note?: string } };
          data?: {
            payment_code?: string;
            meta?: { authorization?: { note?: string } };
          };
        };

        const note =
          json.meta?.authorization?.note ||
          json.data?.meta?.authorization?.note ||
          json.data?.payment_code ||
          null;

        if (resp.ok && json.status === 'success' && typeof note === 'string' && note.trim().length > 0) {
          const cleanNote = note.trim();
          const nowIso = new Date().toISOString();
          try {
            await withTransaction(async (tx) => {
              const lockedOrder = await tx.queryOne<{ payment_status: string }>(
                'SELECT payment_status FROM orders WHERE id = $1 LIMIT 1 FOR UPDATE',
                [order.id],
              );
              if (lockedOrder?.payment_status === 'PAID') {
                throw new ConflictError('Order is already paid.');
              }
              await tx.execute(
                `UPDATE orders
                 SET payment_status = 'INITIALIZED',
                     payment_provider = 'FLUTTERWAVE',
                     payment_reference = $1,
                     updated_at = $2
                 WHERE id = $3`,
                [paymentReference, nowIso, order.id],
              );
              await tx.execute(
                `UPDATE payments
                 SET status = 'INITIALIZED',
                     provider = 'FLUTTERWAVE',
                     reference = $1,
                     payment_mode = 'LIVE',
                     reconciliation_status = 'NONE',
                     reconciliation_note = NULL,
                     last_error_code = NULL,
                     last_error_message = NULL,
                     updated_at = $2
                 WHERE order_id = $3`,
                [paymentReference, nowIso, order.id],
              );
            });
          } catch (err) {
            if (err instanceof AppError) throw err;
            await recordPaymentErrorDiagnosticBestEffort({
              orderId: order.id,
              errorCode: 'PAYMENT_STATE_PERSISTENCE_ERROR',
              errorMessage: err instanceof Error ? err.message : 'Failed to persist USSD initialization state.',
              pendingReconciliationNote: `Flutterwave USSD prompt (${paymentReference}) succeeded but persisting INITIALIZED state failed.`,
            });
            throw new AppError(
              500,
              'PAYMENT_STATE_PERSISTENCE_ERROR',
              'USSD prompt could not be saved safely. Please check your order status before retrying.',
            );
          }

          return {
            provider: 'FLUTTERWAVE',
            reference: paymentReference,
            orderNumber: order.order_number,
            amountKobo: totalKobo,
            bankCode: bank.code,
            bankLabel: bank.label,
            mode: 'LIVE',
            failed: false,
            bankInstruction: cleanNote,
          };
        }

        const rawMsg = typeof json.message === 'string' ? json.message.trim() : '';
        const authFailed = isGatewayAuthFailure(resp.status, rawMsg);
        const errorCode = !resp.ok || json.status !== 'success'
          ? authFailed
            ? 'PAYMENT_GATEWAY_AUTH_ERROR'
            : 'PAYMENT_GATEWAY_ERROR'
          : 'PAYMENT_GATEWAY_INVALID_RESPONSE';

        emitStructuredLog('error', 'ussd_gateway_init_rejected', {
          requestId: params.requestId,
          orderId: order.id,
          provider: 'FLUTTERWAVE',
          prefixClassification: cred.prefixClassification,
          httpStatus: resp.status,
          errorCategory: errorCode,
          gatewayMessage: rawMsg || null,
        });

        await markUssdFailure(errorCode, rawMsg || `Flutterwave USSD HTTP ${resp.status}`);

        return {
          provider: 'FLUTTERWAVE',
          reference: paymentReference,
          orderNumber: order.order_number,
          amountKobo: totalKobo,
          bankCode: bank.code,
          bankLabel: bank.label,
          mode: 'LIVE',
          failed: true,
          errorCode,
          bankInstruction: rawMsg || 'Bank USSD prompt failed. Please try another bank.',
        };
      } catch (err) {
        if (err instanceof AppError) throw err;

        if (err instanceof GatewayTimeoutError) {
          emitStructuredLog('error', 'ussd_gateway_timeout', {
            requestId: params.requestId,
            orderId: order.id,
            provider: 'FLUTTERWAVE',
            reference: paymentReference,
          });
          await recordPaymentErrorDiagnosticBestEffort({
            orderId: order.id,
            errorCode: 'PAYMENT_GATEWAY_TIMEOUT',
            errorMessage: err.message,
            pendingReconciliationNote: `Attempted Flutterwave USSD charge (${paymentReference}) timed out.`,
          });
          return {
            provider: 'FLUTTERWAVE',
            reference: paymentReference,
            orderNumber: order.order_number,
            amountKobo: totalKobo,
            bankCode: bank.code,
            bankLabel: bank.label,
            mode: 'LIVE',
            failed: true,
            errorCode: 'PAYMENT_GATEWAY_TIMEOUT',
            bankInstruction: 'Bank USSD request timed out. Your order is saved; retry anytime via Check an order.',
          };
        }

        emitStructuredLog('error', 'ussd_gateway_network_error', {
          requestId: params.requestId,
          orderId: order.id,
          provider: 'FLUTTERWAVE',
          message: err instanceof Error ? err.message : String(err),
        });
        await markUssdFailure(
          'PAYMENT_GATEWAY_NETWORK_ERROR',
          err instanceof Error ? err.message : 'Network error',
        );

        return {
          provider: 'FLUTTERWAVE',
          reference: paymentReference,
          orderNumber: order.order_number,
          amountKobo: totalKobo,
          bankCode: bank.code,
          bankLabel: bank.label,
          mode: 'LIVE',
          failed: true,
          errorCode: 'PAYMENT_GATEWAY_NETWORK_ERROR',
          bankInstruction: 'Bank USSD service unreachable. Your order is saved; retry anytime via Check an order.',
        };
      }
    }

    // Explicit SANDBOX mode only (test / explicit non-production SANDBOX configuration)
    const nowIso = new Date().toISOString();
    await withTransaction(async (tx) => {
      await tx.execute(
        `UPDATE orders
         SET payment_status = 'INITIALIZED',
             payment_provider = 'FLUTTERWAVE',
             payment_reference = $1,
             updated_at = $2
         WHERE id = $3`,
        [paymentReference, nowIso, order.id],
      );
      await tx.execute(
        `UPDATE payments
         SET status = 'INITIALIZED',
             provider = 'FLUTTERWAVE',
             reference = $1,
             payment_mode = 'SANDBOX',
             reconciliation_status = 'NONE',
             reconciliation_note = NULL,
             last_error_code = NULL,
             last_error_message = NULL,
             updated_at = $2
         WHERE order_id = $3`,
        [paymentReference, nowIso, order.id],
      );
    });

    const sandboxSig = signSandboxWebhookPayload('FLUTTERWAVE', paymentReference, totalKobo);
    const nairaTotal = `N${Math.round(totalKobo / 100).toLocaleString('en-NG')}`;
    return {
      provider: 'FLUTTERWAVE',
      reference: paymentReference,
      orderNumber: order.order_number,
      amountKobo: totalKobo,
      bankCode: bank.code,
      bankLabel: bank.label,
      mode: 'SANDBOX',
      failed: false,
      bankInstruction: `SANDBOX TEST: Dial ${bank.dialHint} or confirm ${paymentReference} (${nairaTotal})`,
      sandboxVerificationToken: sandboxSig,
    };
  });
}

async function recordVerifiedPaymentOutcome(params: {
  provider: 'FLUTTERWAVE' | 'PAYSTACK';
  eventId: string;
  reference: string;
  amountKobo: number;
  currency?: string;
  gatewayTransactionId: string;
  status: 'successful' | 'failed';
  verificationSource: 'WEBHOOK' | 'GATEWAY_VERIFY' | 'SANDBOX_COMPLETE';
  expectedMode?: 'LIVE' | 'SANDBOX';
  expectedCustomerId?: string;
  requestId?: string;
}): Promise<{
  idempotentDuplicate: boolean;
  orderId: string;
  orderNumber: string;
  orderStatus: string;
  paymentStatus: string;
}> {
  if (params.currency && params.currency.trim().toUpperCase() !== 'NGN') {
    throw new ConflictError(`Unsupported payment currency (${params.currency.trim()}). Expected NGN.`);
  }
  if (!params.gatewayTransactionId || params.gatewayTransactionId.trim().length < 2) {
    throw new ConflictError('Missing valid gateway transaction identifier.');
  }

  const outcome = await withTransaction(async (tx) => {
    const duplicate = await tx.queryOne<{ id: string }>(
      'SELECT id FROM payment_webhook_events WHERE event_id = $1 LIMIT 1',
      [params.eventId],
    );

    const order = await tx.queryOne<{
      id: string;
      order_number: string;
      customer_id: string;
      total_kobo: number;
      status: string;
      payment_status: string;
      payment_provider: 'FLUTTERWAVE' | 'PAYSTACK';
      payment_reference: string;
      organisation_id: string;
      business_name: string;
    }>(
      `SELECT o.id, o.order_number, o.customer_id, o.total_kobo, o.status, o.payment_status,
              o.payment_provider, o.payment_reference, b.organisation_id, b.name AS business_name
       FROM orders o
       JOIN businesses b ON b.id = o.business_id
       WHERE o.payment_reference = $1
       LIMIT 1
       FOR UPDATE OF o`,
      [params.reference],
    );

    if (!order) throw new NotFoundError('Referenced order not found.');
    if (params.expectedCustomerId && order.customer_id !== params.expectedCustomerId) {
      throw new ForbiddenError('Cannot verify or complete payment for another customer.');
    }

    const paymentRow = await tx.queryOne<{
      id: string;
      provider: 'FLUTTERWAVE' | 'PAYSTACK';
      reference: string;
      amount_kobo: number;
      currency: string;
      status: string;
      payment_mode: 'LIVE' | 'SANDBOX';
    }>(
      `SELECT id, provider, reference, amount_kobo, currency, status, payment_mode
       FROM payments
       WHERE order_id = $1
       LIMIT 1
       FOR UPDATE`,
      [order.id],
    );

    if (!paymentRow) {
      throw new ConflictError('Payment record missing for order.');
    }

    // Order and payment records must agree strictly on provider, reference, and amount
    if (
      order.payment_provider !== paymentRow.provider ||
      order.payment_reference !== paymentRow.reference ||
      toInt(paymentRow.amount_kobo) !== toInt(order.total_kobo)
    ) {
      throw new ConflictError('Order and payment records are out of sync. Manual reconciliation required.');
    }

    if (params.provider !== order.payment_provider || params.provider !== paymentRow.provider) {
      throw new ConflictError(
        `Payment provider mismatch: expected ${order.payment_provider}, received ${params.provider}.`,
      );
    }

    if (params.expectedMode && paymentRow.payment_mode !== params.expectedMode) {
      throw new ForbiddenError(
        `Payment mode mismatch: ${paymentRow.payment_mode} payments cannot be settled via ${params.expectedMode} path.`,
      );
    }

    // Duplicate eventId or already-settled (PAID / REFUNDED) order must never re-run or downgrade
    if (
      duplicate ||
      order.payment_status === 'PAID' ||
      order.payment_status === 'REFUNDED' ||
      paymentRow.status === 'PAID' ||
      paymentRow.status === 'REFUNDED'
    ) {
      return {
        idempotentDuplicate: true,
        orderStatus: order.status,
        paymentStatus: order.payment_status,
        staffIds: [] as string[],
        order,
      };
    }

    const totalKobo = toInt(order.total_kobo);
    if (params.status === 'successful' && params.amountKobo !== totalKobo) {
      throw new ConflictError('Payment amount does not match server-calculated order total.');
    }

    const nowIso = new Date().toISOString();
    await tx.execute(
      `INSERT INTO payment_webhook_events (id, provider, event_id, reference, payload_json, verified, processed_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, TRUE, $6)`,
      [
        crypto.randomUUID(),
        params.provider,
        params.eventId,
        params.reference,
        JSON.stringify({
          reference: params.reference,
          amountKobo: params.amountKobo,
          currency: (params.currency || 'NGN').toUpperCase(),
          status: params.status,
          source: params.verificationSource,
        }),
        nowIso,
      ],
    );

    if (params.status === 'successful') {
      await tx.execute(
        `UPDATE payments
         SET status = 'PAID',
             gateway_transaction_id = $1,
             paid_at = $2,
             reconciliation_status = 'RECONCILED',
             last_error_code = NULL,
             last_error_message = NULL,
             updated_at = $2
         WHERE order_id = $3`,
        [params.gatewayTransactionId.trim(), nowIso, order.id],
      );
      await tx.execute("UPDATE orders SET payment_status = 'PAID', updated_at = $1 WHERE id = $2", [
        nowIso,
        order.id,
      ]);
      await tx.execute(
        'INSERT INTO order_status_history (id, order_id, status, note, actor_name, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [
          crypto.randomUUID(),
          order.id,
          order.status,
          `Payment verified via ${params.provider} (${params.gatewayTransactionId.trim()}).`,
          params.verificationSource === 'SANDBOX_COMPLETE' ? 'Sandbox Payment Gateway' : 'Payment Gateway',
          nowIso,
        ],
      );

      const staffRes = await tx.query<{ user_id: string }>(
        'SELECT user_id FROM organisation_memberships WHERE organisation_id = $1',
        [order.organisation_id],
      );

      return {
        idempotentDuplicate: false,
        orderStatus: order.status,
        paymentStatus: 'PAID',
        staffIds: staffRes.rows.map((s) => s.user_id),
        order,
      };
    }

    await tx.execute(
      `UPDATE payments
       SET status = 'FAILED',
           gateway_transaction_id = COALESCE(NULLIF($1, ''), gateway_transaction_id),
           failed_at = $2,
           last_error_code = 'PAYMENT_FAILED',
           last_error_message = 'Gateway reported payment failed.',
           updated_at = $2
       WHERE order_id = $3`,
      [params.gatewayTransactionId.trim(), nowIso, order.id],
    );
    await tx.execute(
      "UPDATE orders SET payment_status = 'FAILED', status = 'PAYMENT_FAILED', updated_at = $1 WHERE id = $2",
      [nowIso, order.id],
    );
    return {
      idempotentDuplicate: false,
      orderStatus: 'PAYMENT_FAILED',
      paymentStatus: 'FAILED',
      staffIds: [] as string[],
      order,
    };
  });

  if (!outcome.idempotentDuplicate && outcome.paymentStatus === 'PAID') {
    for (const userId of outcome.staffIds) {
      await createNotificationSafe({
        userId,
        title: `Paid order ${outcome.order.order_number}`,
        message: 'Verified payment received. Ready for team review and acceptance.',
        category: 'ORDER',
      });
    }
    await createNotificationSafe({
      userId: outcome.order.customer_id,
      title: `Payment confirmed for ${outcome.order.order_number}`,
      message: `Lovely! Your order is in — ${outcome.order.business_name} has received it.`,
      category: 'ORDER',
    });

    await trackAnalyticsEvent('payment_verified', 'CUSTOMER', {
      provider: params.provider,
      mode: params.expectedMode || 'LIVE',
      amountKobo: toInt(outcome.order.total_kobo),
    });

    await recordAuditLogSafe({
      actorId: outcome.order.customer_id,
      actorRole: 'SYSTEM',
      action: 'PAYMENT_CONFIRMED',
      entityType: 'ORDER',
      entityId: outcome.order.id,
      requestId: params.requestId,
      details: `Payment confirmed via ${params.provider} (${params.verificationSource}) for ${outcome.order.order_number}`,
      metadata: { provider: params.provider, reference: params.reference, source: params.verificationSource },
    });
  }

  return {
    idempotentDuplicate: outcome.idempotentDuplicate,
    orderId: outcome.order.id,
    orderNumber: outcome.order.order_number,
    orderStatus: outcome.orderStatus,
    paymentStatus: outcome.paymentStatus,
  };
}

export async function verifyAndProcessPaymentWebhook(params: {
  provider: 'FLUTTERWAVE' | 'PAYSTACK';
  eventId: string;
  reference: string;
  amountKobo: number;
  currency?: string;
  gatewayTransactionId: string;
  status: 'successful' | 'failed';
  signatureHeader?: string;
  rawBody?: string;
  requestId?: string;
}): Promise<{ idempotentDuplicate: boolean; orderStatus: string; paymentStatus: string }> {
  const sig = params.signatureHeader?.trim() || '';

  if (params.provider === 'FLUTTERWAVE') {
    const flwWebhookSecret = sanitizeGatewaySecret(process.env.FLW_WEBHOOK_HASH);
    if (!flwWebhookSecret) {
      emitStructuredLog('error', 'webhook_secret_missing', {
        requestId: params.requestId,
        provider: 'FLUTTERWAVE',
      });
      throw new ServiceUnavailableError(
        'PAYMENT_GATEWAY_NOT_CONFIGURED',
        'Flutterwave webhook verification is not configured on the server.',
      );
    }
    if (!sig || !timingSafeHexOrStringEqual(sig, flwWebhookSecret)) {
      throw new UnauthorizedError('Invalid payment webhook signature.');
    }
  } else {
    const paystackCred = inspectGatewayCredential('PAYSTACK');
    if (!paystackCred.configured) {
      emitStructuredLog('error', 'webhook_secret_missing', {
        requestId: params.requestId,
        provider: 'PAYSTACK',
      });
      throw new ServiceUnavailableError(
        'PAYMENT_GATEWAY_NOT_CONFIGURED',
        'Paystack webhook verification is not configured on the server.',
      );
    }
    if (!paystackCred.validFormat || !paystackCred.key) {
      emitStructuredLog('error', 'webhook_secret_invalid', {
        requestId: params.requestId,
        provider: 'PAYSTACK',
        issue: paystackCred.issue,
        prefixClassification: paystackCred.prefixClassification,
      });
      throw new UnauthorizedError('Invalid payment webhook signature.');
    }
    if (!params.rawBody || params.rawBody.length === 0) {
      throw new UnauthorizedError('Missing raw webhook request body for signature verification.');
    }
    const expectedHmac = crypto
      .createHmac('sha512', paystackCred.key)
      .update(params.rawBody)
      .digest('hex');

    if (!sig || !timingSafeHexOrStringEqual(sig.toLowerCase(), expectedHmac.toLowerCase())) {
      throw new UnauthorizedError('Invalid payment webhook signature.');
    }
  }

  const outcome = await recordVerifiedPaymentOutcome({
    provider: params.provider,
    eventId: params.eventId,
    reference: params.reference,
    amountKobo: params.amountKobo,
    currency: params.currency,
    gatewayTransactionId: params.gatewayTransactionId,
    status: params.status,
    verificationSource: 'WEBHOOK',
    expectedMode: 'LIVE',
    requestId: params.requestId,
  });

  return {
    idempotentDuplicate: outcome.idempotentDuplicate,
    orderStatus: outcome.orderStatus,
    paymentStatus: outcome.paymentStatus,
  };
}

export async function completeSandboxPayment(params: {
  provider: 'FLUTTERWAVE' | 'PAYSTACK';
  eventId: string;
  reference: string;
  amountKobo: number;
  gatewayTransactionId: string;
  status: 'successful' | 'failed';
  sandboxSignatureHeader?: string;
  actor?: AuthUser;
  requestId?: string;
}): Promise<{ idempotentDuplicate: boolean; orderStatus: string; paymentStatus: string }> {
  if (!canUseSandboxPaymentFallback()) {
    throw new ForbiddenError('Sandbox payment completion is disabled in this environment.');
  }

  const sig = params.sandboxSignatureHeader?.trim() || '';
  const expectedSig = signSandboxWebhookPayload(params.provider, params.reference, params.amountKobo);
  if (!sig || !timingSafeHexOrStringEqual(sig, expectedSig)) {
    throw new UnauthorizedError('Invalid sandbox payment signature.');
  }

  const outcome = await recordVerifiedPaymentOutcome({
    provider: params.provider,
    eventId: params.eventId,
    reference: params.reference,
    amountKobo: params.amountKobo,
    currency: 'NGN',
    gatewayTransactionId: params.gatewayTransactionId,
    status: params.status,
    verificationSource: 'SANDBOX_COMPLETE',
    expectedMode: 'SANDBOX',
    expectedCustomerId: params.actor && params.actor.role !== 'ADMIN' ? params.actor.id : undefined,
    requestId: params.requestId,
  });

  return {
    idempotentDuplicate: outcome.idempotentDuplicate,
    orderStatus: outcome.orderStatus,
    paymentStatus: outcome.paymentStatus,
  };
}

export async function verifyOrderPaymentWithGateway(
  actor: AuthUser,
  input: {
    reference: string;
    orderId?: string;
    provider?: 'FLUTTERWAVE' | 'PAYSTACK';
    transactionId?: string;
    gatewayStatus?: string;
  },
  requestId?: string,
  options?: { fetchFn?: typeof fetch; timeoutMs?: number },
): Promise<PaymentVerificationResult> {
  const cleanRef = input.reference.trim();
  const db = getDb();

  const order = await db.queryOne<{
    id: string;
    customer_id: string;
    order_number: string;
    total_kobo: number;
    status: string;
    payment_status: string;
    payment_provider: 'FLUTTERWAVE' | 'PAYSTACK';
    payment_reference: string;
  }>(
    `SELECT id, customer_id, order_number, total_kobo, status, payment_status, payment_provider, payment_reference
     FROM orders
     WHERE payment_reference = $1
     LIMIT 1`,
    [cleanRef],
  );

  if (!order) {
    throw new NotFoundError('Payment reference not found.');
  }
  if (input.orderId && input.orderId.trim() !== order.id) {
    throw new ConflictError('Payment reference does not match the specified order.');
  }
  if (actor.role !== 'ADMIN' && order.customer_id !== actor.id) {
    throw new ForbiddenError('Cannot verify payment for another customer’s order.');
  }

  const provider = input.provider || order.payment_provider;
  if (provider !== order.payment_provider) {
    throw new ConflictError(
      `Payment verification provider mismatch: order uses ${order.payment_provider}, requested ${provider}.`,
    );
  }

  if (order.payment_status === 'PAID') {
    return {
      idempotentDuplicate: true,
      orderId: order.id,
      orderNumber: order.order_number,
      provider,
      reference: order.payment_reference,
      orderStatus: order.status,
      paymentStatus: 'PAID',
    };
  }

  const fetchImpl = options?.fetchFn || fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_GATEWAY_TIMEOUT_MS;

  if (provider === 'PAYSTACK') {
    const paystackCred = inspectGatewayCredential('PAYSTACK');
    if (!paystackCred.configured) {
      throw new ServiceUnavailableError(
        'PAYMENT_GATEWAY_NOT_CONFIGURED',
        'Paystack verification is not configured on the server. Set PAYSTACK_SECRET_KEY.',
      );
    }
    if (!paystackCred.validFormat || !paystackCred.key) {
      throw new AppError(
        502,
        'PAYMENT_GATEWAY_AUTH_ERROR',
        getInvalidCredentialUserMessage('PAYSTACK', paystackCred.issue),
      );
    }

    let json: {
      status?: boolean;
      message?: string;
      data?: {
        id?: string | number;
        status?: string;
        reference?: string;
        amount?: number;
        currency?: string;
      };
    };
    try {
      const resp = await fetchWithTimeout(
        fetchImpl,
        `https://api.paystack.co/transaction/verify/${encodeURIComponent(order.payment_reference)}`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${paystackCred.key}` },
        },
        timeoutMs,
      );
      const parsed = await parseGatewayJsonResponse(resp, 'PAYSTACK', requestId);
      if (!parsed.ok) {
        throw new AppError(
          502,
          'PAYMENT_GATEWAY_INVALID_RESPONSE',
          'Paystack returned a malformed response during verification.',
        );
      }
      json = parsed.data as typeof json;
      if (!resp.ok || !json.status || !json.data) {
        const msg = json.message || '';
        const authErr = isGatewayAuthFailure(resp.status, msg);
        throw new AppError(
          502,
          authErr ? 'PAYMENT_GATEWAY_AUTH_ERROR' : 'PAYMENT_GATEWAY_ERROR',
          authErr
            ? `Paystack gateway rejected authentication${msg ? ` ("${msg}")` : ''}.`
            : msg || 'Could not verify transaction with Paystack.',
        );
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (err instanceof GatewayTimeoutError) {
        throw new AppError(504, 'PAYMENT_GATEWAY_TIMEOUT', 'Paystack verification timed out. Please try again.');
      }
      throw new AppError(502, 'PAYMENT_GATEWAY_NETWORK_ERROR', 'Unable to reach Paystack verification endpoint.');
    }

    if (json.data.reference && json.data.reference !== order.payment_reference) {
      throw new ConflictError('Gateway verification reference mismatch.');
    }
    if (json.data.currency && json.data.currency.toUpperCase() !== 'NGN') {
      throw new ConflictError('Unsupported payment currency returned by Paystack.');
    }

    const txStatus = String(json.data.status || '').toLowerCase();
    if (txStatus === 'success') {
      const result = await recordVerifiedPaymentOutcome({
        provider: 'PAYSTACK',
        eventId: `verify:PAYSTACK:${order.payment_reference}:${json.data.id ?? 'ok'}`,
        reference: order.payment_reference,
        amountKobo: toInt(json.data.amount),
        currency: json.data.currency,
        gatewayTransactionId: String(json.data.id || order.payment_reference),
        status: 'successful',
        verificationSource: 'GATEWAY_VERIFY',
        expectedMode: 'LIVE',
        requestId,
      });
      return {
        idempotentDuplicate: result.idempotentDuplicate,
        orderId: result.orderId,
        orderNumber: result.orderNumber,
        provider: 'PAYSTACK',
        reference: order.payment_reference,
        orderStatus: result.orderStatus,
        paymentStatus: result.paymentStatus,
      };
    }

    if (txStatus === 'failed' || txStatus === 'reversed') {
      const result = await recordVerifiedPaymentOutcome({
        provider: 'PAYSTACK',
        eventId: `verify:PAYSTACK:${order.payment_reference}:failed:${json.data.id ?? '0'}`,
        reference: order.payment_reference,
        amountKobo: toInt(json.data.amount),
        currency: json.data.currency,
        gatewayTransactionId: String(json.data.id || order.payment_reference),
        status: 'failed',
        verificationSource: 'GATEWAY_VERIFY',
        expectedMode: 'LIVE',
        requestId,
      });
      return {
        idempotentDuplicate: result.idempotentDuplicate,
        orderId: result.orderId,
        orderNumber: result.orderNumber,
        provider: 'PAYSTACK',
        reference: order.payment_reference,
        orderStatus: result.orderStatus,
        paymentStatus: result.paymentStatus,
        message: 'Paystack reported that this payment attempt failed.',
      };
    }

    return {
      idempotentDuplicate: false,
      orderId: order.id,
      orderNumber: order.order_number,
      provider: 'PAYSTACK',
      reference: order.payment_reference,
      orderStatus: order.status,
      paymentStatus: order.payment_status,
      message: 'Payment has not been completed at Paystack yet. You can complete or retry payment anytime.',
    };
  }

  // FLUTTERWAVE
  const flwCred = inspectGatewayCredential('FLUTTERWAVE');
  if (!flwCred.configured) {
    throw new ServiceUnavailableError(
      'PAYMENT_GATEWAY_NOT_CONFIGURED',
      'Flutterwave verification is not configured on the server. Set FLW_SECRET_KEY.',
    );
  }
  if (!flwCred.validFormat || !flwCred.key) {
    throw new AppError(
      502,
      'PAYMENT_GATEWAY_AUTH_ERROR',
      getInvalidCredentialUserMessage('FLUTTERWAVE', flwCred.issue),
    );
  }

  if (input.gatewayStatus?.toLowerCase() === 'cancelled') {
    return {
      idempotentDuplicate: false,
      orderId: order.id,
      orderNumber: order.order_number,
      provider: 'FLUTTERWAVE',
      reference: order.payment_reference,
      orderStatus: order.status,
      paymentStatus: order.payment_status,
      message: 'Checkout was cancelled before payment completed. Your order stays saved so you can retry anytime.',
    };
  }

  const cleanTxId = input.transactionId?.trim();
  const verifyUrl =
    cleanTxId && /^[A-Za-z0-9_-]+$/.test(cleanTxId)
      ? `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(cleanTxId)}/verify`
      : `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(order.payment_reference)}`;

  let flwJson: {
    status?: string;
    message?: string;
    data?: {
      id?: string | number;
      tx_ref?: string;
      status?: string;
      amount?: number | string;
      charged_amount?: number | string;
      currency?: string;
    };
  };
  try {
    const resp = await fetchWithTimeout(
      fetchImpl,
      verifyUrl,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${flwCred.key}` },
      },
      timeoutMs,
    );
    const parsed = await parseGatewayJsonResponse(resp, 'FLUTTERWAVE', requestId);
    if (!parsed.ok) {
      throw new AppError(
        502,
        'PAYMENT_GATEWAY_INVALID_RESPONSE',
        'Flutterwave returned a malformed response during verification.',
      );
    }
    flwJson = parsed.data as typeof flwJson;
    if (!resp.ok || flwJson.status !== 'success' || !flwJson.data) {
      const msg = flwJson.message || '';
      const authErr = isGatewayAuthFailure(resp.status, msg);
      throw new AppError(
        502,
        authErr ? 'PAYMENT_GATEWAY_AUTH_ERROR' : 'PAYMENT_GATEWAY_ERROR',
        authErr
          ? `Flutterwave gateway rejected authentication${msg ? ` ("${msg}")` : ''}.`
          : msg || 'Could not verify transaction with Flutterwave.',
      );
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (err instanceof GatewayTimeoutError) {
      throw new AppError(504, 'PAYMENT_GATEWAY_TIMEOUT', 'Flutterwave verification timed out. Please try again.');
    }
    throw new AppError(502, 'PAYMENT_GATEWAY_NETWORK_ERROR', 'Unable to reach Flutterwave verification endpoint.');
  }

  if (flwJson.data.tx_ref && flwJson.data.tx_ref !== order.payment_reference) {
    throw new ConflictError('Gateway verification reference mismatch.');
  }
  if (flwJson.data.currency && flwJson.data.currency.toUpperCase() !== 'NGN') {
    throw new ConflictError('Unsupported payment currency returned by Flutterwave.');
  }

  const paidMajor = Number(flwJson.data.charged_amount ?? flwJson.data.amount ?? 0);
  const paidKobo = Number.isFinite(paidMajor) ? Math.round(paidMajor * 100) : 0;
  const txStatus = String(flwJson.data.status || '').toLowerCase();

  if (txStatus === 'successful') {
    const result = await recordVerifiedPaymentOutcome({
      provider: 'FLUTTERWAVE',
      eventId: `verify:FLUTTERWAVE:${order.payment_reference}:${flwJson.data.id ?? 'ok'}`,
      reference: order.payment_reference,
      amountKobo: paidKobo,
      currency: flwJson.data.currency,
      gatewayTransactionId: String(flwJson.data.id || order.payment_reference),
      status: 'successful',
      verificationSource: 'GATEWAY_VERIFY',
      expectedMode: 'LIVE',
      requestId,
    });
    return {
      idempotentDuplicate: result.idempotentDuplicate,
      orderId: result.orderId,
      orderNumber: result.orderNumber,
      provider: 'FLUTTERWAVE',
      reference: order.payment_reference,
      orderStatus: result.orderStatus,
      paymentStatus: result.paymentStatus,
    };
  }

  if (txStatus === 'failed') {
    const result = await recordVerifiedPaymentOutcome({
      provider: 'FLUTTERWAVE',
      eventId: `verify:FLUTTERWAVE:${order.payment_reference}:failed:${flwJson.data.id ?? '0'}`,
      reference: order.payment_reference,
      amountKobo: paidKobo,
      currency: flwJson.data.currency,
      gatewayTransactionId: String(flwJson.data.id || order.payment_reference),
      status: 'failed',
      verificationSource: 'GATEWAY_VERIFY',
      expectedMode: 'LIVE',
      requestId,
    });
    return {
      idempotentDuplicate: result.idempotentDuplicate,
      orderId: result.orderId,
      orderNumber: result.orderNumber,
      provider: 'FLUTTERWAVE',
      reference: order.payment_reference,
      orderStatus: result.orderStatus,
      paymentStatus: result.paymentStatus,
      message: 'Flutterwave reported that this payment attempt failed.',
    };
  }

  return {
    idempotentDuplicate: false,
    orderId: order.id,
    orderNumber: order.order_number,
    provider: 'FLUTTERWAVE',
    reference: order.payment_reference,
    orderStatus: order.status,
    paymentStatus: order.payment_status,
    message: 'Payment has not been completed at Flutterwave yet. You can complete or retry payment anytime.',
  };
}

export async function findInconsistentPaymentRecords(): Promise<PaymentInconsistencyReport> {
  const db = getDb();

  const [
    initMismatchRes,
    pendingReconcileRes,
    providerRefRes,
    amountRes,
    paidAuditRes,
    paidParityRes,
    dupWebhookRes,
  ] = await Promise.all([
    db.query<Record<string, unknown>>(
      `SELECT o.id AS order_id, o.order_number, o.payment_status AS order_payment_status,
              p.status AS payment_status, o.payment_provider AS provider, o.payment_reference AS reference
       FROM orders o
       LEFT JOIN payments p ON p.order_id = o.id
       WHERE (o.payment_status = 'INITIALIZED' AND (p.id IS NULL OR p.status <> 'INITIALIZED'))
          OR (p.status = 'INITIALIZED' AND o.payment_status <> 'INITIALIZED')`,
    ),
    db.query<Record<string, unknown>>(
      `SELECT o.id AS order_id, o.order_number, p.provider, p.reference,
              p.reconciliation_note, p.last_error_code
       FROM payments p
       JOIN orders o ON o.id = p.order_id
       WHERE p.reconciliation_status = 'PENDING_RECONCILIATION'
       ORDER BY p.updated_at DESC`,
    ),
    db.query<Record<string, unknown>>(
      `SELECT o.id AS order_id, o.order_number, o.payment_provider AS order_provider,
              p.provider AS payment_provider, o.payment_reference AS order_reference,
              p.reference AS payment_reference
       FROM orders o
       LEFT JOIN payments p ON p.order_id = o.id
       WHERE p.id IS NULL
          OR o.payment_provider <> p.provider
          OR o.payment_reference <> p.reference`,
    ),
    db.query<Record<string, unknown>>(
      `SELECT o.id AS order_id, o.order_number, o.total_kobo AS order_total_kobo,
              p.amount_kobo AS payment_amount_kobo
       FROM orders o
       LEFT JOIN payments p ON p.order_id = o.id
       WHERE p.id IS NULL OR o.total_kobo <> p.amount_kobo`,
    ),
    db.query<Record<string, unknown>>(
      `SELECT o.id AS order_id, o.order_number, o.payment_status AS order_payment_status,
              p.status AS payment_status, p.payment_mode, p.gateway_transaction_id,
              COALESCE(ev.verified_count, 0)::int AS verified_events
       FROM orders o
       LEFT JOIN payments p ON p.order_id = o.id
       LEFT JOIN (
         SELECT reference, COUNT(*) AS verified_count
         FROM payment_webhook_events
         WHERE verified = TRUE
         GROUP BY reference
       ) ev ON ev.reference = o.payment_reference
       WHERE (o.payment_status = 'PAID' OR p.status = 'PAID')
         AND (p.gateway_transaction_id IS NULL OR p.gateway_transaction_id = '' OR COALESCE(ev.verified_count, 0) = 0)`,
    ),
    db.query<Record<string, unknown>>(
      `SELECT o.id AS order_id, o.order_number, o.payment_status AS order_payment_status,
              p.status AS payment_status
       FROM orders o
       LEFT JOIN payments p ON p.order_id = o.id
       WHERE (o.payment_status = 'PAID' AND (p.status IS NULL OR p.status <> 'PAID'))
          OR (p.status = 'PAID' AND o.payment_status <> 'PAID')`,
    ),
    db.query<Record<string, unknown>>(
      `SELECT reference, COUNT(*)::int AS event_count
       FROM payment_webhook_events
       GROUP BY reference
       HAVING COUNT(*) > 1`,
    ),
  ]);

  return {
    checkedAt: new Date().toISOString(),
    initializedOrdersWithoutInitializedPayment: initMismatchRes.rows.map((r) => ({
      orderId: String(r.order_id),
      orderNumber: String(r.order_number),
      orderPaymentStatus: String(r.order_payment_status),
      paymentStatus: r.payment_status ? String(r.payment_status) : null,
      provider: String(r.provider),
      reference: String(r.reference),
    })),
    pendingReconciliationPayments: pendingReconcileRes.rows.map((r) => ({
      orderId: String(r.order_id),
      orderNumber: String(r.order_number),
      provider: String(r.provider),
      reference: String(r.reference),
      reconciliationNote: r.reconciliation_note ? String(r.reconciliation_note) : null,
      lastErrorCode: r.last_error_code ? String(r.last_error_code) : null,
    })),
    providerOrReferenceMismatches: providerRefRes.rows.map((r) => ({
      orderId: String(r.order_id),
      orderNumber: String(r.order_number),
      orderProvider: String(r.order_provider),
      paymentProvider: r.payment_provider ? String(r.payment_provider) : null,
      orderReference: String(r.order_reference),
      paymentReference: r.payment_reference ? String(r.payment_reference) : null,
    })),
    amountMismatches: amountRes.rows.map((r) => ({
      orderId: String(r.order_id),
      orderNumber: String(r.order_number),
      orderTotalKobo: toInt(r.order_total_kobo),
      paymentAmountKobo: r.payment_amount_kobo !== null && r.payment_amount_kobo !== undefined ? toInt(r.payment_amount_kobo) : null,
    })),
    paidWithoutVerifiedGatewayRecord: paidAuditRes.rows.map((r) => ({
      orderId: String(r.order_id),
      orderNumber: String(r.order_number),
      orderPaymentStatus: String(r.order_payment_status),
      paymentStatus: r.payment_status ? String(r.payment_status) : null,
      paymentMode: r.payment_mode ? String(r.payment_mode) : null,
      gatewayTransactionId: r.gateway_transaction_id ? String(r.gateway_transaction_id) : null,
      verifiedWebhookEventsCount: toInt(r.verified_events),
    })),
    paidParityMismatches: paidParityRes.rows.map((r) => ({
      orderId: String(r.order_id),
      orderNumber: String(r.order_number),
      orderPaymentStatus: String(r.order_payment_status),
      paymentStatus: r.payment_status ? String(r.payment_status) : null,
    })),
    duplicateReferenceWebhookEvents: dupWebhookRes.rows.map((r) => ({
      reference: String(r.reference),
      eventCount: toInt(r.event_count),
    })),
  };
}

export async function reconcilePendingPayments(
  actor: AuthUser,
  options?: {
    limit?: number;
    requestId?: string;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<PaymentReconciliationSummary> {
  const db = getDb();
  const limit = Math.max(1, Math.min(options?.limit ?? 20, 100));

  const candidatesRes = await db.query<{
    order_id: string;
    order_number: string;
    provider: 'FLUTTERWAVE' | 'PAYSTACK';
    reference: string;
    reconciliation_status: string;
  }>(
    `SELECT o.id AS order_id, o.order_number, o.payment_provider AS provider,
            o.payment_reference AS reference, p.reconciliation_status
     FROM orders o
     JOIN payments p ON p.order_id = o.id
     WHERE p.payment_mode = 'LIVE'
       AND o.payment_status IN ('PENDING', 'INITIALIZED')
       AND (p.reconciliation_status = 'PENDING_RECONCILIATION' OR o.payment_status = 'INITIALIZED')
     ORDER BY o.updated_at ASC
     LIMIT $1`,
    [limit],
  );

  const results: PaymentReconciliationItemResult[] = [];
  let settledCount = 0;
  let failedCount = 0;
  let unresolvedCount = 0;

  for (const candidate of candidatesRes.rows) {
    try {
      const verified = await verifyOrderPaymentWithGateway(
        actor,
        {
          reference: candidate.reference,
          orderId: candidate.order_id,
          provider: candidate.provider,
        },
        options?.requestId,
        { fetchFn: options?.fetchFn, timeoutMs: options?.timeoutMs },
      );

      if (verified.paymentStatus === 'PAID') {
        settledCount++;
        results.push({
          orderId: candidate.order_id,
          orderNumber: candidate.order_number,
          provider: candidate.provider,
          reference: candidate.reference,
          outcome: 'SETTLED',
          detail: 'Gateway confirmed successful settlement; order marked PAID.',
        });
      } else if (verified.paymentStatus === 'FAILED') {
        failedCount++;
        await db.execute(
          "UPDATE payments SET reconciliation_status = 'RECONCILED', reconciliation_note = 'Gateway confirmed payment failed.', updated_at = $1 WHERE order_id = $2",
          [new Date().toISOString(), candidate.order_id],
        );
        results.push({
          orderId: candidate.order_id,
          orderNumber: candidate.order_number,
          provider: candidate.provider,
          reference: candidate.reference,
          outcome: 'MARKED_FAILED',
          detail: 'Gateway confirmed transaction failed.',
        });
      } else {
        unresolvedCount++;
        results.push({
          orderId: candidate.order_id,
          orderNumber: candidate.order_number,
          provider: candidate.provider,
          reference: candidate.reference,
          outcome: 'STILL_PENDING',
          detail: verified.message || 'Gateway shows payment is not completed yet.',
        });
      }
    } catch (err) {
      unresolvedCount++;
      const message = err instanceof Error ? err.message : 'Unable to confirm gateway outcome.';
      await recordPaymentErrorDiagnosticBestEffort({
        orderId: candidate.order_id,
        errorCode: err instanceof AppError ? err.code : 'RECONCILIATION_UNRESOLVED',
        errorMessage: message,
        pendingReconciliationNote: `Reconciliation check could not establish outcome for ${candidate.provider} (${candidate.reference}): ${message}`,
      });
      results.push({
        orderId: candidate.order_id,
        orderNumber: candidate.order_number,
        provider: candidate.provider,
        reference: candidate.reference,
        outcome: 'UNRESOLVED',
        detail: message,
      });
    }
  }

  return {
    checkedCount: candidatesRes.rows.length,
    settledCount,
    failedCount,
    unresolvedCount,
    results,
  };
}

export async function refundOrderPayment(
  actor: AuthUser,
  orderId: string,
  reason: string,
  requestId?: string,
): Promise<{ status: string }> {
  const nowIso = new Date().toISOString();
  const order = await withTransaction(async (tx) => {
    const found = await tx.queryOne<{
      id: string;
      order_number: string;
      customer_id: string;
      payment_status: string;
    }>('SELECT id, order_number, customer_id, payment_status FROM orders WHERE id = $1 LIMIT 1 FOR UPDATE', [
      orderId,
    ]);
    if (!found) throw new NotFoundError('Order not found.');
    if (found.payment_status !== 'PAID') {
      throw new ConflictError('Only paid orders can be refunded.');
    }

    await tx.execute("UPDATE payments SET status = 'REFUNDED', updated_at = $1 WHERE order_id = $2", [
      nowIso,
      orderId,
    ]);
    await tx.execute("UPDATE orders SET payment_status = 'REFUNDED', status = 'CANCELLED', updated_at = $1 WHERE id = $2", [
      nowIso,
      orderId,
    ]);
    await recordAuditLogSafe(
      {
        actor,
        action: 'PAYMENT_REFUNDED',
        entityType: 'ORDER',
        entityId: orderId,
        requestId,
        details: reason,
      },
      tx,
    );
    return found;
  });

  await createNotificationSafe({
    userId: order.customer_id,
    title: `Refund processed for ${order.order_number}`,
    message: reason,
    category: 'ORDER',
  });

  return { status: 'REFUNDED' };
}

export interface GatewayProviderDiagnostics {
  envVar: 'PAYSTACK_SECRET_KEY' | 'FLW_SECRET_KEY';
  configured: boolean;
  validFormat: boolean;
  issue: string;
  prefixClassification: string;
  keyLength: number;
  webhookSecretConfigured: boolean;
  liveProbe?: {
    attempted: boolean;
    ok: boolean;
    httpStatus: number | null;
    gatewayMessage: string | null;
  };
}

export interface GatewayDiagnosticsReport {
  environment: string;
  vercelEnv: string | null;
  nodeEnv: string | null;
  sandboxFallbackEnabled: boolean;
  paystack: GatewayProviderDiagnostics;
  flutterwave: GatewayProviderDiagnostics;
}

export async function getGatewayDiagnostics(options?: {
  probe?: boolean;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}): Promise<GatewayDiagnosticsReport> {
  const paystackCred = inspectGatewayCredential('PAYSTACK');
  const flwCred = inspectGatewayCredential('FLUTTERWAVE');
  const flwWebhookConfigured = Boolean(sanitizeGatewaySecret(process.env.FLW_WEBHOOK_HASH));

  const paystackDiag: GatewayProviderDiagnostics = {
    envVar: 'PAYSTACK_SECRET_KEY',
    configured: paystackCred.configured,
    validFormat: paystackCred.validFormat,
    issue: paystackCred.issue,
    prefixClassification: paystackCred.prefixClassification,
    keyLength: paystackCred.keyLength,
    webhookSecretConfigured: Boolean(paystackCred.key),
  };

  const flwDiag: GatewayProviderDiagnostics = {
    envVar: 'FLW_SECRET_KEY',
    configured: flwCred.configured,
    validFormat: flwCred.validFormat,
    issue: flwCred.issue,
    prefixClassification: flwCred.prefixClassification,
    keyLength: flwCred.keyLength,
    webhookSecretConfigured: flwWebhookConfigured,
  };

  if (options?.probe) {
    const fetchImpl = options.fetchFn || fetch;
    const timeoutMs = options.timeoutMs ?? 8_000;

    if (paystackCred.validFormat && paystackCred.key) {
      try {
        const resp = await fetchWithTimeout(
          fetchImpl,
          'https://api.paystack.co/transaction?perPage=1',
          {
            method: 'GET',
            headers: { Authorization: `Bearer ${paystackCred.key}` },
          },
          timeoutMs,
        );
        const parsed = await parseGatewayJsonResponse(resp, 'PAYSTACK');
        const msg = parsed.ok && typeof parsed.data.message === 'string' ? parsed.data.message : null;
        paystackDiag.liveProbe = {
          attempted: true,
          ok: Boolean(resp.ok && parsed.ok && parsed.data.status === true),
          httpStatus: resp.status,
          gatewayMessage: msg,
        };
      } catch (err) {
        paystackDiag.liveProbe = {
          attempted: true,
          ok: false,
          httpStatus: null,
          gatewayMessage: err instanceof Error ? err.message : 'Probe request failed',
        };
      }
    } else {
      paystackDiag.liveProbe = {
        attempted: false,
        ok: false,
        httpStatus: null,
        gatewayMessage: paystackCred.configured ? `Skipped due to ${paystackCred.issue}` : 'PAYSTACK_SECRET_KEY missing',
      };
    }

    if (flwCred.validFormat && flwCred.key) {
      try {
        const resp = await fetchWithTimeout(
          fetchImpl,
          'https://api.flutterwave.com/v3/banks/NG',
          {
            method: 'GET',
            headers: { Authorization: `Bearer ${flwCred.key}` },
          },
          timeoutMs,
        );
        const parsed = await parseGatewayJsonResponse(resp, 'FLUTTERWAVE');
        const msg = parsed.ok && typeof parsed.data.message === 'string' ? parsed.data.message : null;
        flwDiag.liveProbe = {
          attempted: true,
          ok: Boolean(resp.ok && parsed.ok && parsed.data.status === 'success'),
          httpStatus: resp.status,
          gatewayMessage: msg,
        };
      } catch (err) {
        flwDiag.liveProbe = {
          attempted: true,
          ok: false,
          httpStatus: null,
          gatewayMessage: err instanceof Error ? err.message : 'Probe request failed',
        };
      }
    } else {
      flwDiag.liveProbe = {
        attempted: false,
        ok: false,
        httpStatus: null,
        gatewayMessage: flwCred.configured ? `Skipped due to ${flwCred.issue}` : 'FLW_SECRET_KEY missing',
      };
    }
  }

  return {
    environment: getAppEnvironment(),
    vercelEnv: process.env.VERCEL_ENV?.trim() || null,
    nodeEnv: process.env.NODE_ENV?.trim() || null,
    sandboxFallbackEnabled: canUseSandboxPaymentFallback(),
    paystack: paystackDiag,
    flutterwave: flwDiag,
  };
}
