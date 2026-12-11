import React, { useState } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { NITOSI_COLORS, OSOGBO_AREAS } from '../theme/tokens';
import { riderApi } from '../lib/api';
import { useNotify } from '../notifications';
import { getMobileRuntimeSnapshot } from '../lib/diagnostics';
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
  const [checkingOta, setCheckingOta] = useState(false);
  const [phone, setPhone] = useState(rider.phone);
  const [operatingArea, setOperatingArea] = useState(rider.operatingArea);
  const [plateNumber, setPlateNumber] = useState(rider.plateNumber);
  const [vehicleModel, setVehicleModel] = useState(rider.vehicleModel);
  const [saving, setSaving] = useState(false);

  const vehicleChanged =
    plateNumber.trim() !== rider.plateNumber || vehicleModel.trim() !== rider.vehicleModel;

  const handleSave = async () => {
    notify.dismissByKey('profile-save-error');
    if (phone.trim().length < 7) {
      notify.warning('Enter a valid phone number before saving.', {
        dedupeKey: 'profile-validation',
      });
      return;
    }

    setSaving(true);
    try {
      await riderApi.updateProfile({
        phone: phone.trim(),
        operatingArea,
        plateNumber: plateNumber.trim(),
        vehicleModel: vehicleModel.trim(),
      });
      await onUpdated();
      notify.success(
        vehicleChanged
          ? 'Vehicle details updated — reapproval requested.'
          : 'Profile updated successfully.',
        {
          dedupeKey: 'profile-save',
          haptic: true,
        },
      );
    } catch (err) {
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
    <ScrollView style={styles.root} contentContainerStyle={styles.container}>
      <TouchableOpacity onPress={onBack}>
        <Text style={styles.backLink}>← Back to Dispatch Map</Text>
      </TouchableOpacity>

      <Text style={styles.title}>Rider Profile & Vehicle</Text>
      <Text style={styles.subtitle}>
        {rider.fullName} · {rider.email} · Status: {rider.verificationStatus}
      </Text>

      <View style={styles.card}>
        <Text style={styles.label}>Phone Number</Text>
        <TextInput style={styles.input} value={phone} onChangeText={setPhone} keyboardType="phone-pad" />

        <Text style={styles.label}>Operating Area in Osogbo</Text>
        <View style={styles.areaGrid}>
          {OSOGBO_AREAS.map((area) => (
            <TouchableOpacity
              key={area}
              style={[styles.areaBtn, operatingArea === area && styles.areaBtnActive]}
              onPress={() => setOperatingArea(area)}
            >
              <Text style={[styles.areaText, operatingArea === area && styles.areaTextActive]}>{area}</Text>
            </TouchableOpacity>
          ))}
        </View>

        <Text style={styles.label}>Motorcycle Plate Number</Text>
        <TextInput
          style={styles.input}
          value={plateNumber}
          onChangeText={setPlateNumber}
          autoCapitalize="characters"
        />

        <Text style={styles.label}>Motorcycle Model</Text>
        <TextInput style={styles.input} value={vehicleModel} onChangeText={setVehicleModel} />

        {vehicleChanged ? (
          <View style={styles.warnBox}>
            <Text style={styles.warnText}>
              Changing your motorcycle model or plate number resets verification to PENDING REVIEW until operations approves the change.
            </Text>
          </View>
        ) : null}

        <TouchableOpacity style={styles.primaryBtn} onPress={handleSave} disabled={saving}>
          {saving ? (
            <ActivityIndicator color={NITOSI_COLORS.bone} />
          ) : (
            <Text style={styles.primaryBtnText}>Save Profile Changes</Text>
          )}
        </TouchableOpacity>

        <TouchableOpacity style={styles.secondaryBtn} onPress={onUpdatePhoto}>
          <Text style={styles.secondaryBtnText}>Replace Motorcycle Ownership Photo (Triggers Reapproval)</Text>
        </TouchableOpacity>

        {onCheckOtaUpdate ? (
          <TouchableOpacity
            style={styles.secondaryBtn}
            disabled={checkingOta}
            onPress={() => {
              setCheckingOta(true);
              onCheckOtaUpdate()
                .catch(() => {})
                .finally(() => setCheckingOta(false));
            }}
          >
            <Text style={styles.secondaryBtnText}>
              {checkingOta
                ? 'Checking for App Updates…'
                : `Check for App Updates (${runtime.updateChannel ?? 'local'} · ${runtime.isEmbeddedLaunch === false ? 'OTA' : 'APK'})`}
            </Text>
          </TouchableOpacity>
        ) : null}

        <TouchableOpacity style={styles.secondaryBtn} onPress={onOpenDevTools}>
          <Text style={styles.secondaryBtnText}>Open Rider DevTools (Logs, GPS &amp; Flow Check)</Text>
        </TouchableOpacity>
      </View>

      <TouchableOpacity style={styles.logoutBtn} onPress={onLogout}>
        <Text style={styles.logoutText}>Sign Out of Nítòsí Rider</Text>
      </TouchableOpacity>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: NITOSI_COLORS.bone },
  container: { padding: 20, paddingBottom: 40 },
  backLink: { color: NITOSI_COLORS.terracotta, fontWeight: '700', fontSize: 14, marginBottom: 14 },
  title: { fontSize: 26, fontWeight: '700', color: NITOSI_COLORS.obsidian },
  subtitle: { fontSize: 13, color: NITOSI_COLORS.charcoal, marginTop: 4, marginBottom: 16 },
  card: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 10,
    padding: 16,
  },
  label: { fontSize: 12, fontWeight: '700', color: NITOSI_COLORS.obsidian, marginTop: 12, marginBottom: 6 },
  input: {
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 11,
    fontSize: 14,
  },
  areaGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  areaBtn: {
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    backgroundColor: NITOSI_COLORS.white,
  },
  areaBtnActive: { backgroundColor: NITOSI_COLORS.obsidian, borderColor: NITOSI_COLORS.obsidian },
  areaText: { fontSize: 12, fontWeight: '600', color: NITOSI_COLORS.charcoal },
  areaTextActive: { color: NITOSI_COLORS.bone },
  warnBox: {
    marginTop: 12,
    backgroundColor: NITOSI_COLORS.amberBg,
    borderRadius: 8,
    padding: 10,
  },
  warnText: { fontSize: 12, color: NITOSI_COLORS.obsidian, fontWeight: '600' },
  primaryBtn: {
    marginTop: 16,
    backgroundColor: NITOSI_COLORS.obsidian,
    borderRadius: 8,
    paddingVertical: 14,
    alignItems: 'center',
  },
  primaryBtnText: { color: NITOSI_COLORS.bone, fontWeight: '700', fontSize: 14 },
  secondaryBtn: {
    marginTop: 10,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 8,
    paddingVertical: 12,
    paddingHorizontal: 10,
    alignItems: 'center',
    backgroundColor: NITOSI_COLORS.white,
  },
  secondaryBtnText: { color: NITOSI_COLORS.obsidian, fontWeight: '600', fontSize: 12, textAlign: 'center' },
  logoutBtn: {
    marginTop: 22,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.red,
    borderRadius: 8,
    paddingVertical: 13,
    alignItems: 'center',
  },
  logoutText: { color: NITOSI_COLORS.red, fontWeight: '700', fontSize: 14 },
});
