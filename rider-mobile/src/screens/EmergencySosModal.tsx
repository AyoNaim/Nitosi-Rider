import React, { useRef, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import * as Location from 'expo-location';
import { AlertTriangle, ShieldAlert } from 'lucide-react-native';
import {
  NITOSI_COLORS,
  NITOSI_RADII,
  NITOSI_SHADOWS,
  NITOSI_TYPOGRAPHY,
  OSOGBO_DEFAULT_CENTER,
} from '../theme/tokens';
import { riderApi } from '../lib/api';
import { NotificationViewport, useNotify } from '../notifications';
import type { EmergencyIncidentType } from '../types';

interface EmergencySosModalProps {
  visible: boolean;
  deliveryId?: string | null;
  onClose: () => void;
  onTriggered: () => Promise<void>;
}

const INCIDENT_TYPES: { key: EmergencyIncidentType; label: string }[] = [
  { key: 'ACCIDENT', label: 'Road Accident' },
  { key: 'VEHICLE_BREAKDOWN', label: 'Bike Breakdown' },
  { key: 'MEDICAL', label: 'Medical Emergency' },
  { key: 'SECURITY_THREAT', label: 'Safety / Security Threat' },
  { key: 'PHARMACY_URGENT_ISSUE', label: 'Pharmacy Urgent Issue' },
];

export function EmergencySosModal({
  visible,
  deliveryId,
  onClose,
  onTriggered,
}: EmergencySosModalProps) {
  const notify = useNotify();
  const [incidentType, setIncidentType] = useState<EmergencyIncidentType>('VEHICLE_BREAKDOWN');
  const [description, setDescription] = useState('');
  const [holding, setHolding] = useState(false);
  const [sending, setSending] = useState(false);
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sendSosNow = async () => {
    setHolding(false);
    setSending(true);
    notify.dismissByKey('sos-error');
    try {
      const res = await notify.promise(
        async () => {
          const current = await Location.getCurrentPositionAsync({
            accuracy: Location.Accuracy.Balanced,
          }).catch(() => null);

          const lat = current?.coords.latitude ?? OSOGBO_DEFAULT_CENTER[1];
          const lng = current?.coords.longitude ?? OSOGBO_DEFAULT_CENTER[0];

          const result = await riderApi.triggerEmergencySos({
            incidentType,
            severity: incidentType === 'VEHICLE_BREAKDOWN' ? 'HIGH' : 'CRITICAL',
            latitude: lat,
            longitude: lng,
            description:
              description.trim() ||
              `Rider pressed SOS beacon (${incidentType}) — requesting Nítòsí Osogbo dispatch assistance.`,
            deliveryId: deliveryId ?? null,
          });
          await onTriggered();
          return result;
        },
        {
          loading: 'Sending SOS alert…',
          success: { message: 'SOS alert delivered to Nítòsí Operations.', haptic: true },
          error: (err) => ({
            message:
              err instanceof Error
                ? err.message
                : 'Unable to send SOS alert. Retry or call Operations.',
            action: {
              label: 'Retry',
              onPress: () => {
                sendSosNow().catch(() => {});
              },
            },
          }),
        },
        {
          dedupeKey: 'sos-sent',
          fallbackErrorMessage: 'Unable to send SOS alert. Retry or call Operations.',
        },
      );

      setConfirmation(
        res.rescueDispatchTriggered
          ? 'SOS alert delivered to Nítòsí Operations. Your account is safely offline and nearby backup riders are being notified to rescue the delivery.'
          : 'SOS alert delivered to Nítòsí Operations. Your shift is paused safely offline and ops personnel have been alerted.',
      );
    } catch {
      // Handled visually via notify.promise
    } finally {
      setSending(false);
    }
  };

  const handlePressIn = () => {
    if (sending || confirmation) return;
    setHolding(true);
    holdTimer.current = setTimeout(() => {
      sendSosNow().catch(() => {});
    }, 1500);
  };

  const handlePressOut = () => {
    setHolding(false);
    if (holdTimer.current) {
      clearTimeout(holdTimer.current);
      holdTimer.current = null;
    }
  };

  if (!visible) return null;

  return (
    <Modal
      visible={visible}
      animationType="slide"
      transparent
      statusBarTranslucent
      onRequestClose={() => {
        if (!sending) onClose();
      }}
    >
      <View style={styles.backdrop}>
        <NotificationViewport modalId="emergency-sos-modal" active={visible} />
        <View style={[styles.card, NITOSI_SHADOWS.floating]}>
          <View style={styles.header}>
            <ShieldAlert size={22} color={NITOSI_COLORS.red} />
            <Text style={styles.title}>Emergency Dispatch & SOS</Text>
          </View>

          {confirmation ? (
            <View style={styles.confirmBox}>
              <Text style={styles.confirmTitle}>Emergency Beacon Active</Text>
              <Text style={styles.confirmBody}>{confirmation}</Text>
              <TouchableOpacity
                style={styles.closeDoneBtn}
                onPress={() => {
                  setConfirmation(null);
                  setDescription('');
                  onClose();
                }}
              >
                <Text style={styles.closeDoneText}>Return to Rider App</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <>
              <Text style={styles.subtitle}>
                Triggering SOS notifies Nítòsí Operations immediately with your live GPS coordinates, moves you safely offline, and launches urgent rescue dispatch if you carry an active order.
              </Text>

              <Text style={styles.label}>Select Incident Type</Text>
              <View style={styles.typeGrid}>
                {INCIDENT_TYPES.map((item) => (
                  <TouchableOpacity
                    key={item.key}
                    style={[styles.typeBtn, incidentType === item.key && styles.typeBtnActive]}
                    onPress={() => setIncidentType(item.key)}
                  >
                    <Text style={[styles.typeText, incidentType === item.key && styles.typeTextActive]}>
                      {item.label}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>

              <Text style={styles.label}>Quick Note (Optional)</Text>
              <TextInput
                style={styles.input}
                multiline
                placeholder="Landmark, parcel status, or assistance needed..."
                placeholderTextColor={NITOSI_COLORS.muted}
                value={description}
                onChangeText={setDescription}
              />

              <TouchableOpacity
                style={[styles.holdSosBtn, holding && styles.holdSosBtnActive]}
                onPressIn={handlePressIn}
                onPressOut={handlePressOut}
                activeOpacity={0.85}
                disabled={sending}
              >
                {sending ? (
                  <ActivityIndicator color={NITOSI_COLORS.white} />
                ) : (
                  <View style={styles.holdInner}>
                    <AlertTriangle size={20} color={NITOSI_COLORS.white} />
                    <Text style={styles.holdText}>
                      {holding ? 'Keep Holding (Sending SOS...)' : 'Press & Hold 1.5s to Send SOS'}
                    </Text>
                  </View>
                )}
              </TouchableOpacity>

              <TouchableOpacity style={styles.cancelBtn} onPress={onClose} disabled={sending}>
                <Text style={styles.cancelText}>Cancel</Text>
              </TouchableOpacity>
            </>
          )}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: NITOSI_COLORS.scrim, justifyContent: 'center', padding: 18 },
  card: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderRadius: NITOSI_RADII.lg,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    borderTopWidth: 3,
    borderTopColor: NITOSI_COLORS.red,
    padding: 20,
  },
  header: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 8 },
  title: { ...NITOSI_TYPOGRAPHY.titleSection, fontSize: 20 },
  subtitle: { ...NITOSI_TYPOGRAPHY.body, fontSize: 13.5, marginBottom: 12 },
  label: { ...NITOSI_TYPOGRAPHY.label, fontSize: 12.5, marginTop: 8, marginBottom: 6 },
  typeGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  typeBtn: {
    minHeight: 40,
    justifyContent: 'center',
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    borderRadius: NITOSI_RADII.sm,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  typeBtnActive: { backgroundColor: NITOSI_COLORS.red, borderColor: NITOSI_COLORS.red },
  typeText: { fontSize: 12.5, fontWeight: '700', color: NITOSI_COLORS.obsidian },
  typeTextActive: { color: NITOSI_COLORS.white },
  input: {
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    borderRadius: NITOSI_RADII.md,
    minHeight: 78,
    padding: 12,
    fontSize: 14,
    color: NITOSI_COLORS.obsidian,
    textAlignVertical: 'top',
  },
  holdSosBtn: {
    marginTop: 16,
    minHeight: 52,
    backgroundColor: NITOSI_COLORS.red,
    borderRadius: NITOSI_RADII.md,
    paddingVertical: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
  holdSosBtnActive: { backgroundColor: '#8B1E17' },
  holdInner: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  holdText: { color: NITOSI_COLORS.white, fontSize: 15, fontWeight: '800' },
  cancelBtn: {
    marginTop: 10,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
  },
  cancelText: { color: NITOSI_COLORS.charcoal, fontWeight: '600', fontSize: 14 },
  confirmBox: { gap: 12, marginTop: 6 },
  confirmTitle: { fontSize: 16, fontWeight: '800', color: NITOSI_COLORS.red },
  confirmBody: { ...NITOSI_TYPOGRAPHY.body, color: NITOSI_COLORS.obsidian },
  closeDoneBtn: {
    minHeight: 50,
    backgroundColor: NITOSI_COLORS.obsidian,
    borderRadius: NITOSI_RADII.md,
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeDoneText: { color: NITOSI_COLORS.bone, fontWeight: '700', fontSize: 14 },
});
