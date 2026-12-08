import { Router } from 'express';
import { asyncHandler } from '../middleware/errorHandler';
import { rateLimit } from '../middleware/rateLimit';
import { createPurchaseIntentSchema } from '../../shared/validation';
import {
  createPurchaseIntent,
  refreshExpiredPurchaseIntent,
  revalidatePurchaseIntent,
} from '../services/purchaseIntentService';

export const purchaseIntentRouter = Router();

const intentLimiter = rateLimit({ keyPrefix: 'intent', windowMs: 60_000, maxRequests: 60 });

purchaseIntentRouter.post(
  '/',
  intentLimiter,
  asyncHandler(async (req, res) => {
    const input = createPurchaseIntentSchema.parse(req.body);
    const intent = await createPurchaseIntent(
      {
        intentType: input.intentType,
        returnRoute: input.returnRoute,
        businessId: input.businessId,
        businessSlug: input.businessSlug,
        fulfilmentMethod: input.fulfilmentMethod,
        deliveryArea: input.deliveryArea,
        deliveryAddress: input.deliveryAddress,
        deliveryInstructions: input.deliveryInstructions,
        prescriptionReference: input.prescriptionReference,
        paymentProvider: input.paymentProvider,
        items: input.items?.map((i) => ({
          kind: i.kind,
          id: i.id,
          name: i.name,
          subtitle: i.subtitle,
          unitPriceKobo: i.unitPriceKobo,
          quantity: i.quantity,
          imageUrl: i.imageUrl,
        })),
        enquiry: input.enquiry
          ? {
              pharmacyProductId: input.enquiry.pharmacyProductId,
              requestedQuery: input.enquiry.requestedQuery,
              quantityRequested: input.enquiry.quantityRequested,
              customerNote: input.enquiry.customerNote,
              fulfilmentPreference: input.enquiry.fulfilmentPreference,
            }
          : undefined,
      },
      req.authUser,
    );
    res.status(201).json({ intent });
  }),
);

purchaseIntentRouter.get(
  '/:id/revalidate',
  intentLimiter,
  asyncHandler(async (req, res) => {
    const result = await revalidatePurchaseIntent(String(req.params.id), req.authUser);
    res.json(result);
  }),
);

purchaseIntentRouter.post(
  '/:id/refresh',
  intentLimiter,
  asyncHandler(async (req, res) => {
    const result = await refreshExpiredPurchaseIntent(String(req.params.id), req.authUser);
    res.json(result);
  }),
);
