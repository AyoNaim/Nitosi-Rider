export type UssdProviderName = 'AFRICAS_TALKING';

export type UssdMenuState =
  | 'MAIN_MENU'
  | 'FOOD_SEARCH'
  | 'FOOD_RESULTS'
  | 'FOOD_QTY'
  | 'FOOD_FULFILMENT'
  | 'FOOD_SAVED_ADDR'
  | 'FOOD_AREA'
  | 'FOOD_STREET'
  | 'FOOD_CONFIRM'
  | 'PHARMACY_SEARCH'
  | 'PHARMACY_RESULTS'
  | 'PHARMACY_RX_REF'
  | 'PHARMACY_QTY'
  | 'PHARMACY_ENQUIRY_CONFIRM'
  | 'PHARMACY_FULFILMENT'
  | 'PHARMACY_SAVED_ADDR'
  | 'PHARMACY_AREA'
  | 'PHARMACY_STREET'
  | 'PHARMACY_CONFIRM'
  | 'PAYMENT_BANK_SELECT'
  | 'PAYMENT_EMAIL'
  | 'CHECK_ORDER_LIST'
  | 'CHECK_ORDER_DETAIL'
  | 'COMPLETED_END';

export interface UssdFoodMatch {
  itemId: string;
  businessId: string;
  businessName: string;
  itemName: string;
  priceKobo: number;
  isAvailable: boolean;
}

export interface UssdPharmacyMatch {
  productId: string;
  businessId: string;
  businessName: string;
  name: string;
  strengthOrPack: string;
  indicativePriceKobo: number | null;
  stockQuantity: number;
  regulatoryClassification: string;
  listingStatus: string;
  availabilityConfidence: string;
}

export interface UssdOrderSummaryItem {
  id: string;
  orderNumber: string;
  businessName: string;
  status: string;
  paymentStatus: string;
  totalKobo: number;
  fulfilmentMethod: string;
  deliveryArea: string;
  deliveryAddress: string;
}

export interface UssdSessionContext {
  searchQuery?: string;
  foodMatches?: UssdFoodMatch[];
  selectedFood?: UssdFoodMatch;
  pharmacyMatches?: UssdPharmacyMatch[];
  selectedPharmacy?: UssdPharmacyMatch;
  quantity?: number;
  fulfilmentMethod?: 'DELIVERY' | 'COLLECTION';
  deliveryArea?: string;
  deliveryAddress?: string;
  prescriptionReference?: string;
  pendingOrderId?: string;
  pendingOrderNumber?: string;
  pendingOrderTotalKobo?: number;
  pendingBankCode?: string;
  recentOrders?: UssdOrderSummaryItem[];
  selectedOrder?: UssdOrderSummaryItem;
}

export interface NormalizedUssdRequest {
  provider: UssdProviderName;
  sessionId: string;
  serviceCode: string;
  phoneNumberRaw: string;
  phoneNumberNormalized: string;
  networkCode: string;
  rawText: string;
  tokens: string[];
  inputSeq: number;
  latestInput: string;
}

export interface UssdActionResult {
  action: 'CON' | 'END';
  message: string;
  formattedBody: string;
  sessionId: string;
  orderId?: string | null;
}
