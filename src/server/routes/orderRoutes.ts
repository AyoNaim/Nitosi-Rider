import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth';
import { asyncHandler } from '../middleware/errorHandler';
import { rateLimit } from '../middleware/rateLimit';
import { createOrderSchema } from '../../shared/validation';
import { createOrder, listCustomerOrders } from '../services/orderService';
import { getAuthorizedOrderTracking } from '../services/adminDispatchOverviewService';

export const orderRouter = Router();

const orderLimiter = rateLimit({ keyPrefix: 'order', windowMs: 60_000, maxRequests: 20 });

orderRouter.get(
  '/mine',
  requireRole('CUSTOMER'),
  asyncHandler(async (req, res) => {
    const orders = await listCustomerOrders(req.authUser!.id);
    res.json({ orders });
  }),
);

orderRouter.get(
  '/:id/tracking',
  requireAuth,
  asyncHandler(async (req, res) => {
    const tracking = await getAuthorizedOrderTracking(req.authUser!, String(req.params.id));
    res.json(tracking);
  }),
);

orderRouter.post(
  '/',
  requireRole('CUSTOMER'),
  orderLimiter,
  asyncHandler(async (req, res) => {
    const input = createOrderSchema.parse(req.body);
    const order = await createOrder(
      req.authUser!,
      {
        businessId: input.businessId,
        fulfilmentMethod: input.fulfilmentMethod,
        deliveryArea: input.deliveryArea,
        deliveryAddress: input.deliveryAddress,
        deliveryInstructions: input.deliveryInstructions,
        prescriptionReference: input.prescriptionReference,
        customerPhone: input.customerPhone,
        idempotencyKey: input.idempotencyKey,
        intentId: input.intentId,
        paymentProvider: input.paymentProvider,
        items: input.items.map((i) => ({
          menuItemId: i.menuItemId,
          pharmacyProductId: i.pharmacyProductId,
          quantity: i.quantity,
        })),
      },
      req.requestId,
    );
    res.status(201).json({ order });
  }),
);
