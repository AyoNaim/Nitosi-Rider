import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { AlertTriangle, Clock, MapPin, ShieldCheck } from 'lucide-react-native';
import { NITOSI_COLORS } from '../theme/tokens';
import { ApiRequestError, riderApi } from '../lib/api';
import { NotificationViewport, useNotify } from '../notifications';
import type { DeliveryOffer } from '../types';

interface OfferModalProps {
  offer: DeliveryOffer | null;
  clockOffsetMs?: number;
  onDismiss: () => void;
  onAccepted: () => Promise<void>;
  onDeclined: () => Promise<void>;
}

function computeRemainingSeconds(expiresAt?: string | null, clockOffsetMs = 0): number {
  if (!expiresAt) return 0;
  const expiresMs = Date.parse(expiresAt);
  if (Number.isNaN(expiresMs)) return 0;
  const alignedNowMs = Date.now() + clockOffsetMs;
  return Math.max(0, Math.ceil((expiresMs - alignedNowMs) / 1000));
}

export function OfferModal({ offer, clockOffsetMs = 0, onDismiss, onAccepted, onDeclined }: OfferModalProps) {
  const notify = useNotify();
  const [secondsLeft, setSecondsLeft] = useState(() =>
    computeRemainingSeconds(offer?.expiresAt, clockOffsetMs),
  );
  const [submitting, setSubmitting] = useState<'accept' | 'decline' | null>(null);

  useEffect(() => {
    if (!offer) return;
    notify.dismissByKey('offer-outcome');
    const updateRemaining = () => {
      setSecondsLeft(computeRemainingSeconds(offer.expiresAt, clockOffsetMs));
    };
    updateRemaining();
    const id = setInterval(updateRemaining, 500);
    return () => clearInterval(id);
  }, [notify, offer?.id, offer?.expiresAt, clockOffsetMs]);

  if (!offer) return null;

  const isExpiredLocally = secondsLeft <= 0;
  const pickupMins = Math.max(1, Math.round(offer.estimatedPickupSeconds / 60));
  const pickupKm = (offer.estimatedPickupDistanceMeters / 1000).toFixed(1);
  const earningsNaira = Math.round(offer.estimatedEarningsKobo / 100).toLocaleString();

  const handleAccept = async () => {
    notify.dismissByKey('offer-outcome');
    setSubmitting('accept');
    try {
      await riderApi.acceptOffer(offer.id);
      await onAccepted();
      notify.success('Delivery offer accepted.', { dedupeKey: 'offer-outcome', haptic: true });
    } catch (err) {
      if (err instanceof ApiRequestError && (err.status === 409 || err.status === 410)) {
        notify.warning('This delivery was already claimed or expired.', {
          dedupeKey: 'offer-outcome',
        });
        await onDeclined().catch(() => {});
      } else {
        notify.error(err instanceof Error ? err.message : 'Unable to accept offer.', {
          dedupeKey: 'offer-outcome',
          haptic: true,
        });
      }
    } finally {
      setSubmitting(null);
    }
  };

  const handleDecline = async () => {
    notify.dismissByKey('offer-outcome');
    setSubmitting('decline');
    try {
      await riderApi.declineOffer(offer.id, 'Rider declined offer');
      await onDeclined();
      notify.info('Delivery offer declined.', { dedupeKey: 'offer-outcome' });
    } catch (err) {
      notify.error(err instanceof Error ? err.message : 'Unable to decline offer.', {
        dedupeKey: 'offer-outcome',
      });
    } finally {
      setSubmitting(null);
    }
  };

  return (
    <Modal visible animationType="slide" transparent statusBarTranslucent>
      <View style={styles.backdrop}>
        <NotificationViewport modalId="offer-modal" active={Boolean(offer)} />
        <View style={[styles.sheet, offer.isEmergencyRescue && styles.sheetRescue]}>
          <View style={styles.topMetaRow}>
            <View style={styles.titleBlock}>
              <Text style={[styles.kicker, offer.isEmergencyRescue && styles.kickerRescue]}>
                {offer.isEmergencyRescue
                  ? `URGENT RESCUE REASSIGNMENT · WAVE ${offer.dispatchWave}`
                  : offer.dispatchSource === 'MANUAL_ADMIN'
                    ? `MANUAL ADMIN DISPATCH · ${offer.orderCategory}`
                    : `NEW ${offer.orderCategory} OFFER · WAVE ${offer.dispatchWave}`}
              </Text>
              <Text style={styles.orderTitle}>{offer.orderNumber}</Text>
            </View>

            <View style={[styles.timerBox, secondsLeft <= 10 && styles.timerBoxUrgent]}>
              <Clock size={14} color={secondsLeft <= 10 ? NITOSI_COLORS.red : NITOSI_COLORS.obsidian} />
              <Text style={[styles.timerText, secondsLeft <= 10 && { color: NITOSI_COLORS.red }]}>
                {secondsLeft}s
              </Text>
            </View>
          </View>

          {offer.isEmergencyRescue ? (
            <View style={styles.rescueBanner}>
              <AlertTriangle size={16} color={NITOSI_COLORS.red} />
              <Text style={styles.rescueBannerText}>
                Backup courier needed immediately for an SOS handover in {offer.pickupBusinessArea}.
              </Text>
            </View>
          ) : null}

          {offer.orderCategory === 'PHARMACY' ? (
            <View style={styles.pharmacyRow}>
              <ShieldCheck size={15} color={NITOSI_COLORS.sageDark} />
              <Text style={styles.pharmacyText}>
                Verified Community Pharmacy · Pharmacist Approved for Dispatch
              </Text>
            </View>
          ) : null}

          <View style={styles.statsRow}>
            <View style={styles.statCell}>
              <Text style={styles.statLabel}>RIDER PAY</Text>
              <Text style={styles.statValue}>₦{earningsNaira}</Text>
            </View>
            <View style={styles.statCell}>
              <Text style={styles.statLabel}>ROAD ETA</Text>
              <Text style={styles.statValue}>{pickupMins} min</Text>
            </View>
            <View style={styles.statCell}>
              <Text style={styles.statLabel}>DISTANCE</Text>
              <Text style={styles.statValue}>{pickupKm} km</Text>
            </View>
          </View>

          <View style={styles.routeCard}>
            <View style={styles.stopRow}>
              <MapPin size={16} color={NITOSI_COLORS.terracotta} />
              <View style={{ flex: 1 }}>
                <Text style={styles.stopLabel}>PICKUP · {offer.pickupBusinessArea}</Text>
                <Text style={styles.stopName}>{offer.pickupBusinessName}</Text>
                <Text style={styles.stopAddress}>{offer.pickupAddress}</Text>
              </View>
            </View>

            <View style={styles.divider} />

            <View style={styles.stopRow}>
              <MapPin size={16} color={NITOSI_COLORS.sageDark} />
              <View style={{ flex: 1 }}>
                <Text style={styles.stopLabel}>DROP-OFF · {offer.dropoffArea}</Text>
                <Text style={styles.stopAddress}>{offer.dropoffAddress}</Text>
              </View>
            </View>
          </View>

          <View style={styles.actions}>
            <TouchableOpacity
              style={[
                styles.acceptBtn,
                offer.isEmergencyRescue && styles.acceptBtnRescue,
                (isExpiredLocally || submitting !== null) && styles.disabledBtn,
              ]}
              onPress={handleAccept}
              disabled={isExpiredLocally || submitting !== null}
            >
              {submitting === 'accept' ? (
                <ActivityIndicator color={NITOSI_COLORS.bone} />
              ) : (
                <Text style={styles.acceptBtnText}>
                  {isExpiredLocally ? 'Offer Expired — Checking Next Wave' : 'Accept Delivery Offer'}
                </Text>
              )}
            </TouchableOpacity>

            <View style={styles.secondaryActions}>
              <TouchableOpacity
                style={styles.declineBtn}
                onPress={handleDecline}
                disabled={submitting !== null}
              >
                {submitting === 'decline' ? (
                  <ActivityIndicator color={NITOSI_COLORS.obsidian} />
                ) : (
                  <Text style={styles.declineBtnText}>Decline</Text>
                )}
              </TouchableOpacity>
              <TouchableOpacity style={styles.closeBtn} onPress={onDismiss} disabled={submitting !== null}>
                <Text style={styles.closeBtnText}>Minimize</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(34, 34, 31, 0.72)',
    justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderTopLeftRadius: 14,
    borderTopRightRadius: 14,
    padding: 20,
    borderTopWidth: 2,
    borderTopColor: NITOSI_COLORS.terracotta,
  },
  sheetRescue: {
    borderTopWidth: 4,
    borderTopColor: NITOSI_COLORS.red,
  },
  topMetaRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 },
  titleBlock: { flex: 1 },
  kicker: { fontSize: 11, fontWeight: '700', letterSpacing: 1.1, color: NITOSI_COLORS.terracotta },
  kickerRescue: { color: NITOSI_COLORS.red },
  orderTitle: { fontSize: 24, fontWeight: '700', color: NITOSI_COLORS.obsidian, marginTop: 2 },
  timerBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  timerBoxUrgent: { backgroundColor: NITOSI_COLORS.redBg, borderColor: NITOSI_COLORS.red },
  timerText: { fontSize: 15, fontWeight: '800', color: NITOSI_COLORS.obsidian },
  rescueBanner: {
    marginTop: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: NITOSI_COLORS.redBg,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.red,
    borderRadius: 8,
    padding: 10,
  },
  rescueBannerText: { flex: 1, fontSize: 13, fontWeight: '700', color: NITOSI_COLORS.red },
  pharmacyRow: {
    marginTop: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  pharmacyText: { fontSize: 12, fontWeight: '600', color: NITOSI_COLORS.sageDark },
  statsRow: {
    marginTop: 14,
    flexDirection: 'row',
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 8,
    padding: 12,
  },
  statCell: { flex: 1 },
  statLabel: { fontSize: 10, fontWeight: '700', letterSpacing: 0.8, color: NITOSI_COLORS.muted },
  statValue: { fontSize: 17, fontWeight: '800', color: NITOSI_COLORS.obsidian, marginTop: 2 },
  routeCard: {
    marginTop: 12,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 8,
    padding: 14,
    gap: 10,
  },
  stopRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  stopLabel: { fontSize: 10, fontWeight: '700', letterSpacing: 0.9, color: NITOSI_COLORS.muted },
  stopName: { fontSize: 15, fontWeight: '700', color: NITOSI_COLORS.obsidian, marginTop: 2 },
  stopAddress: { fontSize: 13, color: NITOSI_COLORS.charcoal, marginTop: 2 },
  divider: { height: 1, backgroundColor: NITOSI_COLORS.border },
  actions: { marginTop: 16, gap: 10 },
  acceptBtn: {
    backgroundColor: NITOSI_COLORS.obsidian,
    borderRadius: 8,
    paddingVertical: 16,
    alignItems: 'center',
  },
  acceptBtnRescue: { backgroundColor: NITOSI_COLORS.red },
  disabledBtn: { opacity: 0.5 },
  acceptBtnText: { color: NITOSI_COLORS.bone, fontSize: 15, fontWeight: '700' },
  secondaryActions: { flexDirection: 'row', gap: 10 },
  declineBtn: {
    flex: 1,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 8,
    paddingVertical: 13,
    alignItems: 'center',
  },
  declineBtnText: { color: NITOSI_COLORS.obsidian, fontWeight: '700', fontSize: 14 },
  closeBtn: {
    paddingHorizontal: 18,
    justifyContent: 'center',
    alignItems: 'center',
  },
  closeBtnText: { color: NITOSI_COLORS.muted, fontWeight: '600', fontSize: 14 },
});
