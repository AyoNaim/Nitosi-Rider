import type { RiderProfile } from '../types';

export interface RiderProfileFormValues {
  fullName: string;
  phone: string;
  residentialAddress: string;
  operatingArea: string;
  plateNumber: string;
  vehicleModel: string;
  emergencyContactName: string;
  emergencyContactPhone: string;
}

export type RiderProfileFieldName = keyof RiderProfileFormValues;
export type RiderProfileFieldErrors = Partial<Record<RiderProfileFieldName, string>>;

export interface RiderProfileUpdatePayload {
  fullName?: string;
  phone?: string;
  residentialAddress?: string;
  operatingArea?: string;
  plateNumber?: string;
  vehicleModel?: string;
  emergencyContactName?: string;
  emergencyContactPhone?: string;
}

export const OSOGBO_SERVICE_AREA_META: Record<string, string> = {
  'Oke-Fia': 'Government House, Old Garage & central junction',
  Olaiya: 'Commercial hub, Alekuwodo link & Stadium corridor',
  'Oja Oba': 'Central market, Station Road & Palace axis',
  Alekuwodo: 'Station Road west, Fagbewesa & Abere link',
  'Dada Estate': 'Okefia north, Testing Ground & Estate roads',
  'Ring Road / Lameco': 'Lameco roundabout, Gbongan Road & Oke-Baale',
  Osunjela: 'Ilesa road corridor, Ataoja Estate & east axis',
};

const VALID_AREAS = new Set(Object.keys(OSOGBO_SERVICE_AREA_META));

function collapseSpaces(val: string): string {
  return val.trim().replace(/\s+/g, ' ');
}

function isValidPhone(val: string): boolean {
  const normalized = collapseSpaces(val);
  const digits = normalized.replace(/[^\d]/g, '');
  return normalized.length <= 24 && digits.length >= 10 && digits.length <= 15;
}

export function riderToProfileFormValues(rider: RiderProfile): RiderProfileFormValues {
  return {
    fullName: rider.fullName || '',
    phone: rider.phone || '',
    residentialAddress: rider.residentialAddress || '',
    operatingArea: rider.operatingArea || 'Oke-Fia',
    plateNumber: rider.plateNumber || '',
    vehicleModel: rider.vehicleModel || 'Motorcycle',
    emergencyContactName: rider.emergencyContactName || '',
    emergencyContactPhone: rider.emergencyContactPhone || '',
  };
}

export function hasVehicleDetailsChanged(values: RiderProfileFormValues, current: RiderProfile): boolean {
  const nextPlate = values.plateNumber.trim().toUpperCase();
  const currentPlate = (current.plateNumber || '').trim().toUpperCase();
  const nextModel = collapseSpaces(values.vehicleModel);
  const currentModel = collapseSpaces(current.vehicleModel || '');

  const plateChanged = nextPlate.length > 0 && nextPlate !== currentPlate;
  const modelChanged = nextModel !== currentModel;
  return plateChanged || modelChanged;
}

export function hasProfileFormChanges(values: RiderProfileFormValues, current: RiderProfile): boolean {
  return (
    collapseSpaces(values.fullName) !== collapseSpaces(current.fullName || '') ||
    collapseSpaces(values.phone) !== collapseSpaces(current.phone || '') ||
    collapseSpaces(values.residentialAddress) !== collapseSpaces(current.residentialAddress || '') ||
    values.operatingArea.trim() !== (current.operatingArea || 'Oke-Fia').trim() ||
    values.plateNumber.trim().toUpperCase() !== (current.plateNumber || '').trim().toUpperCase() ||
    collapseSpaces(values.vehicleModel) !== collapseSpaces(current.vehicleModel || 'Motorcycle') ||
    collapseSpaces(values.emergencyContactName) !== collapseSpaces(current.emergencyContactName || '') ||
    collapseSpaces(values.emergencyContactPhone) !== collapseSpaces(current.emergencyContactPhone || '')
  );
}

export function validateRiderProfileForm(
  values: RiderProfileFormValues,
  current: RiderProfile,
): {
  valid: boolean;
  fieldErrors: RiderProfileFieldErrors;
  patch: RiderProfileUpdatePayload;
} {
  const fieldErrors: RiderProfileFieldErrors = {};

  const fullName = collapseSpaces(values.fullName);
  const phone = collapseSpaces(values.phone);
  const residentialAddress = collapseSpaces(values.residentialAddress);
  const operatingArea = values.operatingArea.trim();
  const plateNumber = values.plateNumber.trim().toUpperCase();
  const vehicleModel = collapseSpaces(values.vehicleModel);
  const emergencyContactName = collapseSpaces(values.emergencyContactName);
  const emergencyContactPhone = collapseSpaces(values.emergencyContactPhone);

  if (fullName.length < 2) {
    fieldErrors.fullName = 'Enter your full legal name (at least 2 characters).';
  } else if (fullName.length > 100) {
    fieldErrors.fullName = 'Full name must be 100 characters or fewer.';
  }

  if (!isValidPhone(phone)) {
    fieldErrors.phone = 'Enter a valid Nigerian phone number (10–15 digits).';
  }

  if (!VALID_AREAS.has(operatingArea)) {
    fieldErrors.operatingArea = 'Select a valid Osogbo operating area.';
  }

  if (vehicleModel.length < 2) {
    fieldErrors.vehicleModel = 'Enter your motorcycle model (at least 2 characters).';
  } else if (vehicleModel.length > 80) {
    fieldErrors.vehicleModel = 'Motorcycle model must be 80 characters or fewer.';
  }

  if (residentialAddress.length > 0) {
    if (residentialAddress.length < 5) {
      fieldErrors.residentialAddress = 'Residential address must be at least 5 characters.';
    } else if (residentialAddress.length > 240) {
      fieldErrors.residentialAddress = 'Residential address must be 240 characters or fewer.';
    }
  }

  if (plateNumber.length > 0) {
    if (plateNumber.length < 4) {
      fieldErrors.plateNumber = 'Plate number must be at least 4 characters (or leave blank).';
    } else if (plateNumber.length > 24) {
      fieldErrors.plateNumber = 'Plate number must be 24 characters or fewer.';
    }
  }

  if (emergencyContactName.length > 0) {
    if (emergencyContactName.length < 2) {
      fieldErrors.emergencyContactName = 'Emergency contact name must be at least 2 characters.';
    } else if (emergencyContactName.length > 100) {
      fieldErrors.emergencyContactName = 'Emergency contact name must be 100 characters or fewer.';
    }
  }

  if (emergencyContactPhone.length > 0 && !isValidPhone(emergencyContactPhone)) {
    fieldErrors.emergencyContactPhone = 'Enter a valid 10–15 digit emergency contact number.';
  }

  const patch: RiderProfileUpdatePayload = {};
  if (fullName !== collapseSpaces(current.fullName || '')) {
    patch.fullName = fullName;
  }
  if (phone !== collapseSpaces(current.phone || '')) {
    patch.phone = phone;
  }
  if (operatingArea !== (current.operatingArea || '').trim()) {
    patch.operatingArea = operatingArea;
  }
  if (vehicleModel !== collapseSpaces(current.vehicleModel || '')) {
    patch.vehicleModel = vehicleModel;
  }
  if (residentialAddress.length > 0 && residentialAddress !== collapseSpaces(current.residentialAddress || '')) {
    patch.residentialAddress = residentialAddress;
  }
  if (plateNumber.length > 0 && plateNumber !== (current.plateNumber || '').trim().toUpperCase()) {
    patch.plateNumber = plateNumber;
  }
  if (emergencyContactName.length > 0 && emergencyContactName !== collapseSpaces(current.emergencyContactName || '')) {
    patch.emergencyContactName = emergencyContactName;
  }
  if (emergencyContactPhone.length > 0 && emergencyContactPhone !== collapseSpaces(current.emergencyContactPhone || '')) {
    patch.emergencyContactPhone = emergencyContactPhone;
  }

  return {
    valid: Object.keys(fieldErrors).length === 0,
    fieldErrors,
    patch,
  };
}
