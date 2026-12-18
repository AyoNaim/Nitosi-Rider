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

export type EmergencyIncidentType =
  | 'ACCIDENT'
  | 'MEDICAL'
  | 'VEHICLE_BREAKDOWN'
  | 'SECURITY_THREAT'
  | 'PHARMACY_URGENT_ISSUE';

export interface RiderProfile {
  id: string;
  userId: string;
  fullName: string;
  email: string;
  phone: string;
  residentialAddress: string;
  operatingArea: string;
  vehicleType: 'MOTORCYCLE';
  plateNumber: string;
  vehicleModel: string;
  emergencyContactName: string;
  emergencyContactPhone: string;
  verificationStatus: RiderVerificationStatus;
  availabilityStatus: RiderAvailabilityStatus;
  operationalState: RiderOperationalState;
  locationPermissionGranted: boolean;
  rejectionReason: string | null;
  suspensionReason: string | null;
  completedDeliveriesCount: number;
}

export interface RiderDocument {
  id: string;
  riderId: string;
  documentType: 'MOTORCYCLE_OWNERSHIP' | 'PROFILE_PHOTO';
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  verificationStatus: RiderVerificationStatus;
  rejectionReason: string | null;
  createdAt: string;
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
  geometry: [number, number][];
  maneuvers: RouteManeuverStep[];
}

export interface DeliveryOffer {
  id: string;
  orderId: string;
  orderNumber: string;
  orderCategory: 'PHARMACY' | 'RESTAURANT';
  riderId: string;
  dispatchWave: number;
  dispatchSource?: 'AUTO_WAVE' | 'MANUAL_ADMIN' | 'EMERGENCY_RESCUE' | 'RECOVERY_RETRY';
  status: 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'EXPIRED' | 'CANCELLED';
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
}

export interface ActiveDelivery {
  deliveryId: string;
  orderId: string;
  orderNumber: string;
  orderCategory: 'PHARMACY' | 'RESTAURANT';
  orderStatus: string;
  deliveryStatus: string;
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
  estimatedMinutes: number;
  estimatedEarningsKobo: number;
  arrivedPickupAt: string | null;
  pickedUpAt: string | null;
  arrivedDropoffAt: string | null;
  items: { id: string; itemName: string; quantity: number }[];
  routeToActiveTarget: RouteEstimate | null;
}

export interface RiderDeliveryHistoryItem {
  deliveryId: string;
  orderId: string;
  orderNumber: string;
  orderCategory: string;
  businessName: string;
  deliveryArea: string;
  deliveryAddress: string;
  status: string;
  earningsKobo: number;
  completedAt: string | null;
}

export type RealtimeConnectionState =
  | 'DISCONNECTED'
  | 'CONNECTING'
  | 'CONNECTED'
  | 'RECONNECTING'
  | 'AUTHENTICATION_FAILED'
  | 'CONNECTION_ERROR';

export interface RiderRealtimeTokenResponse {
  mode: 'supabase' | 'ws';
  channel: string;
  expiresInSeconds: number;
  supabaseUrl?: string;
  supabaseAnonKey?: string;
  accessToken?: string;
  rlsStatus?: 'READY' | 'POLICY_MISSING' | 'RLS_DISABLED' | 'NOT_APPLICABLE' | 'UNVERIFIED';
}

export interface SignupVerificationPendingResponse {
  requiresEmailVerification: true;
  email: string;
  role: string;
  expiresInSeconds: number;
  resendCooldownSeconds: number;
  message: string;
}

