import type {
  DeliveryOfferStatus,
  EnquiryStatus,
  FulfilmentMethod,
  OrderStatus,
  RiderVerificationStatus,
} from './types';

export const ENQUIRY_TRANSITIONS: Record<EnquiryStatus, EnquiryStatus[]> = {
  PENDING: ['RESPONDED', 'CONFIRMED_AVAILABLE', 'UNAVAILABLE', 'EXPIRED', 'CANCELLED'],
  RESPONDED: ['CONFIRMED_AVAILABLE', 'UNAVAILABLE', 'EXPIRED', 'CANCELLED'],
  CONFIRMED_AVAILABLE: ['CANCELLED'],
  UNAVAILABLE: [],
  EXPIRED: [],
  CANCELLED: [],
};

export const ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PENDING: [
    'AWAITING_PHARMACY_CONFIRMATION',
    'AWAITING_PRESCRIPTION_VERIFICATION',
    'ACCEPTED',
    'REJECTED',
    'CANCELLED',
    'PAYMENT_FAILED',
  ],
  AWAITING_PHARMACY_CONFIRMATION: [
    'AWAITING_PRESCRIPTION_VERIFICATION',
    'ACCEPTED',
    'REJECTED',
    'CANCELLED',
    'REFUND_PENDING',
  ],
  AWAITING_PRESCRIPTION_VERIFICATION: [
    'ACCEPTED',
    'REJECTED',
    'CANCELLED',
    'REFUND_PENDING',
  ],
  PAYMENT_FAILED: [
    'PENDING',
    'AWAITING_PHARMACY_CONFIRMATION',
    'AWAITING_PRESCRIPTION_VERIFICATION',
    'CANCELLED',
  ],
  ACCEPTED: ['PREPARING', 'CANCELLED', 'REFUND_PENDING'],
  PREPARING: ['READY', 'READY_FOR_COLLECTION', 'READY_FOR_DISPATCH', 'CANCELLED', 'REFUND_PENDING'],
  READY: ['OUT_FOR_DELIVERY', 'DELIVERED', 'REFUND_PENDING'],
  READY_FOR_COLLECTION: ['DELIVERED', 'CANCELLED', 'REFUND_PENDING'],
  READY_FOR_DISPATCH: ['OUT_FOR_DELIVERY', 'DELIVERED', 'REFUND_PENDING'],
  OUT_FOR_DELIVERY: ['DELIVERED', 'REFUND_PENDING'],
  DELIVERED: ['REFUND_PENDING'],
  REJECTED: ['REFUND_PENDING', 'REFUNDED'],
  CANCELLED: ['REFUND_PENDING', 'REFUNDED'],
  REFUND_PENDING: ['REFUNDED'],
  REFUNDED: [],
};

export const RIDER_VERIFICATION_TRANSITIONS: Record<
  RiderVerificationStatus,
  RiderVerificationStatus[]
> = {
  NOT_SUBMITTED: ['PENDING_REVIEW'],
  PENDING_REVIEW: ['APPROVED', 'REJECTED', 'SUSPENDED'],
  APPROVED: ['SUSPENDED', 'PENDING_REVIEW'],
  REJECTED: ['PENDING_REVIEW'],
  SUSPENDED: ['APPROVED', 'REJECTED'],
};

export const DELIVERY_OFFER_TRANSITIONS: Record<DeliveryOfferStatus, DeliveryOfferStatus[]> = {
  PENDING: ['ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED'],
  ACCEPTED: [],
  DECLINED: [],
  EXPIRED: [],
  CANCELLED: [],
};

export function canTransitionEnquiry(from: EnquiryStatus, to: EnquiryStatus): boolean {
  return ENQUIRY_TRANSITIONS[from]?.includes(to) ?? false;
}

export function canTransitionOrder(from: OrderStatus, to: OrderStatus): boolean {
  return ORDER_TRANSITIONS[from]?.includes(to) ?? false;
}

export function canTransitionRiderVerification(
  from: RiderVerificationStatus,
  to: RiderVerificationStatus,
): boolean {
  return RIDER_VERIFICATION_TRANSITIONS[from]?.includes(to) ?? false;
}

export const AREA_DELIVERY_FEE_KOBO: Record<string, number> = {
  'Oke-Fia': 70000,
  Olaiya: 70000,
  'Oja Oba': 80000,
  Alekuwodo: 75000,
  'Dada Estate': 85000,
  'Ring Road / Lameco': 95000,
  Osunjela: 110000,
};

/**
 * Authoritative Osogbo area coordinate anchors used for validating delivery drop-off
 * targets when customers select an area without explicit pin coordinates.
 */
export const OSOGBO_AREA_COORDINATES: Record<string, { lat: number; lng: number }> = {
  'Oke-Fia': { lat: 7.7714, lng: 4.5446 },
  Olaiya: { lat: 7.7768, lng: 4.5529 },
  'Oja Oba': { lat: 7.7689, lng: 4.5588 },
  Alekuwodo: { lat: 7.7798, lng: 4.5398 },
  'Dada Estate': { lat: 7.7912, lng: 4.5605 },
  'Ring Road / Lameco': { lat: 7.7862, lng: 4.5305 },
  Osunjela: { lat: 7.7524, lng: 4.5738 },
};

export function resolveOsogboAreaCoordinates(area: string): { lat: number; lng: number } {
  const exact = OSOGBO_AREA_COORDINATES[area];
  if (exact) return exact;
  const normalized = area.trim().toLowerCase();
  for (const [k, coords] of Object.entries(OSOGBO_AREA_COORDINATES)) {
    if (normalized.includes(k.toLowerCase()) || k.toLowerCase().includes(normalized)) {
      return coords;
    }
  }
  return OSOGBO_AREA_COORDINATES['Oke-Fia'];
}

export function calculateOrderTotalsKobo(params: {
  lineItems: { unitPriceKobo: number; quantity: number }[];
  fulfilmentMethod: FulfilmentMethod;
  deliveryArea: string;
}): {
  subtotalKobo: number;
  deliveryFeeKobo: number;
  serviceFeeKobo: number;
  totalKobo: number;
} {
  const subtotalKobo = params.lineItems.reduce(
    (sum, item) => sum + item.unitPriceKobo * item.quantity,
    0,
  );
  const deliveryFeeKobo =
    params.fulfilmentMethod === 'DELIVERY'
      ? (AREA_DELIVERY_FEE_KOBO[params.deliveryArea] ?? 90000)
      : 0;
  const serviceFeeKobo = Math.min(45000, Math.round(subtotalKobo * 0.025));
  const totalKobo = subtotalKobo + deliveryFeeKobo + serviceFeeKobo;
  return {
    subtotalKobo,
    deliveryFeeKobo,
    serviceFeeKobo,
    totalKobo,
  };
}
