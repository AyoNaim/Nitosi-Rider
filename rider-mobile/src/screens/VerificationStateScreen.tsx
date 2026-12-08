import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { NITOSI_COLORS } from '../theme/tokens';
import type { RiderProfile } from '../types';

interface VerificationStateScreenProps {
  rider: RiderProfile;
  onRefresh: () => Promise<void>;
  onResubmit: () => void;
  onLogout: () => Promise<void>;
}

export function VerificationStateScreen({
  rider,
  onRefresh,
  onResubmit,
  onLogout,
}: VerificationStateScreenProps) {
  const isSuspended = rider.verificationStatus === 'SUSPENDED';
  const isRejected = rider.verificationStatus === 'REJECTED';

  return (
    <View style={styles.root}>
      <View style={styles.card}>
        <Text style={[styles.badge, isSuspended || isRejected ? styles.badgeAlert : styles.badgePending]}>
          {rider.verificationStatus.replace(/_/g, ' ')}
        </Text>
        <Text style={styles.title}>
          {isSuspended
            ? 'Rider Account Suspended'
            : isRejected
              ? 'Verification Requires Resubmission'
              : 'Awaiting Nítòsí Approval'}
        </Text>
        <Text style={styles.body}>
          {isSuspended
            ? rider.suspensionReason || 'Your courier access has been suspended by Nítòsí operations. You cannot go online or accept jobs.'
            : isRejected
              ? rider.rejectionReason || 'Your motorcycle ownership document did not pass review. Upload a clearer photograph.'
              : 'Our Osogbo operations team is reviewing your motorcycle ownership proof and contact details. Operational dispatch unlocks immediately once approved.'}
        </Text>

        <View style={styles.metaBox}>
          <Text style={styles.metaLine}>Rider: {rider.fullName}</Text>
          <Text style={styles.metaLine}>Area: {rider.operatingArea}</Text>
          <Text style={styles.metaLine}>Vehicle: {rider.vehicleModel} · {rider.plateNumber}</Text>
        </View>

        {isRejected ? (
          <TouchableOpacity style={styles.primaryBtn} onPress={onResubmit}>
            <Text style={styles.primaryBtnText}>Upload Updated Motorcycle Photo</Text>
          </TouchableOpacity>
        ) : (
          <TouchableOpacity style={styles.primaryBtn} onPress={onRefresh}>
            <Text style={styles.primaryBtnText}>Check Verification Status</Text>
          </TouchableOpacity>
        )}

        <TouchableOpacity style={styles.secondaryBtn} onPress={onLogout}>
          <Text style={styles.secondaryBtnText}>Sign Out</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: NITOSI_COLORS.bone, justifyContent: 'center', padding: 20 },
  card: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 10,
    padding: 20,
  },
  badge: { alignSelf: 'flex-start', fontSize: 11, fontWeight: '700', letterSpacing: 1, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 4, marginBottom: 12 },
  badgePending: { backgroundColor: NITOSI_COLORS.amberBg, color: NITOSI_COLORS.amber },
  badgeAlert: { backgroundColor: NITOSI_COLORS.redBg, color: NITOSI_COLORS.red },
  title: { fontSize: 22, fontWeight: '700', color: NITOSI_COLORS.obsidian, marginBottom: 8 },
  body: { fontSize: 14, lineHeight: 21, color: NITOSI_COLORS.charcoal, marginBottom: 16 },
  metaBox: {
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 8,
    padding: 12,
    marginBottom: 18,
    gap: 4,
  },
  metaLine: { fontSize: 13, color: NITOSI_COLORS.obsidian },
  primaryBtn: {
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
    paddingVertical: 13,
    alignItems: 'center',
  },
  secondaryBtnText: { color: NITOSI_COLORS.charcoal, fontWeight: '600', fontSize: 14 },
});
