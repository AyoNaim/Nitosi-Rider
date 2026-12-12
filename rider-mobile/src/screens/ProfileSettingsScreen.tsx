import React, { useEffect, useState } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  AlertCircle,
  Camera,
  Check,
  ChevronDown,
  MapPin,
  RefreshCw,
  Terminal,
  X,
} from 'lucide-react-native';
import {
  NITOSI_COLORS,
  NITOSI_RADII,
  NITOSI_SHADOWS,
  NITOSI_SPACING,
  NITOSI_TYPOGRAPHY,
  OSOGBO_AREAS,
} from '../theme/tokens';
import { SHOW_DEVELOPER_TOOLS } from '../config/env';
import { ApiRequestError, riderApi } from '../lib/api';
import {
  hasVehicleDetailsChanged,
  OSOGBO_SERVICE_AREA_META,
  riderToProfileFormValues,
  validateRiderProfileForm,
  type RiderProfileFieldErrors,
  type RiderProfileFieldName,
  type RiderProfileFormValues,
} from '../lib/profileValidation';
import { getMobileRuntimeSnapshot } from '../lib/diagnostics';
import { useNotify } from '../notifications';
import { FormField } from '../components/FormField';
import { ActionButton, HairlineSurface, ScreenHeader, SectionHeader } from '../components/ui';
import type { RiderProfile } from '../types';

interface ProfileSettingsScreenProps {
  rider: RiderProfile;
  onBack: () => void;
  onUpdated: () => Promise<void>;
  onUpdatePhoto: () => void;
  onOpenDevTools: () => void;
  onCheckOtaUpdate?: () => Promise<{ status: string; message: string }>;
  onLogout: () => Promise<void>;
}

const VERIFICATION_META: Record<
  RiderProfile['verificationStatus'],
  { label: string; bg: string; ink: string; dot: string }
> = {
  APPROVED: {
    label: 'Approved',
    bg: NITOSI_COLORS.sageBg,
    ink: NITOSI_COLORS.sageDark,
    dot: NITOSI_COLORS.sageDark,
  },
  PENDING_REVIEW: {
    label: 'Pending Review',
    bg: NITOSI_COLORS.amberBg,
    ink: NITOSI_COLORS.amberDark,
    dot: NITOSI_COLORS.amber,
  },
  NOT_SUBMITTED: {
    label: 'Incomplete',
    bg: NITOSI_COLORS.boneElevated,
    ink: NITOSI_COLORS.charcoal,
    dot: NITOSI_COLORS.muted,
  },
  REJECTED: {
    label: 'Rejected',
    bg: NITOSI_COLORS.redBg,
    ink: NITOSI_COLORS.red,
    dot: NITOSI_COLORS.red,
  },
  SUSPENDED: {
    label: 'Suspended',
    bg: NITOSI_COLORS.redBg,
    ink: NITOSI_COLORS.red,
    dot: NITOSI_COLORS.red,
  },
};

function getInitials(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return 'NR';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function ProfileSettingsScreen({
  rider,
  onBack,
  onUpdated,
  onUpdatePhoto,
  onOpenDevTools,
  onCheckOtaUpdate,
  onLogout,
}: ProfileSettingsScreenProps) {
  const notify = useNotify();
  const runtime = getMobileRuntimeSnapshot();

  const [form, setForm] = useState<RiderProfileFormValues>(() => riderToProfileFormValues(rider));
  const [fieldErrors, setFieldErrors] = useState<RiderProfileFieldErrors>({});
  const [saving, setSaving] = useState(false);
  const [checkingOta, setCheckingOta] = useState(false);
  const [areaPickerOpen, setAreaPickerOpen] = useState(false);

  // Sync local form state whenever authoritative rider profile updates from server
  useEffect(() => {
    setForm(riderToProfileFormValues(rider));
    setFieldErrors({});
  }, [
    rider.id,
    rider.fullName,
    rider.phone,
    rider.residentialAddress,
    rider.operatingArea,
    rider.plateNumber,
    rider.vehicleModel,
    rider.emergencyContactName,
    rider.emergencyContactPhone,
  ]);

  const updateField = (key: RiderProfileFieldName, value: string) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setFieldErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const vehicleChanged = hasVehicleDetailsChanged(form, rider);
  const verificationBadge = VERIFICATION_META[rider.verificationStatus];

  const handleSave = async () => {
    if (saving) return;
    notify.dismissByKey('profile-save-error');
    notify.dismissByKey('profile-validation');

    const validation = validateRiderProfileForm(form, rider);
    if (!validation.valid) {
      setFieldErrors(validation.fieldErrors);
      const firstError = Object.values(validation.fieldErrors)[0] || 'Check highlighted fields.';
      notify.warning(firstError, {
        title: 'Review profile details',
        dedupeKey: 'profile-validation',
      });
      return;
    }

    setFieldErrors({});

    // Even if no fields changed, sending verified required fields confirms cleanly without touching optional blanks
    const payload =
      Object.keys(validation.patch).length > 0
        ? validation.patch
        : {
            phone: form.phone.trim().replace(/\s+/g, ' '),
            operatingArea: form.operatingArea,
            vehicleModel: form.vehicleModel.trim().replace(/\s+/g, ' '),
          };

    setSaving(true);
    try {
      await riderApi.updateProfile(payload);
      await onUpdated();
      notify.success(
        vehicleChanged && rider.verificationStatus === 'APPROVED'
          ? 'Vehicle details updated — verification moved to Pending Review.'
          : 'Profile updated successfully.',
        {
          dedupeKey: 'profile-save',
          haptic: true,
        },
      );
    } catch (err) {
      if (err instanceof ApiRequestError && err.fieldErrors) {
        const mapped: RiderProfileFieldErrors = {};
        for (const [path, message] of Object.entries(err.fieldErrors)) {
          mapped[path as RiderProfileFieldName] = message;
        }
        setFieldErrors(mapped);
      }

      const msg = err instanceof Error ? err.message : 'Unable to save rider profile.';
      notify.error(msg, {
        title: 'Unable to update profile',
        dedupeKey: 'profile-save-error',
        haptic: true,
        action: {
          label: 'Retry',
          onPress: () => {
            handleSave().catch(() => {});
          },
        },
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView
        style={styles.root}
        contentContainerStyle={styles.container}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <ScreenHeader
          backLabel="Back to Dispatch Map"
          onBack={onBack}
          title="Rider Profile & Vehicle"
        />

        {/* Rider Identity Summary */}
        <HairlineSurface style={styles.identityCard}>
          <View style={styles.identityRow}>
            <View style={styles.avatarCircle}>
              <Text style={styles.avatarInitials}>{getInitials(rider.fullName)}</Text>
            </View>
            <View style={styles.identityTextCol}>
              <Text style={NITOSI_TYPOGRAPHY.cardTitle} numberOfLines={1}>
                {rider.fullName}
              </Text>
              <Text style={NITOSI_TYPOGRAPHY.helper} numberOfLines={1}>
                {rider.email}
              </Text>
              <View style={styles.identityMetaRow}>
                <View style={[styles.statusBadge, { backgroundColor: verificationBadge.bg }]}>
                  <View style={[styles.statusDot, { backgroundColor: verificationBadge.dot }]} />
                  <Text style={[styles.statusBadgeText, { color: verificationBadge.ink }]}>
                    {verificationBadge.label}
                  </Text>
                </View>
                <Text style={styles.tripsCaption}>
                  {rider.completedDeliveriesCount} completed trip
                  {rider.completedDeliveriesCount === 1 ? '' : 's'}
                </Text>
              </View>
            </View>
          </View>
        </HairlineSurface>

        {/* Section 1: Identity, Contact & Operating Area */}
        <View style={styles.sectionBlock}>
          <SectionHeader
            title="Contact & Service Zone"
            description="Used for dispatch matching and customer delivery updates."
          />

          <HairlineSurface>
            <FormField
              label="Full Legal Name"
              value={form.fullName}
              onChangeText={(val) => updateField('fullName', val)}
              error={fieldErrors.fullName}
              placeholder="e.g. Ayo Mide"
              autoCapitalize="words"
            />

            <FormField
              label="Phone Number"
              value={form.phone}
              onChangeText={(val) => updateField('phone', val)}
              error={fieldErrors.phone}
              keyboardType="phone-pad"
              placeholder="e.g. 09032139771"
              helperText="10–15 digit Nigerian mobile number"
            />

            {/* Osogbo Operating Area Selector Field */}
            <View style={styles.selectorWrapper}>
              <Text style={styles.fieldLabel}>Operating Area in Osogbo</Text>
              <TouchableOpacity
                activeOpacity={0.8}
                onPress={() => setAreaPickerOpen(true)}
                style={[
                  styles.selectorField,
                  Boolean(fieldErrors.operatingArea) && styles.selectorFieldError,
                ]}
                accessibilityRole="button"
                accessibilityLabel={`Operating Area in Osogbo: ${form.operatingArea}. Tap to change.`}
              >
                <View style={styles.selectorLeft}>
                  <View style={styles.selectorIconBox}>
                    <MapPin size={17} color={NITOSI_COLORS.terracottaDark} strokeWidth={2.2} />
                  </View>
                  <View style={styles.selectorTextCol}>
                    <Text style={styles.selectorValue}>{form.operatingArea}</Text>
                    <Text style={styles.selectorSubtitle} numberOfLines={1}>
                      {OSOGBO_SERVICE_AREA_META[form.operatingArea] || 'Osogbo dispatch zone'}
                    </Text>
                  </View>
                </View>
                <ChevronDown size={18} color={NITOSI_COLORS.charcoal} strokeWidth={2.2} />
              </TouchableOpacity>
              {fieldErrors.operatingArea ? (
                <Text style={styles.fieldErrorText}>{fieldErrors.operatingArea}</Text>
              ) : null}
            </View>

            <FormField
              label="Residential Address (Optional)"
              value={form.residentialAddress}
              onChangeText={(val) => updateField('residentialAddress', val)}
              error={fieldErrors.residentialAddress}
              placeholder="Street or estate in Osogbo"
              helperText="Optional — minimum 5 characters if provided"
              style={{ marginBottom: 0 }}
            />
          </HairlineSurface>
        </View>

        {/* Section 2: Motorcycle & Verification */}
        <View style={styles.sectionBlock}>
          <SectionHeader
            title="Motorcycle & Plate"
            description="Verify bike details match your uploaded ownership photograph."
          />

          <HairlineSurface>
            <FormField
              label="Motorcycle Model"
              value={form.vehicleModel}
              onChangeText={(val) => updateField('vehicleModel', val)}
              error={fieldErrors.vehicleModel}
              placeholder="e.g. Bajaj Boxer BM150"
            />

            <FormField
              label="Motorcycle Plate Number (Optional)"
              value={form.plateNumber}
              onChangeText={(val) => updateField('plateNumber', val.toUpperCase())}
              error={fieldErrors.plateNumber}
              autoCapitalize="characters"
              placeholder="e.g. OSG-441-QA"
              helperText="Leave blank if pending registration, or enter 4–24 characters"
            />

            {vehicleChanged && rider.verificationStatus === 'APPROVED' ? (
              <View style={styles.warnBox}>
                <AlertCircle size={16} color={NITOSI_COLORS.amberDark} strokeWidth={2.2} />
                <Text style={styles.warnText}>
                  Updating your motorcycle model or plate number returns your account to Pending Review until operations approves the change.
                </Text>
              </View>
            ) : null}

            <ActionButton
              label="Replace Motorcycle Photo"
              onPress={onUpdatePhoto}
              variant="secondary"
              size="sm"
              leftIcon={<Camera size={16} color={NITOSI_COLORS.obsidian} strokeWidth={2.1} />}
            />
            <Text style={styles.photoHint}>
              Uploading a new ownership photo triggers reapproval.
            </Text>
          </HairlineSurface>
        </View>

        {/* Section 3: Emergency Contact */}
        <View style={styles.sectionBlock}>
          <SectionHeader
            title="Emergency Contact (Optional)"
            description="Reached only if an active SOS incident requires backup."
          />

          <HairlineSurface>
            <FormField
              label="Emergency Contact Name"
              value={form.emergencyContactName}
              onChangeText={(val) => updateField('emergencyContactName', val)}
              error={fieldErrors.emergencyContactName}
              placeholder="Next of kin or trusted contact"
              autoCapitalize="words"
            />

            <FormField
              label="Emergency Contact Phone"
              value={form.emergencyContactPhone}
              onChangeText={(val) => updateField('emergencyContactPhone', val)}
              error={fieldErrors.emergencyContactPhone}
              keyboardType="phone-pad"
              placeholder="e.g. 08035550199"
            />
          </HairlineSurface>
        </View>

        {/* Primary Save Action */}
        <View style={styles.saveBar}>
          <ActionButton
            label="Save Profile Changes"
            onPress={handleSave}
            variant="primary"
            loading={saving}
            disabled={saving}
          />
        </View>

        {/* Developer Utilities (Strictly Hidden Unless EXPO_PUBLIC_SHOW_DEV_TOOLS === 'true') */}
        {SHOW_DEVELOPER_TOOLS ? (
          <View style={styles.sectionBlock}>
            <SectionHeader
              title="Developer Utilities"
              description="Internal build diagnostics and OTA tools."
            />

            <HairlineSurface style={styles.devCard}>
              {onCheckOtaUpdate ? (
                <ActionButton
                  label={
                    checkingOta
                      ? 'Checking for App Updates…'
                      : `Check App Updates (${runtime.updateChannel ?? 'local'} · ${runtime.isEmbeddedLaunch === false ? 'OTA' : 'APK'})`
                  }
                  onPress={() => {
                    setCheckingOta(true);
                    onCheckOtaUpdate()
                      .catch(() => {})
                      .finally(() => setCheckingOta(false));
                  }}
                  variant="secondary"
                  size="sm"
                  loading={checkingOta}
                  leftIcon={<RefreshCw size={15} color={NITOSI_COLORS.obsidian} />}
                />
              ) : null}

              <ActionButton
                label="Open Rider DevTools"
                onPress={onOpenDevTools}
                variant="secondary"
                size="sm"
                leftIcon={<Terminal size={15} color={NITOSI_COLORS.obsidian} />}
              />
            </HairlineSurface>
          </View>
        ) : null}

        {/* Account Exit */}
        <View style={styles.logoutSection}>
          <ActionButton
            label="Sign Out of Nítòsí Rider"
            onPress={() => {
              onLogout().catch(() => {});
            }}
            variant="danger"
          />
        </View>
      </ScrollView>

      {/* Osogbo Service Area Bottom-Sheet Selector */}
      <Modal
        visible={areaPickerOpen}
        transparent
        animationType="slide"
        statusBarTranslucent
        onRequestClose={() => setAreaPickerOpen(false)}
      >
        <View style={styles.modalBackdrop}>
          <TouchableOpacity
            style={styles.modalScrimTap}
            activeOpacity={1}
            onPress={() => setAreaPickerOpen(false)}
          />
          <View style={[styles.areaSheet, NITOSI_SHADOWS.sheet]}>
            <View style={styles.sheetHandle} />
            <View style={styles.sheetHeaderRow}>
              <View style={{ flex: 1 }}>
                <Text style={NITOSI_TYPOGRAPHY.eyebrow}>OSOGBO SERVICE AREA</Text>
                <Text style={NITOSI_TYPOGRAPHY.titleSection}>Select Primary Operating Zone</Text>
              </View>
              <TouchableOpacity
                onPress={() => setAreaPickerOpen(false)}
                style={styles.modalCloseBtn}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                accessibilityRole="button"
                accessibilityLabel="Close area selector"
              >
                <X size={20} color={NITOSI_COLORS.obsidian} />
              </TouchableOpacity>
            </View>

            <ScrollView bounces={false} showsVerticalScrollIndicator={false}>
              {OSOGBO_AREAS.map((area, index) => {
                const selected = form.operatingArea === area;
                const isLast = index === OSOGBO_AREAS.length - 1;
                return (
                  <TouchableOpacity
                    key={area}
                    activeOpacity={0.78}
                    onPress={() => {
                      updateField('operatingArea', area);
                      setAreaPickerOpen(false);
                    }}
                    style={[
                      styles.areaOptionRow,
                      selected && styles.areaOptionRowSelected,
                      isLast && styles.areaOptionRowLast,
                    ]}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    accessibilityLabel={area}
                  >
                    <View style={styles.areaOptionTextCol}>
                      <Text
                        style={[
                          styles.areaOptionTitle,
                          selected && styles.areaOptionTitleSelected,
                        ]}
                      >
                        {area}
                      </Text>
                      <Text style={styles.areaOptionDesc} numberOfLines={1}>
                        {OSOGBO_SERVICE_AREA_META[area] || 'Osogbo dispatch zone'}
                      </Text>
                    </View>
                    {selected ? (
                      <View style={styles.selectedCheck}>
                        <Check size={15} color={NITOSI_COLORS.white} strokeWidth={2.5} />
                      </View>
                    ) : null}
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: NITOSI_COLORS.bone,
  },
  container: {
    padding: NITOSI_SPACING.xl,
    paddingBottom: 42,
  },
  identityCard: {
    marginBottom: NITOSI_SPACING.xl,
  },
  identityRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  avatarCircle: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: NITOSI_COLORS.obsidian,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarInitials: {
    fontSize: 16,
    fontWeight: '800',
    color: NITOSI_COLORS.boneElevated,
    letterSpacing: 0.4,
  },
  identityTextCol: {
    flex: 1,
    minWidth: 0,
  },
  identityMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 6,
  },
  statusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: NITOSI_RADII.sm,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  statusBadgeText: {
    fontSize: 11.5,
    fontWeight: '700',
  },
  tripsCaption: {
    fontSize: 12,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    color: NITOSI_COLORS.muted,
  },

  sectionBlock: {
    marginBottom: NITOSI_SPACING.xl,
  },

  selectorWrapper: {
    marginBottom: 15,
  },
  fieldLabel: {
    ...NITOSI_TYPOGRAPHY.label,
    marginBottom: 6,
  },
  selectorField: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    borderRadius: NITOSI_RADII.md,
    paddingHorizontal: 12,
    paddingVertical: 9,
    gap: 10,
  },
  selectorFieldError: {
    borderWidth: 1.5,
    borderColor: NITOSI_COLORS.red,
  },
  selectorLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    minWidth: 0,
    gap: 10,
  },
  selectorIconBox: {
    width: 34,
    height: 34,
    borderRadius: 9,
    backgroundColor: NITOSI_COLORS.terracottaSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  selectorTextCol: {
    flex: 1,
    minWidth: 0,
  },
  selectorValue: {
    ...NITOSI_TYPOGRAPHY.bodyStrong,
    fontSize: 15,
  },
  selectorSubtitle: {
    ...NITOSI_TYPOGRAPHY.helper,
    fontSize: 11.5,
    marginTop: 1,
  },
  fieldErrorText: {
    marginTop: 5,
    fontSize: 12,
    fontWeight: '600',
    color: NITOSI_COLORS.red,
  },

  warnBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 9,
    backgroundColor: NITOSI_COLORS.amberBg,
    borderWidth: 1,
    borderColor: 'rgba(196, 138, 45, 0.3)',
    borderRadius: NITOSI_RADII.md,
    padding: 12,
    marginBottom: 14,
  },
  warnText: {
    flex: 1,
    fontSize: 12.5,
    lineHeight: 17,
    fontWeight: '600',
    color: NITOSI_COLORS.obsidian,
  },
  photoHint: {
    ...NITOSI_TYPOGRAPHY.helper,
    marginTop: 7,
    textAlign: 'center',
  },

  saveBar: {
    marginBottom: NITOSI_SPACING.xl,
  },
  devCard: {
    gap: 10,
  },
  logoutSection: {
    paddingTop: 4,
  },

  modalBackdrop: {
    flex: 1,
    backgroundColor: NITOSI_COLORS.scrim,
    justifyContent: 'flex-end',
  },
  modalScrimTap: {
    flex: 1,
  },
  areaSheet: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderTopLeftRadius: NITOSI_RADII.xl,
    borderTopRightRadius: NITOSI_RADII.xl,
    paddingHorizontal: NITOSI_SPACING.xl,
    paddingTop: 10,
    paddingBottom: 28,
    maxHeight: '78%',
  },
  sheetHandle: {
    alignSelf: 'center',
    width: 38,
    height: 4,
    borderRadius: 2,
    backgroundColor: NITOSI_COLORS.borderStrong,
    marginBottom: 12,
  },
  sheetHeaderRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
    marginBottom: 14,
  },
  modalCloseBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  areaOptionRow: {
    minHeight: 58,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    backgroundColor: NITOSI_COLORS.white,
    borderBottomWidth: 1,
    borderBottomColor: NITOSI_COLORS.border,
  },
  areaOptionRowSelected: {
    backgroundColor: NITOSI_COLORS.terracottaSoft,
  },
  areaOptionRowLast: {
    borderBottomWidth: 0,
  },
  areaOptionTextCol: {
    flex: 1,
    minWidth: 0,
  },
  areaOptionTitle: {
    ...NITOSI_TYPOGRAPHY.cardTitle,
  },
  areaOptionTitleSelected: {
    color: NITOSI_COLORS.terracottaDark,
  },
  areaOptionDesc: {
    ...NITOSI_TYPOGRAPHY.helper,
    marginTop: 2,
  },
  selectedCheck: {
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: NITOSI_COLORS.obsidian,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
