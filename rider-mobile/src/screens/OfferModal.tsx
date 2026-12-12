import React, { useEffect, useState } from 'react';
import {
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { AlertTriangle, Clock, ShieldCheck } from 'lucide-react-native';
import {
  NITOSI_COLORS,
  NITOSI_FONTS,
  NITOSI_RADII,
  NITOSI_SHADOWS,
  NITOSI_SPACING,
  NITOSI_TYPOGRAPHY,
} from '../theme/tokens';
import { ApiRequestError, riderApi } from '../lib/api';
import { NotificationViewport, useNotify } from '../notifications';
import { ActionButton, HairlineDivider } from '../components/ui';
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
      await notify.promise(
        async () => {
          await riderApi.acceptOffer(offer.id);
          await onAccepted();
        },
        {
          loading: 'Accepting delivery…',
          success: { message: 'Delivery offer accepted.', haptic: true },
          error: (err) => {
            if (err instanceof ApiRequestError && (err.status === 409 || err.status === 410)) {
              return { message: 'This delivery was already claimed or expired.' };
            }
            return {
              message: err instanceof Error ? err.message : 'Unable to accept offer.',
            };
          },
        },
        {
          dedupeKey: 'offer-outcome',
          fallbackErrorMessage: 'Unable to accept offer.',
        },
      );
    } catch (err) {
      if (err instanceof ApiRequestError && (err.status === 409 || err.status === 410)) {
        await onDeclined().catch(() => {});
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
      await notify.promise(
        async () => {
          await riderApi.declineOffer(offer.id, 'Rider declined offer');
          await onDeclined();
        },
        {
          loading: 'Declining offer…',
          success: 'Delivery offer declined.',
          error: (err) => ({
            message: err instanceof Error ? err.message : 'Unable to decline offer.',
          }),
        },
        {
          dedupeKey: 'offer-outcome',
          fallbackErrorMessage: 'Unable to decline offer.',
        },
      );
    } catch {
      // Handled visually via notify.promise
    } finally {
      setSubmitting(null);
    }
  };

  return (
    <Modal
      visible
      animationType="slide"
      transparent
      statusBarTranslucent
      onRequestClose={() => {
        if (submitting === null) onDismiss();
      }}
    >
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
            {/* Tier 1: Order Category, Number & High-Contrast Countdown */}
            <View style={styles.topMetaRow}>
              <View style={styles.titleBlock}>
                <Text style={[styles.kicker, offer.isEmergencyRescue && styles.kickerRescue]}>
                  {offer.isEmergencyRescue
                    ? `URGENT RESCUE · WAVE ${offer.dispatchWave}`
                    : offer.dispatchSource === 'MANUAL_ADMIN'
                      ? `ASSIGNED DISPATCH · ${offer.orderCategory}`
                      : `NEW ${offer.orderCategory} OFFER · WAVE ${offer.dispatchWave}`}
                </Text>
                <Text style={styles.orderTitle}>{offer.orderNumber}</Text>
              </View>

              <View style={[styles.timerBox, isUrgent && styles.timerBoxUrgent]}>
                <Clock
                  size={15}
                  color={isUrgent ? NITOSI_COLORS.red : NITOSI_COLORS.obsidian}
                  strokeWidth={2}
                />
                <Text style={[styles.timerText, isUrgent && styles.timerTextUrgent]}>
                  {secondsLeft}s
                </Text>
              </View>
            </View>

            {offer.isEmergencyRescue ? (
              <View style={styles.rescueBanner}>
                <AlertTriangle size={16} color={NITOSI_COLORS.red} strokeWidth={2} />
                <Text style={styles.rescueBannerText}>
                  Backup rider needed immediately for an SOS handover in {offer.pickupBusinessArea}.
                </Text>
              </View>
            ) : null}

            {offer.orderCategory === 'PHARMACY' ? (
              <View style={styles.pharmacyRow}>
                <ShieldCheck size={15} color={NITOSI_COLORS.sageDark} strokeWidth={2} />
                <Text style={styles.pharmacyText}>
                  Verified Community Pharmacy · Pharmacist Approved
                </Text>
              </View>
            ) : null}

            {/* Tier 2: Hairline-Separated Pay, Road ETA & Distance Strip */}
            <View style={styles.statsStrip}>
              <View style={styles.statCell}>
                <Text style={styles.statLabel}>RIDER PAY</Text>
                <Text style={styles.statPayValue}>₦{earningsNaira}</Text>
              </View>
              <View style={styles.statDivider} />
              <View style={styles.statCell}>
                <Text style={styles.statLabel}>PICKUP ETA</Text>
                <Text style={styles.statValue}>{pickupMins} min</Text>
              </View>
              <View style={styles.statDivider} />
              <View style={styles.statCell}>
                <Text style={styles.statLabel}>DISTANCE</Text>
                <Text style={styles.statValue}>{pickupKm} km</Text>
              </View>
            </View>

            <HairlineDivider />

            {/* Tier 3: Pickup to Drop-off Vertical Timeline */}
            <View style={styles.routeTimeline}>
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

            {/* Tier 4: Mistake-Proof Separated Action Hierarchy */}
            <View style={styles.actions}>
              <ActionButton
                label={
                  isExpiredLocally
                    ? 'Offer Expired — Checking Next Wave'
                    : 'Accept Delivery Offer'
                }
                onPress={() => {
                  handleAccept().catch(() => {});
                }}
                variant={offer.isEmergencyRescue ? 'dangerSolid' : 'primary'}
                loading={submitting === 'accept'}
                disabled={isExpiredLocally || submitting !== null}
              />

              <View style={styles.secondaryActions}>
                <View style={{ flex: 1 }}>
                  <ActionButton
                    label="Decline Offer"
                    onPress={() => {
                      handleDecline().catch(() => {});
                    }}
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

const ANDROID_TEXT_BASE = Platform.OS === 'android' ? { includeFontPadding: false } : {};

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
    borderTopWidth: 3,
    borderTopColor: NITOSI_COLORS.red,
  },
  handle: {
    alignSelf: 'center',
    width: 36,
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
    gap: 5,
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
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 15,
    fontWeight: '700',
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
    borderColor: 'rgba(184, 51, 42, 0.3)',
    borderRadius: NITOSI_RADII.md,
    padding: 11,
  },
  rescueBannerText: {
    ...ANDROID_TEXT_BASE,
    flex: 1,
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '600',
    color: NITOSI_COLORS.red,
  },
  pharmacyRow: {
    marginTop: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  pharmacyText: {
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 12.5,
    fontWeight: '600',
    color: NITOSI_COLORS.sageDark,
  },
  statsStrip: {
    marginTop: 14,
    marginBottom: 14,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: NITOSI_RADII.md + 2,
    paddingVertical: 12,
    paddingHorizontal: 10,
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
  routeTimeline: {
    paddingTop: 14,
    paddingHorizontal: 2,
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
    marginTop: 18,
    gap: 10,
  },
  secondaryActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
});
