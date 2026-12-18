export type UserRole = 'CUSTOMER' | 'MERCHANT_OWNER' | 'MERCHANT_STAFF' | 'ADMIN' | 'RIDER';

export type BusinessType = 'PHARMACY' | 'RESTAURANT' | 'LOCAL_BUSINESS';

export type VerificationStatus =
  | 'UNVERIFIED'
  | 'PENDING'
  | 'PENDING_REVIEW'
  | 'VERIFIED'
  | 'REJECTED'
  | 'RESUBMISSION_REQUIRED'
  | 'SUSPENDED';

export type BusinessCategoryChoice =
  | 'PHARMACY'
  | 'RESTAURANT'
  | 'RETAIL'
  | 'OTHER_LOCAL_BUSINESS';

export type AvailabilityConfidence =
  | 'PROVIDER_CONFIRMED'
  | 'AWAITING_CONFIRMATION'
  | 'UNVERIFIED'
  | 'UNAVAILABLE';

export type ProductRegulatoryClassification =
  | 'ELIGIBLE_ORDINARY'
  | 'REQUIRES_PHARMACIST_REVIEW'
  | 'REQUIRES_PRESCRIPTION'
  | 'PROHIBITED_CONTROLLED'
  | 'NOT_APPROVED';

export type ProductListingStatus = 'ACTIVE' | 'PAUSED' | 'PENDING_ADMIN_APPROVAL';

export type EnquiryStatus =
  | 'PENDING'
  | 'RESPONDED'
  | 'CONFIRMED_AVAILABLE'
  | 'UNAVAILABLE'
  | 'EXPIRED'
  | 'CANCELLED';

export type OrderCategory = 'PHARMACY' | 'RESTAURANT';

export type OrderStatus =
  | 'PENDING'
  | 'AWAITING_PHARMACY_CONFIRMATION'
  | 'AWAITING_PRESCRIPTION_VERIFICATION'
  | 'ACCEPTED'
  | 'PREPARING'
  | 'READY'
  | 'READY_FOR_COLLECTION'
  | 'READY_FOR_DISPATCH'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'REJECTED'
  | 'CANCELLED'
  | 'PAYMENT_FAILED'
  | 'REFUND_PENDING'
  | 'REFUNDED';

export type PaymentStatus = 'PENDING' | 'INITIALIZED' | 'PAID' | 'FAILED' | 'REFUNDED';

export type DeliveryStatus =
  | 'REQUESTED'
  | 'ASSIGNED'
  | 'PICKED_UP'
  | 'IN_TRANSIT'
  | 'DELIVERED'
  | 'ISSUE_REPORTED';

export type FulfilmentMethod = 'DELIVERY' | 'COLLECTION';

// ============================================================================
// Rider, Dispatch, Location & Emergency Types (Extension of Nítòsí)
// ============================================================================

export type RiderVerificationStatus =
  | 'NOT_SUBMITTED'
  | 'PENDING_REVIEW'
  | 'APPROVED'
  | 'REJECTED'
  | 'SUSPENDED';

export type RiderAvailabilityStatus = 'OFFLINE' | 'ONLINE' | 'ON_DELIVERY';

export type RiderOperationalState =
  | 'OFFLINE'
  | 'ONLINE_AVAILABLE'
  | 'OFFER_RECEIVED'
  | 'DELIVERY_ACCEPTED'
  | 'TRAVELLING_TO_PICKUP'
  | 'AT_PICKUP'
  | 'TRAVELLING_TO_CUSTOMER'
  | 'DELIVERY_COMPLETED';

export type VehicleType = 'MOTORCYCLE';

export type DeliveryOfferStatus =
  | 'PENDING'
  | 'ACCEPTED'
  | 'DECLINED'
  | 'EXPIRED'
  | 'CANCELLED';

export type DispatchSource = 'AUTO_WAVE' | 'MANUAL_ADMIN' | 'EMERGENCY_RESCUE' | 'RECOVERY_RETRY';

export type EmergencyIncidentType =
  | 'ACCIDENT'
  | 'MEDICAL'
  | 'VEHICLE_BREAKDOWN'
  | 'SECURITY_THREAT'
  | 'PHARMACY_URGENT_ISSUE';

export type EmergencySeverity = 'HIGH' | 'CRITICAL';

export type EmergencyIncidentStatus =
  | 'OPEN'
  | 'ACKNOWLEDGED'
  | 'RESCUE_DISPATCHED'
  | 'RESOLVED';

export interface RiderProfileRecord {
  id: string;
  userId: string;
  fullName: string;
  email: string;
  phone: string;
  residentialAddress: string;
  operatingArea: string;
  vehicleType: VehicleType;
  plateNumber: string;
  vehicleModel: string;
  emergencyContactName: string;
  emergencyContactPhone: string;
  verificationStatus: RiderVerificationStatus;
  availabilityStatus: RiderAvailabilityStatus;
  operationalState: RiderOperationalState;
  locationPermissionGranted: boolean;
  approvedAt: string | null;
  approvedBy: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  suspendedAt: string | null;
  suspensionReason: string | null;
  lastActiveAt: string | null;
  idleSinceAt: string | null;
  completedDeliveriesCount: number;
  declinedOffersCount: number;
  expiredOffersCount: number;
  isDemo?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RiderVerificationDocumentRecord {
  id: string;
  riderId: string;
  documentType: 'MOTORCYCLE_OWNERSHIP' | 'PROFILE_PHOTO';
  originalFilename: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  sizeBytes: number;
  storagePath: string;
  verificationStatus: RiderVerificationStatus;
  reviewedBy: string | null;
  reviewedAt: string | null;
  rejectionReason: string | null;
  createdAt: string;
}

export interface RiderLocationRecord {
  riderId: string;
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  headingDegrees: number | null;
  speedMps: number | null;
  recordedAt: string;
  receivedAt: string;
  activeDeliveryId: string | null;
  isStale?: boolean;
}

export interface RouteManeuverStep {
  instruction: string;
  streetName: string;
  distanceMeters: number;
  durationSeconds: number;
  latitude: number;
  longitude: number;
}

export interface RouteEstimate {
  provider: 'VALHALLA' | 'OSRM' | 'OSOGBO_FALLBACK';
  usedFallback: boolean;
  fallbackReason?: string;
  durationSeconds: number;
  distanceMeters: number;
  geometry: [number, number][]; // [lng, lat] GeoJSON LineString coordinates
  maneuvers: RouteManeuverStep[];
}

export interface DeliveryOfferRecord {
  id: string;
  orderId: string;
  orderNumber: string;
  orderCategory: OrderCategory;
  riderId: string;
  dispatchCycleId: string;
  dispatchWave: number;
  dispatchSource?: DispatchSource;
  dispatchedByAdminId?: string | null;
  status: DeliveryOfferStatus;
  pickupBusinessName: string;
  pickupBusinessArea: string;
  pickupAddress: string;
  pickupLat: number;
  pickupLng: number;
  dropoffArea: string;
  dropoffAddress: string;
  dropoffLat: number;
  dropoffLng: number;
  estimatedPickupSeconds: number;
  estimatedPickupDistanceMeters: number;
  estimatedEarningsKobo: number;
  isEmergencyRescue: boolean;
  rankingSummary: string;
  expiresAt: string;
  createdAt: string;
  respondedAt: string | null;
  acceptedAt: string | null;
  declinedAt: string | null;
}

export interface DispatchCandidateDebug {
  riderId: string;
  riderName: string;
  straightLineMeters: number;
  roadEtaSeconds: number;
  roadDistanceMeters: number;
  routingProvider: RouteEstimate['provider'];
  usedFallback: boolean;
  pickupEtaCost: number;
  workloadPenalty: number;
  reliabilityPenalty: number;
  recentOfferPenalty: number;
  idleTimeFairnessBonus: number;
  candidateScore: number;
  eligible: boolean;
  exclusionReason?: string;
}

export interface DispatchEligibilitySummary {
  eligible: boolean;
  statusLabel: string;
  primaryReason: string | null;
  reasons: string[];
  distanceFromOsogboMeters: number | null;
  outsideDefaultOsogboRadius: boolean;
  gpsFreshnessSeconds: number | null;
  testingModeApplied: boolean;
}

export interface DispatchRuntimeConfigSummary {
  defaultRadiusKm: number;
  maxRadiusKm: number;
  outOfTownTestingEnabled: boolean;
  testingModeActive: boolean;
}

export interface RealtimeServerDiagnostics {
  supabaseBroadcastConfigured: boolean;
  supabaseClientTokenConfigured: boolean;
  missingBroadcastVars: string[];
  missingClientTokenVars: string[];
  realtimeMessagesTableExists?: boolean;
  realtimeMessagesRlsEnabled?: boolean | null;
  realtimeSelectPolicyPresent?: boolean;
  realtimePolicyNames?: string[];
  rlsStatus?: 'READY' | 'POLICY_MISSING' | 'RLS_DISABLED' | 'NOT_APPLICABLE' | 'UNVERIFIED';
  remediationSql?: string | null;
}

export type TelemetrySource = 'SERVER_DISPATCH' | 'SERVER_HTTP' | 'REALTIME' | 'MOBILE_APP';
export type TelemetryLevel = 'info' | 'warn' | 'error';

export interface TelemetryLogRecord {
  id: string;
  source: TelemetrySource;
  level: TelemetryLevel;
  event: string;
  message: string;
  riderId: string | null;
  riderName: string | null;
  orderId: string | null;
  route: string | null;
  statusCode: number | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface FlowCheckStep {
  key: string;
  label: string;
  status: 'PASS' | 'WARN' | 'FAIL';
  detail: string;
}

export interface RiderDispatchInspectorSnapshot {
  inspectedAt: string;
  riderId: string;
  riderName: string;
  email: string;
  verificationStatus: string;
  availabilityStatus: string;
  operationalState: string;
  locationPermissionGranted: boolean;
  gpsFreshnessSeconds: number | null;
  latestLocation: RiderLocationRecord | null;
  dispatchEligibility: DispatchEligibilitySummary | null;
  pendingOffersCount: number;
  pendingOffers: DeliveryOfferRecord[];
  activeDelivery: RiderActiveDeliveryView | null;
  waitingEscalatedOrdersCount: number;
  realtimeDiagnostics: RealtimeServerDiagnostics;
  flowSteps: FlowCheckStep[];
}

export interface DispatchCycleRecord {
  id: string;
  orderId: string;
  orderNumber: string;
  businessName: string;
  orderCategory: OrderCategory;
  currentWave: number;
  currentRadiusMeters: number;
  status: 'SEARCHING' | 'ASSIGNED' | 'ESCALATED_TO_OPS' | 'CANCELLED' | 'EMERGENCY_RESCUE';
  isEmergencyRescue: boolean;
  startedAt: string;
  nextWaveAt: string | null;
  assignedRiderId: string | null;
  assignedAt: string | null;
  escalationReason: string | null;
  isDemo?: boolean;
  candidatesSnapshot: DispatchCandidateDebug[];
}

export type DispatchAttemptOutcome =
  | 'OFFERS_PERSISTED'
  | 'DUPLICATE_SKIPPED_EXISTING_OFFER'
  | 'ESCALATED_NO_ELIGIBLE_RIDERS';

export interface DispatchExecutionResult {
  dispatchAttemptId: string;
  orderId: string;
  orderNumber: string;
  outcome: DispatchAttemptOutcome;
  dispatched: boolean;
  offersCreatedCount: number;
  offersCreated: DeliveryOfferRecord[];
  activePendingOffersCount: number;
  dispatchSource: DispatchSource;
  realtimePublishedCount: number;
  realtimeFailedCount: number;
  warnings: string[];
  failureReason: string | null;
  cycle: DispatchCycleRecord;
}

export interface EmergencyIncidentRecord {
  id: string;
  riderId: string;
  riderName: string;
  riderPhone: string;
  deliveryId: string | null;
  orderId: string | null;
  orderNumber: string | null;
  incidentType: EmergencyIncidentType;
  severity: EmergencySeverity;
  status: EmergencyIncidentStatus;
  latitude: number;
  longitude: number;
  description: string;
  rescueDispatchTriggered: boolean;
  rescueOfferId: string | null;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  resolutionNote: string | null;
  isDemo?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RiderActiveDeliveryView {
  deliveryId: string;
  orderId: string;
  orderNumber: string;
  orderCategory: OrderCategory;
  orderStatus: OrderStatus;
  deliveryStatus: DeliveryStatus;
  stage: 'TO_PICKUP' | 'AT_PICKUP' | 'TO_CUSTOMER' | 'COMPLETED';
  businessId: string;
  businessName: string;
  businessPhone: string;
  businessArea: string;
  businessAddress: string;
  pickupLat: number;
  pickupLng: number;
  customerName: string;
  customerPhone: string;
  deliveryArea: string;
  deliveryAddress: string;
  deliveryInstructions: string;
  dropoffLat: number;
  dropoffLng: number;
  requiresPharmacistConfirmation: boolean;
  requiresPrescriptionValidation: boolean;
  prescriptionVerified: boolean;
  estimatedMinutes: number;
  estimatedEarningsKobo: number;
  isApproachingDestination: boolean;
  arrivedPickupAt: string | null;
  pickedUpAt: string | null;
  arrivedDropoffAt: string | null;
  completedAt: string | null;
  items: { id: string; itemName: string; quantity: number }[];
  routeToActiveTarget: RouteEstimate | null;
}

export interface AuthUser {
  id: string;
  email: string;
  fullName: string;
  phone: string;
  role: UserRole;
  organisationId: string | null;
  organisationName: string | null;
  defaultArea: string;
  savedAddress: string;
  notifySms: boolean;
  notifyEmail: boolean;
  emailVerified?: boolean;
}

export interface SignupVerificationPendingResponse {
  requiresEmailVerification: true;
  email: string;
  role: UserRole;
  expiresInSeconds: number;
  resendCooldownSeconds: number;
  message: string;
}

export interface BusinessHour {
  dayOfWeek: number;
  openTime: string;
  closeTime: string;
  isClosed: boolean;
}

export interface VerificationPhotoRecord {
  id: string;
  businessId: string;
  verificationId: string | null;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
}

export interface BusinessVerificationRecord {
  id: string;
  businessId: string;
  submittedBusinessName: string;
  submittedCategory: string;
  submittedAddress: string;
  submittedArea: string;
  submittedPhone: string;
  submittedLicenseRef: string;
  submittedPharmacistName: string;
  decisionStatus: VerificationStatus;
  reviewNote: string;
  reviewerId: string | null;
  reviewerEmail?: string | null;
  submittedAt: string | null;
  reviewedAt: string | null;
  photos: VerificationPhotoRecord[];
}

export interface BusinessSummary {
  id: string;
  organisationId: string;
  slug: string;
  name: string;
  type: BusinessType;
  categoryLabel: string;
  tagline: string;
  description: string;
  verificationStatus: VerificationStatus;
  pcnLicenseRef: string | null;
  superintendentPharmacist: string | null;
  area: string;
  address: string;
  landmark: string;
  latitude: number;
  longitude: number;
  phone: string;
  email: string;
  heroImageUrl: string;
  isFeatured: boolean;
  isDemo: boolean;
  hoursVerified: boolean;
  isOpenNow: boolean;
  hours: BusinessHour[];
  averageResponseMinutes: number | null;
  createdAt?: string;
}

export interface PaginatedBusinessesResponse {
  businesses: BusinessSummary[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface PharmacyProductItem {
  id: string;
  businessId: string;
  businessName: string;
  businessSlug: string;
  businessArea: string;
  businessVerificationStatus: VerificationStatus;
  name: string;
  brand: string;
  genericName: string;
  description: string;
  imageUrl: string | null;
  strengthOrPack: string;
  category: string;
  requiresPharmacistReview: boolean;
  requiresPrescription: boolean;
  regulatoryClassification: ProductRegulatoryClassification;
  listingStatus: ProductListingStatus;
  availabilityConfidence: AvailabilityConfidence;
  indicativePriceKobo: number | null;
  stockQuantity: number;
  lastConfirmedAt: string | null;
  notes: string | null;
}

export interface EnquiryResponseRecord {
  id: string;
  enquiryId: string;
  responderName: string;
  statusSet: EnquiryStatus;
  availabilityConfidence: AvailabilityConfidence;
  quotedPriceKobo: number | null;
  collectionReadyText: string | null;
  eligibleForLocalDelivery: boolean;
  pharmacistNote: string;
  createdAt: string;
}

export interface AvailabilityEnquiryRecord {
  id: string;
  referenceCode: string;
  customerId: string;
  customerName: string;
  customerPhone: string;
  businessId: string;
  businessName: string;
  businessSlug: string;
  businessPhone: string;
  businessArea: string;
  pharmacyProductId: string | null;
  requestedQuery: string;
  quantityRequested: number;
  customerNote: string;
  fulfilmentPreference: FulfilmentMethod;
  status: EnquiryStatus;
  expiresAt: string;
  respondedAt: string | null;
  createdAt: string;
  updatedAt: string;
  response: EnquiryResponseRecord | null;
}

export interface MenuItemRecord {
  id: string;
  businessId: string;
  menuCategory: string;
  name: string;
  description: string;
  priceKobo: number;
  prepTimeMinutes: number;
  isAvailable: boolean;
  dietaryNote: string | null;
  imageUrl: string | null;
}

export interface OrderItemRecord {
  id: string;
  menuItemId: string | null;
  pharmacyProductId: string | null;
  itemName: string;
  unitPriceKobo: number;
  quantity: number;
  lineTotalKobo: number;
}

export interface OrderStatusHistoryRecord {
  id: string;
  status: OrderStatus;
  note: string;
  actorName: string;
  createdAt: string;
}

export interface DeliveryRecord {
  id: string;
  riderId?: string | null;
  partnerName: string;
  partnerPhone: string;
  status: DeliveryStatus;
  estimatedMinutes: number;
  isApproachingDestination: boolean;
  proofNote: string | null;
  issueReport: string | null;
  updatedAt: string;
}

export interface OrderRecord {
  id: string;
  orderNumber: string;
  orderCategory: OrderCategory;
  orderChannel?: 'WEB' | 'USSD';
  customerId: string;
  customerName: string;
  customerPhone: string;
  businessId: string;
  businessName: string;
  businessSlug: string;
  businessPhone: string;
  businessArea: string;
  fulfilmentMethod: FulfilmentMethod;
  deliveryArea: string;
  deliveryAddress: string;
  deliveryInstructions: string;
  requiresPharmacistConfirmation: boolean;
  requiresPrescriptionValidation: boolean;
  prescriptionReference: string | null;
  prescriptionVerified: boolean;
  subtotalKobo: number;
  deliveryFeeKobo: number;
  serviceFeeKobo: number;
  totalKobo: number;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  paymentProvider: 'FLUTTERWAVE' | 'PAYSTACK';
  paymentReference: string;
  isDemo?: boolean;
  createdAt: string;
  updatedAt: string;
  items: OrderItemRecord[];
  history: OrderStatusHistoryRecord[];
  delivery: DeliveryRecord | null;
}

export interface UniversalSearchResults {
  query: string;
  pharmacyCheckoutEnabled?: boolean;
  pharmacies: BusinessSummary[];
  pharmacyProducts: PharmacyProductItem[];
  restaurants: BusinessSummary[];
  menuItems: (MenuItemRecord & {
    businessName: string;
    businessSlug: string;
    businessArea: string;
    businessVerificationStatus?: VerificationStatus;
  })[];
  localBusinesses: BusinessSummary[];
}

export interface NotificationRecord {
  id: string;
  title: string;
  message: string;
  category: 'ENQUIRY' | 'ORDER' | 'SYSTEM';
  isRead: boolean;
  createdAt: string;
}

export interface SupportTicketRecord {
  id: string;
  referenceCode: string;
  userId: string;
  userName: string;
  subject: string;
  category: 'ENQUIRY_ISSUE' | 'ORDER_DELIVERY' | 'VERIFICATION' | 'PAYMENT' | 'GENERAL';
  description: string;
  status: 'OPEN' | 'IN_PROGRESS' | 'RESOLVED';
  resolutionNote: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AuditLogRecord {
  id: string;
  actorId: string;
  actorEmail: string;
  actorRole: string;
  action: string;
  entityType: string;
  entityId: string;
  details: string;
  createdAt: string;
}

export type PurchaseIntentType = 'DIRECT_CHECKOUT' | 'CART_CHECKOUT' | 'PHARMACY_ENQUIRY';

export type SafeReturnRoute =
  | 'home'
  | 'search'
  | 'pharmacies'
  | 'restaurants'
  | 'business-detail'
  | 'account';

export interface PurchaseIntentItemInput {
  kind: 'MENU_ITEM' | 'PHARMACY_PRODUCT';
  id: string;
  name: string;
  subtitle?: string;
  unitPriceKobo: number;
  quantity: number;
  imageUrl?: string | null;
}

export interface PurchaseIntentPayload {
  businessId: string;
  businessName: string;
  businessSlug: string;
  businessType: BusinessType;
  fulfilmentMethod: FulfilmentMethod;
  deliveryArea?: string;
  deliveryAddress?: string;
  deliveryInstructions?: string;
  prescriptionReference?: string;
  paymentProvider?: 'FLUTTERWAVE' | 'PAYSTACK';
  items?: PurchaseIntentItemInput[];
  enquiry?: {
    pharmacyProductId?: string | null;
    requestedQuery: string;
    quantityRequested: number;
    customerNote: string;
    fulfilmentPreference: FulfilmentMethod;
  };
}

export interface RevalidatedIntentItem {
  kind: 'MENU_ITEM' | 'PHARMACY_PRODUCT';
  id: string;
  name: string;
  subtitle: string;
  imageUrl: string | null;
  requestedQuantity: number;
  validatedQuantity: number;
  previousUnitPriceKobo: number;
  liveUnitPriceKobo: number;
  available: boolean;
  maxStock: number;
  requiresPharmacistReview: boolean;
  requiresPrescription: boolean;
  warning: string | null;
}

export interface PurchaseIntentRecord {
  id: string;
  intentType: PurchaseIntentType;
  businessId: string;
  businessSlug: string;
  returnRoute: SafeReturnRoute;
  payload: PurchaseIntentPayload;
  expiresAt: string;
  consumedOrderId: string | null;
  createdAt: string;
}

export interface PurchaseIntentRevalidationResult {
  intent: PurchaseIntentRecord;
  validForCheckout: boolean;
  expired: boolean;
  alreadyCompletedOrder: OrderRecord | null;
  warnings: string[];
  revalidatedItems: RevalidatedIntentItem[];
  totals: {
    subtotalKobo: number;
    deliveryFeeKobo: number;
    serviceFeeKobo: number;
    totalKobo: number;
  } | null;
}

export interface GoogleOAuthStatus {
  configured: boolean;
  callbackPath?: string;
  redirectUri?: string;
  missing?: string[];
  warnings?: string[];
}
