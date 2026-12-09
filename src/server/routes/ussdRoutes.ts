import express, { Router } from 'express';
import { isDemoDataEnabled } from '../config/demoConfig';
import { isProductionLikeRuntime } from '../config/env';
import { rateLimit } from '../middleware/rateLimit';
import {
  formatAfricasTalkingResponse,
  parseAfricasTalkingCallback,
  verifyAfricasTalkingRequest,
} from '../services/ussd/africasTalkingAdapter';
import { handleUssdCallback } from '../services/ussd/ussdCommerceService';
import { asyncHandler, ForbiddenError, UnauthorizedError } from '../middleware/errorHandler';

export const ussdRouter = Router();

const ussdLimiter = rateLimit({ keyPrefix: 'ussd', windowMs: 60_000, maxRequests: 120 });

ussdRouter.use(express.urlencoded({ extended: false, limit: '64kb' }));

ussdRouter.post('/callback', ussdLimiter, async (req, res) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const rawServiceCode = typeof body.serviceCode === 'string' ? body.serviceCode.trim() : '';
    verifyAfricasTalkingRequest(req, rawServiceCode);

    const parsed = parseAfricasTalkingCallback(body);
    const result = await handleUssdCallback(parsed);

    res.status(200).type('text/plain; charset=utf-8').send(result.formattedBody);
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      res.status(401).type('text/plain; charset=utf-8').send(formatAfricasTalkingResponse('END', err.message));
      return;
    }
    if (err instanceof ForbiddenError) {
      res.status(403).type('text/plain; charset=utf-8').send(formatAfricasTalkingResponse('END', err.message));
      return;
    }
    const msg = err instanceof Error ? err.message : 'Invalid USSD request.';
    res.status(400).type('text/plain; charset=utf-8').send(formatAfricasTalkingResponse('END', msg));
  }
});

// Non-production local simulator helper using the exact same USSD engine
if (!isProductionLikeRuntime()) {
  ussdRouter.post(
    '/sandbox-simulate',
    ussdLimiter,
    asyncHandler(async (req, res) => {
      if (isProductionLikeRuntime() || !isDemoDataEnabled()) {
        throw new ForbiddenError('USSD sandbox simulator is disabled unless ENABLE_DEMO_DATA=true outside production.');
      }
      const parsed = parseAfricasTalkingCallback((req.body || {}) as Record<string, unknown>);
      const result = await handleUssdCallback(parsed);
      res.json({
        action: result.action,
        message: result.message,
        formattedBody: result.formattedBody,
        sessionId: result.sessionId,
        orderId: result.orderId || null,
      });
    }),
  );
}
