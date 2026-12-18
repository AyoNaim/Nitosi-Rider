import { z } from 'zod';

export const OSOGBO_AREAS = [
  'All Osogbo',
  'Oke-Fia',
  'Olaiya',
  'Oja Oba',
  'Alekuwodo',
  'Dada Estate',
  'Ring Road / Lameco',
  'Osunjela',
] as const;

export const OSOGBO_OPERATING_AREAS = [
  'Oke-Fia',
  'Olaiya',
  'Oja Oba',
  'Alekuwodo',
  'Dada Estate',
  'Ring Road / Lameco',
  'Osunjela',
] as const;

const ENTITY_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;

export const entityIdSchema = z
  .string()
  .trim()
  .min(1, 'Identifier is required')
  .max(128, 'Identifier is too long')
  .regex(ENTITY_ID_REGEX, 'Invalid identifier format');

export const optionalEntityIdSchema = z.preprocess(
  (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
  entityIdSchema.optional(),
) as unknown as z.ZodOptional<z.ZodString>;

export const nullableEntityIdSchema = z.preprocess(
  (val) => (val === null || (typeof val === 'string' && val.trim() === '') ? null : val),
  entityIdSchema.nullable().optional(),
) as unknown as z.ZodOptional<z.ZodNullable<z.ZodString>>;

export const registerCustomerSchema = z.object({
  fullName: z.string().trim().min(2, 'Enter your full name').max(100),
  email: z.string().trim().email('Enter a valid email address'),
  phone: z.string().trim().min(10, 'Enter a valid Nigerian phone number').max(20),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  defaultArea: z.string().trim().min(2).max(60).default('Oke-Fia'),
  savedAddress: z.string().trim().max(240).optional().default(''),
});

export const registerMerchantSchema = z.object({
  fullName: z.string().trim().min(2).max(100),
  email: z.string().trim().email(),
  phone: z.string().trim().min(10).max(20),
  password: z.string().min(8).max(128),
  businessName: z.string().trim().min(2, 'Enter business name').max(120),
  businessType: z.enum(['PHARMACY', 'RESTAURANT', 'LOCAL_BUSINESS']).default('RESTAURANT'),
  area: z.string().trim().min(2).max(60).optional().default('Oke-Fia'),
  address: z.string().trim().min(3).max(240).optional().default('Osogbo'),
  landmark: z.string().trim().max(160).optional().default(''),
  pcnLicenseRef: z.string().trim().max(80).optional().default(''),
  superintendentPharmacist: z.string().trim().max(100).optional().default(''),
});

// ============================================================================
// Rider Validation Schemas
// ============================================================================

function normalizeCollapsedWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

export function isValidNigerianPhoneNumber(value: string): boolean {
  const normalized = normalizeCollapsedWhitespace(value);
  const digits = normalized.replace(/[^\d]/g, '');
  return normalized.length <= 24 && digits.length >= 10 && digits.length <= 15;
}

function optionalTrimmedStringWhenPresent(schema: z.ZodString): z.ZodOptional<z.ZodString> {
  return z.preprocess(
    (val) => {
      if (val === undefined || val === null) return undefined;
      if (typeof val === 'string') {
        const trimmed = val.trim();
        return trimmed === '' ? undefined : trimmed;
      }
      return val;
    },
    schema.optional(),
  ) as unknown as z.ZodOptional<z.ZodString>;
}

const optionalRiderPhoneWhenPresent = z.preprocess(
  (val) => {
    if (val === undefined || val === null) return undefined;
    if (typeof val === 'string') {
      const normalized = normalizeCollapsedWhitespace(val);
      return normalized === '' ? undefined : normalized;
    }
    return val;
  },
  z
    .string()
    .refine(isValidNigerianPhoneNumber, {
      message: 'Enter a valid 10–15 digit emergency contact phone number.',
    })
    .optional(),
) as unknown as z.ZodOptional<z.ZodString>;

export const registerRiderSchema = z.object({
  fullName: z.string().trim().min(2, 'Enter your full legal name').max(100),
  email: z.string().trim().email('Enter a valid email address').max(160),
  phone: z
    .string()
    .trim()
    .transform((v) => v.replace(/\s+/g, ' '))
    .pipe(
      z
        .string()
        .refine(isValidNigerianPhoneNumber, {
          message: 'Enter a valid Nigerian phone number (10–15 digits).',
        }),
    ),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128).optional(),
  residentialAddress: z.string().trim().max(240).optional().default(''),
  operatingArea: z.string().trim().min(2, 'Select your preferred Osogbo operating area').max(60).optional().default('Oke-Fia'),
  vehicleType: z.literal('MOTORCYCLE').default('MOTORCYCLE'),
  plateNumber: z.string().trim().max(24).optional().default(''),
  vehicleModel: z.string().trim().max(80).optional().default('Motorcycle'),
  emergencyContactName: z.string().trim().max(100).optional().default(''),
  emergencyContactPhone: z.string().trim().max(24).optional().default(''),
});

export const updateRiderProfileSchema = z.object({
  fullName: z
    .string()
    .trim()
    .min(2, 'Enter your full legal name (at least 2 characters).')
    .max(100, 'Full name must be 100 characters or fewer.')
    .optional(),
  phone: z
    .string()
    .trim()
    .transform(normalizeCollapsedWhitespace)
    .pipe(
      z.string().refine(isValidNigerianPhoneNumber, {
        message: 'Enter a valid Nigerian phone number (10–15 digits).',
      }),
    )
    .optional(),
  residentialAddress: optionalTrimmedStringWhenPresent(
    z
      .string()
      .min(5, 'Residential address must be at least 5 characters.')
      .max(240, 'Residential address must be 240 characters or fewer.'),
  ),
  operatingArea: z
    .string()
    .trim()
    .refine(
      (val) => (OSOGBO_OPERATING_AREAS as readonly string[]).includes(val),
      { message: 'Select a valid Osogbo operating area.' },
    )
    .optional(),
  plateNumber: optionalTrimmedStringWhenPresent(
    z
      .string()
      .min(4, 'Plate number must be at least 4 characters.')
      .max(24, 'Plate number must be 24 characters or fewer.'),
  ),
  vehicleModel: z
    .string()
    .trim()
    .min(2, 'Enter your motorcycle model (at least 2 characters).')
    .max(80, 'Motorcycle model must be 80 characters or fewer.')
    .optional(),
  emergencyContactName: optionalTrimmedStringWhenPresent(
    z
      .string()
      .min(2, 'Emergency contact name must be at least 2 characters.')
      .max(100, 'Emergency contact name must be 100 characters or fewer.'),
  ),
  emergencyContactPhone: optionalRiderPhoneWhenPresent,
});

export const riderLocationUpdateSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracyMeters: z.number().min(0).max(5000).default(15),
  headingDegrees: z.number().min(0).max(360).nullable().optional().default(null),
  speedMps: z.number().min(0).max(80).nullable().optional().default(null),
  recordedAt: z.string().datetime().optional(),
  activeDeliveryId: nullableEntityIdSchema,
});

export const riderOnlineSchema = z.object({
  locationPermissionGranted: z.boolean(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  accuracyMeters: z.number().min(0).max(5000).optional(),
});

export const riderOfferDeclineSchema = z.object({
  reason: z.string().trim().max(240).optional().default('Rider declined offer'),
});

export const riderDeliveryActionSchema = z.object({
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  proofNote: z.string().trim().max(240).optional(),
  confirmationCode: z.string().trim().max(24).optional(),
});

export const riderIssueReportSchema = z.object({
  issueType: z.enum([
    'MERCHANT_NOT_READY',
    'CUSTOMER_UNAVAILABLE',
    'INCORRECT_ADDRESS',
    'VEHICLE_ISSUE',
    'OTHER',
  ]),
  details: z.string().trim().min(4, 'Describe the delivery issue').max(400),
});

export const riderEmergencySchema = z.object({
  incidentType: z.enum([
    'ACCIDENT',
    'MEDICAL',
    'VEHICLE_BREAKDOWN',
    'SECURITY_THREAT',
    'PHARMACY_URGENT_ISSUE',
  ]),
  severity: z.enum(['HIGH', 'CRITICAL']).default('CRITICAL'),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  description: z.string().trim().min(4, 'Provide a brief emergency note').max(500),
  deliveryId: nullableEntityIdSchema,
});

export const adminReviewRiderSchema = z.object({
  decision: z.enum(['APPROVED', 'REJECTED', 'SUSPENDED']),
  reason: z.string().trim().min(3, 'Provide a review or audit reason').max(300),
});

export const loginSchema = z.object({
  email: z.string().trim().email('Enter a valid email address'),
  password: z.string().min(1, 'Password is required'),
});

export const updateProfileSchema = z.object({
  fullName: z.string().trim().min(2).max(100),
  phone: z.union([z.literal(''), z.string().trim().min(10, 'Enter a valid Nigerian phone number').max(20)]),
  defaultArea: z.string().trim().min(2).max(60),
  savedAddress: z.string().trim().max(240),
  notifySms: z.boolean(),
  notifyEmail: z.boolean(),
});

export const createEnquirySchema = z.object({
  businessId: entityIdSchema,
  pharmacyProductId: nullableEntityIdSchema,
  requestedQuery: z.string().trim().min(2, 'Specify the product name or formulation').max(160),
  quantityRequested: z.number().int().min(1).max(20),
  customerNote: z.string().trim().max(320).optional().default(''),
  fulfilmentPreference: z.enum(['COLLECTION', 'DELIVERY']),
});

export const respondEnquirySchema = z.object({
  status: z.enum(['CONFIRMED_AVAILABLE', 'UNAVAILABLE', 'RESPONDED']),
  quotedPriceNaira: z.number().min(0).max(2000000).nullable().optional(),
  collectionReadyText: z.string().trim().max(120).optional().default('Ready within 15 minutes at counter'),
  eligibleForLocalDelivery: z.boolean().default(false),
  pharmacistNote: z.string().trim().min(2, 'Add a short confirmation note').max(400),
});

export const createOrderSchema = z.object({
  businessId: entityIdSchema,
  orderCategory: z.enum(['PHARMACY', 'RESTAURANT']).optional(),
  fulfilmentMethod: z.enum(['DELIVERY', 'COLLECTION']),
  deliveryArea: z.string().trim().min(2).max(60),
  deliveryAddress: z.string().trim().min(4, 'Enter your delivery address or collection note').max(240),
  deliveryInstructions: z.string().trim().max(240).optional().default(''),
  prescriptionReference: z.string().trim().max(160).optional().default(''),
  customerPhone: z.string().trim().min(10, 'Enter a valid Nigerian phone number').max(20).optional(),
  idempotencyKey: z.string().trim().min(8).max(100).optional(),
  intentId: optionalEntityIdSchema,
  paymentProvider: z.enum(['FLUTTERWAVE', 'PAYSTACK']).default('FLUTTERWAVE'),
  items: z
    .array(
      z.object({
        menuItemId: optionalEntityIdSchema,
        pharmacyProductId: optionalEntityIdSchema,
        quantity: z.number().int().min(1).max(25),
      }).refine((item) => Boolean(item.menuItemId || item.pharmacyProductId), {
        message: 'Each order item must reference a menu item or pharmacy product',
      }),
    )
    .min(1, 'Add at least one item to your order'),
});

export const updateOrderStatusSchema = z.object({
  nextStatus: z.enum([
    'AWAITING_PHARMACY_CONFIRMATION',
    'AWAITING_PRESCRIPTION_VERIFICATION',
    'ACCEPTED',
    'PREPARING',
    'READY',
    'READY_FOR_COLLECTION',
    'READY_FOR_DISPATCH',
    'OUT_FOR_DELIVERY',
    'DELIVERED',
    'REJECTED',
    'CANCELLED',
    'REFUND_PENDING',
    'REFUNDED',
  ]),
  note: z.string().trim().max(240).optional().default(''),
  verifyPrescription: z.boolean().optional(),
});

export const createPharmacyProductSchema = z.object({
  name: z.string().trim().min(2).max(140),
  brand: z.string().trim().max(100).optional().default(''),
  genericName: z.string().trim().max(140).optional().default(''),
  description: z.string().trim().max(400).optional().default(''),
  strengthOrPack: z.string().trim().min(1).max(80),
  category: z.string().trim().min(2).max(80),
  requiresPharmacistReview: z.boolean().default(false),
  availabilityConfidence: z.enum([
    'PROVIDER_CONFIRMED',
    'AWAITING_CONFIRMATION',
    'UNVERIFIED',
    'UNAVAILABLE',
  ]),
  indicativePriceNaira: z.number().min(50).max(2000000).nullable().optional(),
  stockQuantity: z.number().int().min(0).max(5000).default(10),
  notes: z.string().trim().max(240).optional().default(''),
});

export const adminClassifyProductSchema = z.object({
  regulatoryClassification: z.enum([
    'ELIGIBLE_ORDINARY',
    'REQUIRES_PHARMACIST_REVIEW',
    'REQUIRES_PRESCRIPTION',
    'PROHIBITED_CONTROLLED',
    'NOT_APPROVED',
  ]),
  listingStatus: z.enum(['ACTIVE', 'PAUSED', 'PENDING_ADMIN_APPROVAL']),
  reason: z.string().trim().min(3).max(240),
});

export const createMenuItemSchema = z.object({
  menuCategory: z.string().trim().min(2).max(60),
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().min(4).max(280),
  priceNaira: z.number().min(100).max(500000),
  prepTimeMinutes: z.number().int().min(5).max(180).default(20),
  isAvailable: z.boolean().default(true),
  dietaryNote: z.string().trim().max(80).optional().default(''),
});

export const updateBusinessProfileSchema = z.object({
  tagline: z.string().trim().min(4).max(160),
  description: z.string().trim().min(10).max(600),
  phone: z.string().trim().min(10).max(20),
  address: z.string().trim().min(5).max(240),
  landmark: z.string().trim().max(160),
  area: z.string().trim().min(2).max(60),
});

export const updateBusinessHoursSchema = z.object({
  hours: z
    .array(
      z.object({
        dayOfWeek: z.number().int().min(0).max(6),
        openTime: z.string().regex(/^\d{2}:\d{2}$/),
        closeTime: z.string().regex(/^\d{2}:\d{2}$/),
        isClosed: z.boolean(),
      }),
    )
    .length(7),
});

export const createSupportTicketSchema = z.object({
  subject: z.string().trim().min(4).max(140),
  category: z.enum(['ENQUIRY_ISSUE', 'ORDER_DELIVERY', 'VERIFICATION', 'PAYMENT', 'GENERAL']),
  description: z.string().trim().min(10).max(800),
});

export const submitBusinessVerificationSchema = z.object({
  businessName: z.string().trim().min(2, 'Enter your business name').max(120),
  businessCategory: z.enum(['PHARMACY', 'RESTAURANT', 'RETAIL', 'OTHER_LOCAL_BUSINESS']),
  address: z.string().trim().min(5, 'Enter your street address or operating location').max(240),
  area: z.string().trim().min(2, 'Select your Osogbo operating area').max(60).default('Oke-Fia'),
  phone: z.string().trim().min(10, 'Enter a valid business phone number').max(20),
  photoIds: z
    .array(entityIdSchema)
    .min(1, 'Upload at least one photograph of your physical business premises')
    .max(5, 'Attach up to 5 photographs'),
  pcnLicenseRef: z.string().trim().max(80).optional().default(''),
  superintendentPharmacist: z.string().trim().max(100).optional().default(''),
});

export const adminVerifyBusinessSchema = z.object({
  verificationStatus: z.enum([
    'VERIFIED',
    'PENDING',
    'PENDING_REVIEW',
    'UNVERIFIED',
    'REJECTED',
    'RESUBMISSION_REQUIRED',
    'SUSPENDED',
  ]),
  hoursVerified: z.boolean().default(true),
  reviewNote: z.string().trim().min(3, 'Enter a review note for audit history').max(300),
});

export const createPurchaseIntentSchema = z.object({
  intentType: z.enum(['DIRECT_CHECKOUT', 'CART_CHECKOUT', 'PHARMACY_ENQUIRY']),
  returnRoute: z
    .enum(['home', 'search', 'pharmacies', 'restaurants', 'business-detail', 'account'])
    .default('business-detail'),
  businessId: entityIdSchema,
  businessSlug: z.string().trim().min(2).max(160),
  fulfilmentMethod: z.enum(['DELIVERY', 'COLLECTION']).default('DELIVERY'),
  deliveryArea: z.string().trim().max(60).optional(),
  deliveryAddress: z.string().trim().max(240).optional(),
  deliveryInstructions: z.string().trim().max(240).optional(),
  prescriptionReference: z.string().trim().max(160).optional(),
  paymentProvider: z.enum(['FLUTTERWAVE', 'PAYSTACK']).optional(),
  items: z
    .array(
      z.object({
        kind: z.enum(['MENU_ITEM', 'PHARMACY_PRODUCT']),
        id: entityIdSchema,
        name: z.string().trim().min(1).max(160),
        subtitle: z.string().trim().max(160).optional(),
        unitPriceKobo: z.number().int().min(0),
        quantity: z.number().int().min(1).max(25),
        imageUrl: z.string().trim().max(400).nullable().optional(),
      }),
    )
    .optional(),
  enquiry: z
    .object({
      pharmacyProductId: nullableEntityIdSchema,
      requestedQuery: z.string().trim().min(2).max(160),
      quantityRequested: z.number().int().min(1).max(20),
      customerNote: z.string().trim().max(320).default(''),
        fulfilmentPreference: z.enum(['COLLECTION', 'DELIVERY']),
      })
      .optional(),
});

export const otpCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'Enter the 6-digit verification code sent to your email');

export const verifyEmailOtpSchema = z.object({
  email: z.string().trim().email('Enter a valid email address'),
  code: otpCodeSchema,
});

export const resendVerificationOtpSchema = z.object({
  email: z.string().trim().email('Enter a valid email address'),
});

export const forgotPasswordRequestSchema = z.object({
  email: z.string().trim().email('Enter a valid email address'),
});

export const forgotPasswordVerifySchema = z.object({
  email: z.string().trim().email('Enter a valid email address'),
  code: otpCodeSchema,
});

export const forgotPasswordResetSchema = z.object({
  email: z.string().trim().email('Enter a valid email address'),
  code: otpCodeSchema,
  newPassword: z.string().min(8, 'New password must be at least 8 characters').max(128),
});

