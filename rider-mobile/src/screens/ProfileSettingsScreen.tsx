import React, { useCallback, useEffect, useMemo, useState } from 'react';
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
  HelpCircle,
  LogOut,
  MapPin,
  RefreshCw,
  ShieldCheck,
  Terminal,
  X,
} from 'lucide-react-native';
import {
  NITOSI_COLORS,
  NITOSI_FONTS,
  NITOSI_RADII,
  NITOSI_SHADOWS,
  NITOSI_SPACING,
  NITOSI_TYPOGRAPHY,
  OSOGBO_AREAS,
} from '../theme/tokens';
import { SHOW_DEVELOPER_TOOLS } from '../config/env';
import { ApiRequestError, riderApi } from '../lib/api';
import {
  hasProfileFormChanges,
  hasVehicleDetailsChanged,
  OSOGBO_SERVICE_AREA_META,
  riderToProfileFormValues,
  validateRiderProfileForm,
  type RiderProfileFieldErrors,
  type RiderProfileFieldName,
  type RiderProfileFormValues,
} from '../lib/profileValidation';
import { getMobileRuntimeSnapshot } from '../lib/diagnostics';
import { BACK_PRIORITY, useHardwareBackHandler } from '../navigation/hardwareBack';
import { useNotify } from '../notifications';
import { FormField } from '../components/FormField';
import {
  ActionButton,
  ConfirmDialogModal,
  HairlineDivider,
  HairlineSurface,
  ListRow,
  ScreenHeader,
  SectionHeader,
} from '../components/ui';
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

const VERIFICATION_STATUS_META: Record<
  RiderProfile['verificationStatus'],
  { label: string; color: string }
> = {
  APPROVED: { label: 'Approved courier', color: NITOSI_COLORS.sageDark },
  PENDING_REVIEW: { label: 'Pending review', color: NITOSI_COLORS.amberDark },
  NOT_SUBMITTED: { label: 'Verification incomplete', color: NITOSI_COLORS.muted },
  REJECTED: { label: 'Photo rejected', color: NITOSI_COLORS.red },
  SUSPENDED: { label: 'Account suspended', color: NITOSI_COLORS.red },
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
  const [supportOpen, setSupportOpen] = useState(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);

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

  const isDirty = useMemo(() => hasProfileFormChanges(form, rider), [form, rider]);

  const handleBackAttempt = useCallback(() => {
    if (saving) return true;
    if (isDirty) {
      setConfirmDiscardOpen(true);
      return true;
    }
    onBack();
    return true;
  }, [isDirty, onBack, saving]);

  useHardwareBackHandler(
    () => {
      if (areaPickerOpen) {
        setAreaPickerOpen(false);
        return true;
      }
      return false;
    },
    { enabled: areaPickerOpen, priority: BACK_PRIORITY.MODAL },
  );

  useHardwareBackHandler(
    () => {
      if (confirmDiscardOpen) {
        setConfirmDiscardOpen(false);
        return true;
      }
      return false;
    },
    { enabled: confirmDiscardOpen, priority: BACK_PRIORITY.DIALOG },
  );

  useHardwareBackHandler(handleBackAttempt, { priority: BACK_PRIORITY.SCREEN });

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
  const verificationMeta = VERIFICATION_STATUS_META[rider.verificationStatus];

  const handleSave = async () => {
    if (saving) return;
    notify.dismissByKey('profile-save');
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
      await notify.promise(
        async () => {
          await riderApi.updateProfile(payload);
          await onUpdated();
        },
        {
          loading: 'Updating your profile…',
          success: () => ({
            message:
              vehicleChanged && rider.verificationStatus === 'APPROVED'
                ? 'Vehicle details updated — verification moved to Pending Review.'
                : 'Profile updated successfully.',
            haptic: true,
          }),
          error: (err) => {
            if (err instanceof ApiRequestError && err.fieldErrors) {
              const mapped: RiderProfileFieldErrors = {};
              for (const [path, message] of Object.entries(err.fieldErrors)) {
                mapped[path as RiderProfileFieldName] = message;
              }
              setFieldErrors(mapped);
            }
            return {
              message: err instanceof Error ? err.message : 'Unable to save rider profile.',
              action: {
                label: 'Retry',
                onPress: () => {
                  handleSave().catch(() => {});
                },
              },
            };
          },
        },
        {
          dedupeKey: 'profile-save',
          fallbackErrorMessage: 'Unable to update your profile.',
        },
      );
    } catch {
      // Handled visually via notify.promise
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
          onBack={() => {
            handleBackAttempt();
          }}
          title="Rider Profile & Vehicle"
        />

        {/* Rider Identity Summary — Clean editorial hierarchy, zero status pill badges */}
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
              <View style={styles.identityMetaLine}>
                <ShieldCheck size={14} color={verificationMeta.color} strokeWidth={2} />
                <Text style={[styles.statusMetaText, { color: verificationMeta.color }]}>
                  {verificationMeta.label}
                </Text>
                <Text style={styles.metaSeparator}>·</Text>
                <Text style={styles.tripsCaption}>
                  {rider.completedDeliveriesCount} trip
                  {rider.completedDeliveriesCount === 1 ? '' : 's'}
                </Text>
              </View>
            </View>
          </View>
        </HairlineSurface>

        {/* Section 1: Contact & Operating Area */}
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

            {/* Osogbo Operating Area Selector Field — Clean monochrome MapPin, zero icon square */}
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
                  <MapPin size={17} color={NITOSI_COLORS.obsidian} strokeWidth={1.9} />
                  <View style={styles.selectorTextCol}>
                    <Text style={styles.selectorValue}>{form.operatingArea}</Text>
                    <Text style={styles.selectorSubtitle} numberOfLines={1}>
                      {OSOGBO_SERVICE_AREA_META[form.operatingArea] || 'Osogbo dispatch zone'}
                    </Text>
                  </View>
                </View>
                <ChevronDown size={18} color={NITOSI_COLORS.charcoal} strokeWidth={1.9} />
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
            description="Keep bike details aligned with your verified ownership photograph."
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
                <AlertCircle size={16} color={NITOSI_COLORS.amberDark} strokeWidth={2} />
                <Text style={styles.warnText}>
                  Updating your motorcycle model or plate number returns your account to Pending Review until operations approves the change.
                </Text>
              </View>
            ) : null}

            <HairlineDivider />

            <ListRow
              icon={<Camera size={17} color={NITOSI_COLORS.obsidian} strokeWidth={1.9} />}
              title="Replace Motorcycle Photo"
              subtitle="Uploading a new vehicle photo triggers verification review"
              showChevron
              onPress={onUpdatePhoto}
            />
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
            label={isDirty ? 'Save Profile Changes' : 'Save Changes'}
            onPress={() => {
              handleSave().catch(() => {});
            }}
            variant="primary"
            loading={saving}
            disabled={saving}
          />
        </View>

        {/* Section 4: Account & Support */}
        <View style={styles.sectionBlock}>
          <SectionHeader title="Account & Support" />
          <HairlineSurface style={styles.groupedSurface}>
            <ListRow
              icon={<HelpCircle size={17} color={NITOSI_COLORS.obsidian} strokeWidth={1.9} />}
              title="Dispatch Support & Verification Info"
              subtitle="Operating zone changes take effect immediately; bike changes require admin check"
              showChevron
              showDivider
              onPress={() => setSupportOpen((prev) => !prev)}
            />

            {supportOpen ? (
              <View style={styles.supportExpand}>
                <Text style={styles.supportExpandText}>
                  For urgent payout questions, dispatch holds, or vehicle document re-checks in Osogbo, coordinate with your Nítòsí station lead using your registered rider email ({rider.email}).
                </Text>
                <HairlineDivider />
              </View>
            ) : null}

            {SHOW_DEVELOPER_TOOLS ? (
              <>
                {onCheckOtaUpdate ? (
                  <ListRow
                    icon={<RefreshCw size={17} color={NITOSI_COLORS.obsidian} strokeWidth={1.9} />}
                    title={checkingOta ? 'Checking for App Updates…' : 'Check for OTA Updates'}
                    subtitle={`${runtime.updateChannel ?? 'local'} · ${runtime.isEmbeddedLaunch === false ? 'OTA' : 'APK'}`}
                    showChevron
                    showDivider
                    disabled={checkingOta}
                    onPress={() => {
                      setCheckingOta(true);
                      onCheckOtaUpdate()
                        .catch(() => {})
                        .finally(() => setCheckingOta(false));
                    }}
                  />
                ) : null}
                <ListRow
                  icon={<Terminal size={17} color={NITOSI_COLORS.obsidian} strokeWidth={1.9} />}
                  title="Open Rider DevTools"
                  subtitle="Internal dispatch logs and GPS telemetry"
                  showChevron
                  showDivider
                  onPress={onOpenDevTools}
                />
              </>
            ) : null}

            <ListRow
              icon={<LogOut size={17} color={NITOSI_COLORS.red} strokeWidth={1.9} />}
              title="Sign Out of Nítòsí Rider"
              subtitle="Pauses your shift and stops background GPS updates"
              tone="destructive"
              onPress={() => {
                onLogout().catch(() => {});
              }}
            />
          </HairlineSurface>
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
                <X size={19} color={NITOSI_COLORS.obsidian} strokeWidth={2} />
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
                      <Check size={17} color={NITOSI_COLORS.terracottaDark} strokeWidth={2.4} />
                    ) : null}
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>
        </View>
      </Modal>

      {/* Unsaved Profile Changes Confirmation */}
      <ConfirmDialogModal
        visible={confirmDiscardOpen}
        title="Discard unsaved changes?"
        message="You have edited your rider profile without saving. Leaving now will discard those edits."
        confirmLabel="Discard & Leave"
        cancelLabel="Keep Editing"
        confirmVariant="dangerSolid"
        onCancel={() => setConfirmDiscardOpen(false)}
        onConfirm={() => {
          setConfirmDiscardOpen(false);
          onBack();
        }}
      />
    </KeyboardAvoidingView>
  );
}

const ANDROID_TEXT_BASE = Platform.OS === 'android' ? { includeFontPadding: false } : {};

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
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: NITOSI_COLORS.obsidian,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarInitials: {
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 15,
    fontWeight: '700',
    color: NITOSI_COLORS.boneElevated,
    letterSpacing: 0.4,
  },
  identityTextCol: {
    flex: 1,
    minWidth: 0,
  },
  identityMetaLine: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 5,
    marginTop: 5,
  },
  statusMetaText: {
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 12.5,
    fontWeight: '600',
  },
  metaSeparator: {
    fontSize: 12.5,
    color: NITOSI_COLORS.muted,
  },
  tripsCaption: {
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 12.5,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
    color: NITOSI_COLORS.muted,
  },

  sectionBlock: {
    marginBottom: NITOSI_SPACING.xl,
  },
  groupedSurface: {
    paddingVertical: 6,
    paddingHorizontal: NITOSI_SPACING.lg,
  },
  supportExpand: {
    paddingBottom: 12,
    gap: 12,
  },
  supportExpandText: {
    ...NITOSI_TYPOGRAPHY.helper,
    color: NITOSI_COLORS.charcoal,
  },

  selectorWrapper: {
    marginBottom: 14,
  },
  fieldLabel: {
    ...NITOSI_TYPOGRAPHY.label,
    marginBottom: 6,
  },
  selectorField: {
    minHeight: 54,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    borderRadius: NITOSI_RADII.md,
    paddingHorizontal: 14,
    paddingVertical: 10,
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
    ...ANDROID_TEXT_BASE,
    marginTop: 5,
    fontFamily: NITOSI_FONTS.medium,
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
    borderColor: 'rgba(135, 87, 12, 0.25)',
    borderRadius: NITOSI_RADII.md,
    padding: 12,
    marginBottom: 14,
  },
  warnText: {
    ...ANDROID_TEXT_BASE,
    flex: 1,
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 12.5,
    lineHeight: 17,
    fontWeight: '600',
    color: NITOSI_COLORS.obsidian,
  },

  saveBar: {
    marginBottom: NITOSI_SPACING.xl,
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
    width: 36,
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
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 11,
    backgroundColor: NITOSI_COLORS.white,
    borderBottomWidth: 1,
    borderBottomColor: NITOSI_COLORS.border,
  },
  areaOptionRowSelected: {
    backgroundColor: NITOSI_COLORS.boneElevated,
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
});
