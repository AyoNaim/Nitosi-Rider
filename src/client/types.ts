import type {
  DispatchEligibilitySummary,
  DispatchRuntimeConfigSummary,
  DispatchSource,
  FlowCheckStep,
  RealtimeServerDiagnostics,
  RiderDispatchInspectorSnapshot,
  TelemetryLevel,
  TelemetryLogRecord,
  TelemetrySource,
} from '../shared/types';

export type {
  DispatchRuntimeConfigSummary,
  DispatchSource,
  FlowCheckStep,
  RiderDispatchInspectorSnapshot,
  TelemetryLevel,
  TelemetryLogRecord,
  TelemetrySource,
};

export interface OpsRiderLocation {
  riderId: string;
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  headingDegrees: number | null;
  speedMps: number | null;
  recordedAt: string;
  receivedAt: string;
  activeDeliveryId: string | null;
  isStale: boolean;
}

export interface OpsRiderDoc {
  id: string;
  riderId: string;
  documentType: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  verificationStatus: string;
  rejectionReason: string | null;
  createdAt: string;
}

export interface OpsActiveDeliverySummary {
  deliveryId: string;
  orderId: string;
  orderNumber: string;
  deliveryStatus: string;
  estimatedMinutes: number;
  businessName: string;
  pickupLat: number;
  pickupLng: number;
  deliveryArea: string;
  deliveryAddress: string;
  dropoffLat: number;
  dropoffLng: number;
}

export interface OpsRider {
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
  verificationStatus: 'NOT_SUBMITTED' | 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';
  availabilityStatus: 'OFFLINE' | 'ONLINE' | 'ON_DELIVERY';
  operationalState: string;
  locationPermissionGranted: boolean;
  rejectionReason: string | null;
  suspensionReason: string | null;
  completedDeliveriesCount: number;
  isDemo?: boolean;
  latestLocation: OpsRiderLocation | null;
  documents: OpsRiderDoc[];
  activeDelivery: OpsActiveDeliverySummary | null;
  dispatchEligibility?: DispatchEligibilitySummary;
}

export interface OpsCandidateSnapshot {
  riderId: string;
  riderName: string;
  straightLineMeters: number;
  roadEtaSeconds: number;
  roadDistanceMeters: number;
  routingProvider: string;
  usedFallback: boolean;
  pickupEtaCost: number;
  workloadPenalty: number;
  reliabilityPenalty: number;
  recentOfferPenalty: number;
  idleTimeFairnessBonus: number;
  candidateScore: number;
  eligible: boolean;
  excludedReason?: string;
  exclusionReason?: string;
}

export interface OpsDispatchOffer {
  id: string;
  riderId: string;
  riderName: string;
  dispatchWave: number;
  dispatchSource?: DispatchSource;
  dispatchedByAdminId?: string | null;
  status: string;
  estimatedPickupSeconds: number;
  estimatedPickupDistanceMeters: number;
  estimatedEarningsKobo: number;
  isEmergencyRescue: boolean;
  rankingSummary: string;
  expiresAt: string;
  createdAt: string;
}

export interface OpsDispatchCycle {
  id: string;
  orderId: string;
  orderNumber: string;
  orderCategory: string;
  businessName: string;
  pickupLat: number;
  pickupLng: number;
  deliveryArea: string;
  deliveryAddress: string;
  dropoffLat: number;
  dropoffLng: number;
  currentWave: number;
  currentRadiusMeters: number;
  status: string;
  isEmergencyRescue: boolean;
  startedAt: string;
  nextWaveAt: string | null;
  assignedRiderId: string | null;
  assignedAt: string | null;
  escalationReason: string | null;
  isDemo?: boolean;
  candidatesSnapshot: OpsCandidateSnapshot[];
  offers: OpsDispatchOffer[];
}

export interface OpsEmergencyIncident {
  id: string;
  riderId: string;
  riderName: string;
  riderPhone: string;
  deliveryId: string | null;
  orderId: string | null;
  orderNumber: string | null;
  incidentType: string;
  severity: string;
  status: 'OPEN' | 'RESCUE_DISPATCHED' | 'ACKNOWLEDGED' | 'RESOLVED';
  latitude: number;
  longitude: number;
  description: string;
  rescueDispatchTriggered: boolean;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  resolutionNote: string | null;
  isDemo?: boolean;
  createdAt: string;
}

export interface OpsAuditEvent {
  id: string;
  orderId: string;
  orderNumber: string | null;
  eventType: string;
  dispatchWave: number | null;
  riderId: string | null;
  riderName: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface OpsBusiness {
  id: string;
  name: string;
  type: string;
  area: string;
  address: string;
  latitude: number;
  longitude: number;
  phone: string;
  isDemo?: boolean;
}

export interface OpsOrderRow {
  id: string;
  orderNumber: string;
  orderCategory: string;
  status: string;
  paymentStatus: string;
  businessName: string;
  businessArea: string;
  deliveryArea: string;
  deliveryAddress: string;
  requiresPrescriptionValidation: boolean;
  prescriptionVerified: boolean;
  deliveryId: string | null;
  riderId: string | null;
  deliveryStatus: string | null;
  cycleStatus?: string | null;
  pendingOffersCount?: number;
  activeOfferRiderNames?: string[];
  isDemo?: boolean;
}

export interface OpsDispatchOverview {
  postGisEnabled: boolean;
  demoDataEnabled?: boolean;
  dispatchConfig?: DispatchRuntimeConfigSummary;
  realtimeDiagnostics?: RealtimeServerDiagnostics;
  routingProvider: 'VALHALLA' | 'OSRM' | 'OSOGBO_FALLBACK';
  riders: OpsRider[];
  cycles: OpsDispatchCycle[];
  emergencies: OpsEmergencyIncident[];
  auditEvents: OpsAuditEvent[];
  businesses: OpsBusiness[];
  orders: OpsOrderRow[];
}
