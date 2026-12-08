import { Router } from 'express';
import { requireRole } from '../middleware/auth';
import { asyncHandler } from '../middleware/errorHandler';
import { rateLimit } from '../middleware/rateLimit';
import { createEnquirySchema } from '../../shared/validation';
import {
  cancelCustomerEnquiry,
  createAvailabilityEnquiry,
  listCustomerEnquiries,
} from '../services/pharmacyService';

export const enquiryRouter = Router();

const enquiryLimiter = rateLimit({ keyPrefix: 'enquiry', windowMs: 60_000, maxRequests: 20 });

enquiryRouter.get(
  '/mine',
  requireRole('CUSTOMER'),
  asyncHandler(async (req, res) => {
    const enquiries = await listCustomerEnquiries(req.authUser!.id);
    res.json({ enquiries });
  }),
);

enquiryRouter.post(
  '/',
  requireRole('CUSTOMER'),
  enquiryLimiter,
  asyncHandler(async (req, res) => {
    const input = createEnquirySchema.parse(req.body);
    const enquiry = await createAvailabilityEnquiry(req.authUser!, {
      businessId: input.businessId,
      pharmacyProductId: input.pharmacyProductId,
      requestedQuery: input.requestedQuery,
      quantityRequested: input.quantityRequested,
      customerNote: input.customerNote,
      fulfilmentPreference: input.fulfilmentPreference,
    });
    res.status(201).json({ enquiry });
  }),
);

enquiryRouter.post(
  '/:id/cancel',
  requireRole('CUSTOMER'),
  asyncHandler(async (req, res) => {
    const enquiry = await cancelCustomerEnquiry(req.authUser!.id, String(req.params.id));
    res.json({ enquiry });
  }),
);
