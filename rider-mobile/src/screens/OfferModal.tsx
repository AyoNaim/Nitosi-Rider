import React, { useEffect, useState } from 'react';
import {
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { AlertTriangle, Clock, ShieldCheck } from 'lucide-react-native';
import {
  NITOSI_COLORS,
  NITOSI_RADII,
  NITOSI_SHADOWS,
  NITOSI_SPACING,
  NITOSI_TYPOGRAPHY,
} from '../theme/tokens';
import { ApiRequestError, riderApi } from '../lib/api';
import { NotificationViewport, useNotify } from '../notifications';
import { ActionButton } from '../components/ui';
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

export function OfferModal({
  offer,
  clockOffsetMs = 0,
  onDismiss,
  onAccepted,
  onDeclined,
}: OfferModalProps) {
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
  const isUrgent = secondsLeft <= 10;
  const pickupMins = Math.max(1, Math.round(offer.estimatedPickupSeconds / 60));
  const pickupKm = (offer.estimatedPickupDistanceMeters / 1000).toFixed(1);
  const earningsNaira = Math.round(offer.estimatedEarningsKobo / 100).toLocaleString();

  const handleAccept = async () => {
    if (submitting !== null) return;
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
    if (submitting !== null) return;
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

        <View
          style={[
            styles.sheet,
            NITOSI_SHADOWS.sheet,
            offer.isEmergencyRescue && styles.sheetRescue,
          ]}
        >
          <View style={styles.handle} />

          <ScrollView
            bounces={false}
            showsVerticalScrollIndicator={false}
            contentContainerStyle={styles.scrollContent}
          >
            {/* Tier 1: Order Category, Number & Urgency Timer */}
            <View style={styles.topMetaRow}>
              <View style={styles.titleBlock}>
                <Text style={[styles.kicker, offer.isEmergencyRescue && styles.kickerRescue]}>
                  {offer.isEmergencyRescue
                    ? `URGENT RESCUE REASSIGNMENT · WAVE ${offer.dispatchWave}`
                    : offer.dispatchSource === 'MANUAL_ADMIN'
                      ? `MANUAL DISPATCH · ${offer.orderCategory}`
                      : `NEW ${offer.orderCategory} OFFER · WAVE ${offer.dispatchWave}`}
                </Text>
                <Text style={styles.orderTitle}>{offer.orderNumber}</Text>
              </View>

              <View style={[styles.timerBox, isUrgent && styles.timerBoxUrgent]}>
                <Clock
                  size={15}
                  color={isUrgent ? NITOSI_COLORS.red : NITOSI_COLORS.obsidian}
                  strokeWidth={2.2}
                />
                <Text style={[styles.timerText, isUrgent && styles.timerTextUrgent]}>
                  {secondsLeft}s
                </Text>
              </View>
            </View>

            {offer.isEmergencyRescue ? (
              <View style={styles.rescueBanner}>
                <AlertTriangle size={16} color={NITOSI_COLORS.red} strokeWidth={2.2} />
                <Text style={styles.rescueBannerText}>
                  Backup courier needed immediately for an SOS handover in {offer.pickupBusinessArea}.
                </Text>
              </View>
            ) : null}

            {offer.orderCategory === 'PHARMACY' ? (
              <View style={styles.pharmacyRow}>
                <ShieldCheck size={15} color={NITOSI_COLORS.sageDark} strokeWidth={2.2} />
                <Text style={styles.pharmacyText}>
                  Verified Community Pharmacy · Pharmacist Approved
                </Text>
              </View>
            ) : null}

            {/* Tier 2: Pay, Road ETA & Distance Strip */}
            <View style={styles.statsStrip}>
              <View style={styles.statCell}>
                <Text style={styles.statLabel}>RIDER PAY</Text>
                <Text style={styles.statPayValue}>₦{earningsNaira}</Text>
              </View>
              <View style={styles.statDivider} />
              <View style={styles.statCell}>
                <Text style={styles.statLabel}>ROAD ETA</Text>
                <Text style={styles.statValue}>{pickupMins} min</Text>
              </View>
              <View style={styles.statDivider} />
              <View style={styles.statCell}>
                <Text style={styles.statLabel}>DISTANCE</Text>
                <Text style={styles.statValue}>{pickupKm} km</Text>
              </View>
            </View>

            {/* Tier 3: Pickup to Drop-off Route Timeline */}
            <View style={styles.routeCard}>
              <View style={styles.stopRow}>
                <View style={styles.timelineCol}>
                  <View style={[styles.timelineDot, styles.dotPickup]} />
                  <View style={styles.timelineStem} />
                </View>
                <View style={styles.stopBody}>
                  <Text style={styles.stopLabel}>PICKUP · {offer.pickupBusinessArea.toUpperCase()}</Text>
                  <Text style={styles.stopName}>{offer.pickupBusinessName}</Text>
                  <Text style={styles.stopAddress}>{offer.pickupAddress}</Text>
                </View>
              </View>

              <View style={styles.stopRow}>
                <View style={styles.timelineCol}>
                  <View style={[styles.timelineDot, styles.dotDropoff]} />
                </View>
                <View style={[styles.stopBody, styles.stopBodyLast]}>
                  <Text style={styles.stopLabel}>DROP-OFF · {offer.dropoffArea.toUpperCase()}</Text>
                  <Text style={styles.stopAddress}>{offer.dropoffAddress}</Text>
                </View>
              </View>
            </View>

            {/* Tier 4: Action Hierarchy */}
            <View style={styles.actions}>
              <ActionButton
                label={
                  isExpiredLocally
                    ? 'Offer Expired — Checking Next Wave'
                    : 'Accept Delivery Offer'
                }
                onPress={handleAccept}
                variant={offer.isEmergencyRescue ? 'dangerSolid' : 'primary'}
                loading={submitting === 'accept'}
                disabled={isExpiredLocally || submitting !== null}
              />

              <View style={styles.secondaryActions}>
                <View style={{ flex: 1 }}>
                  <ActionButton
                    label="Decline"
                    onPress={handleDecline}
                    variant="secondary"
                    size="sm"
                    loading={submitting === 'decline'}
                    disabled={submitting !== null}
                  />
                </View>
                <ActionButton
                  label="Minimize"
                  onPress={onDismiss}
                  variant="ghost"
                  size="sm"
                  disabled={submitting !== null}
                />
              </View>
            </View>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: NITOSI_COLORS.scrim,
    justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderTopLeftRadius: NITOSI_RADII.xl,
    borderTopRightRadius: NITOSI_RADII.xl,
    borderTopWidth: 2,
    borderTopColor: NITOSI_COLORS.terracotta,
    maxHeight: '88%',
    paddingTop: 10,
  },
  sheetRescue: {
    borderTopWidth: 4,
    borderTopColor: NITOSI_COLORS.red,
  },
  handle: {
    alignSelf: 'center',
    width: 38,
    height: 4,
    borderRadius: 2,
    backgroundColor: NITOSI_COLORS.borderStrong,
    marginBottom: 8,
  },
  scrollContent: {
    paddingHorizontal: NITOSI_SPACING.xl,
    paddingTop: 6,
    paddingBottom: 24,
  },
  topMetaRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: 12,
  },
  titleBlock: {
    flex: 1,
    minWidth: 0,
  },
  kicker: {
    ...NITOSI_TYPOGRAPHY.eyebrow,
  },
  kickerRescue: {
    color: NITOSI_COLORS.red,
  },
  orderTitle: {
    ...NITOSI_TYPOGRAPHY.titleHero,
    fontSize: 22,
    lineHeight: 27,
    marginTop: 2,
  },
  timerBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    borderRadius: NITOSI_RADII.md,
    paddingHorizontal: 11,
    paddingVertical: 8,
  },
  timerBoxUrgent: {
    backgroundColor: NITOSI_COLORS.redBg,
    borderColor: NITOSI_COLORS.red,
  },
  timerText: {
    fontSize: 15,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
    color: NITOSI_COLORS.obsidian,
  },
  timerTextUrgent: {
    color: NITOSI_COLORS.red,
  },
  rescueBanner: {
    marginTop: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: NITOSI_COLORS.redBg,
    borderWidth: 1,
    borderColor: 'rgba(184, 51, 42, 0.35)',
    borderRadius: NITOSI_RADII.md,
    padding: 11,
  },
  rescueBannerText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '700',
    color: NITOSI_COLORS.red,
  },
  pharmacyRow: {
    marginTop: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  pharmacyText: {
    fontSize: 12.5,
    fontWeight: '600',
    color: NITOSI_COLORS.sageDark,
  },
  statsStrip: {
    marginTop: 14,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: NITOSI_RADII.lg,
    paddingVertical: 13,
    paddingHorizontal: 12,
  },
  statCell: {
    flex: 1,
    alignItems: 'center',
  },
  statDivider: {
    width: 1,
    height: 28,
    backgroundColor: NITOSI_COLORS.border,
  },
  statLabel: {
    ...NITOSI_TYPOGRAPHY.eyebrow,
    fontSize: 9.5,
    color: NITOSI_COLORS.muted,
    letterSpacing: 0.7,
  },
  statPayValue: {
    ...NITOSI_TYPOGRAPHY.metric,
    fontSize: 19,
    color: NITOSI_COLORS.obsidian,
    marginTop: 2,
  },
  statValue: {
    ...NITOSI_TYPOGRAPHY.metric,
    fontSize: 16,
    color: NITOSI_COLORS.obsidian,
    marginTop: 3,
  },
  routeCard: {
    marginTop: 12,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: NITOSI_RADII.lg,
    padding: 15,
  },
  stopRow: {
    flexDirection: 'row',
    alignItems: 'stretch',
    gap: 12,
  },
  timelineCol: {
    width: 14,
    alignItems: 'center',
    paddingTop: 4,
  },
  timelineDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  dotPickup: {
    backgroundColor: NITOSI_COLORS.terracotta,
  },
  dotDropoff: {
    backgroundColor: NITOSI_COLORS.sageDark,
  },
  timelineStem: {
    flex: 1,
    width: 2,
    backgroundColor: NITOSI_COLORS.boneBorder,
    marginVertical: 4,
    minHeight: 22,
  },
  stopBody: {
    flex: 1,
    paddingBottom: 14,
  },
  stopBodyLast: {
    paddingBottom: 0,
  },
  stopLabel: {
    ...NITOSI_TYPOGRAPHY.eyebrow,
    fontSize: 10,
    color: NITOSI_COLORS.muted,
  },
  stopName: {
    ...NITOSI_TYPOGRAPHY.cardTitle,
    marginTop: 2,
  },
  stopAddress: {
    ...NITOSI_TYPOGRAPHY.body,
    fontSize: 13.5,
    marginTop: 2,
  },
  actions: {
    marginTop: 16,
    gap: 10,
  },
  secondaryActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
});
