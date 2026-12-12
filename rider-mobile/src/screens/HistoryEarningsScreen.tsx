import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  NITOSI_COLORS,
  NITOSI_RADII,
  NITOSI_SPACING,
  NITOSI_TYPOGRAPHY,
} from '../theme/tokens';
import { riderApi } from '../lib/api';
import { BACK_PRIORITY, useHardwareBackHandler } from '../navigation/hardwareBack';
import { useNotify } from '../notifications';
import { ActionButton, HairlineSurface, ScreenHeader, SectionHeader } from '../components/ui';
import type { RiderDeliveryHistoryItem } from '../types';

interface HistoryEarningsScreenProps {
  onBack: () => void;
}

export function HistoryEarningsScreen({ onBack }: HistoryEarningsScreenProps) {
  const notify = useNotify();
  useHardwareBackHandler(
    () => {
      onBack();
      return true;
    },
    { priority: BACK_PRIORITY.SCREEN },
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [deliveries, setDeliveries] = useState<RiderDeliveryHistoryItem[]>([]);
  const [completedCount, setCompletedCount] = useState(0);
  const [totalKobo, setTotalKobo] = useState(0);

  const loadData = async () => {
    setLoading(true);
    setError(null);
    notify.dismissByKey('history-error');
    try {
      const res = await riderApi.getDeliveriesAndEarnings();
      setDeliveries(res.deliveries);
      setCompletedCount(res.earnings.completedCount);
      setTotalKobo(res.earnings.totalEarningsKobo);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to fetch delivery earnings.';
      setError(msg);
      notify.error(msg, {
        dedupeKey: 'history-error',
        action: {
          label: 'Retry',
          onPress: () => {
            loadData().catch(() => {});
          },
        },
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData().catch(() => {});
  }, []);

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.container}
      showsVerticalScrollIndicator={false}
    >
      <ScreenHeader
        backLabel="Back to Dispatch Map"
        onBack={onBack}
        title="Deliveries & Earnings"
        subtitle="Recorded server-side totals from your completed Nítòsí Osogbo orders."
      />

      <HairlineSurface style={styles.summaryStrip}>
        <View style={styles.summaryCell}>
          <Text style={styles.summaryLabel}>TOTAL EARNINGS</Text>
          <Text style={styles.summaryValue}>
            ₦{Math.round(totalKobo / 100).toLocaleString()}
          </Text>
        </View>
        <View style={styles.summaryDivider} />
        <View style={styles.summaryCell}>
          <Text style={styles.summaryLabel}>COMPLETED TRIPS</Text>
          <Text style={styles.summaryValue}>{completedCount}</Text>
        </View>
      </HairlineSurface>

      {loading ? (
        <View style={styles.loadingWrap}>
          <ActivityIndicator size="small" color={NITOSI_COLORS.obsidian} />
          <Text style={NITOSI_TYPOGRAPHY.helper}>Loading completed trips…</Text>
        </View>
      ) : error && deliveries.length === 0 ? (
        <HairlineSurface style={styles.emptyCard}>
          <Text style={NITOSI_TYPOGRAPHY.titleSection}>Unable to Load Earnings</Text>
          <Text style={[NITOSI_TYPOGRAPHY.body, styles.emptyBody]}>{error}</Text>
          <ActionButton
            label="Retry"
            onPress={() => {
              loadData().catch(() => {});
            }}
            variant="primary"
            size="sm"
            style={styles.retryBtn}
          />
        </HairlineSurface>
      ) : deliveries.length === 0 ? (
        <HairlineSurface style={styles.emptyCard}>
          <Text style={NITOSI_TYPOGRAPHY.titleSection}>No Completed Deliveries Yet</Text>
          <Text style={[NITOSI_TYPOGRAPHY.body, styles.emptyBody]}>
            Go online from the dispatch map to receive your first food or pharmacy offer in Osogbo.
          </Text>
        </HairlineSurface>
      ) : (
        <View style={styles.listSection}>
          <SectionHeader title={`Trip Ledger (${deliveries.length})`} />
          <View style={styles.listCard}>
            {deliveries.map((item, idx) => {
              const isLast = idx === deliveries.length - 1;
              return (
                <View key={item.deliveryId} style={[styles.rowItem, isLast && styles.rowItemLast]}>
                  <View style={styles.rowTop}>
                    <Text style={styles.orderCode}>{item.orderNumber}</Text>
                    <Text style={styles.earningsText}>
                      ₦{Math.round(item.earningsKobo / 100).toLocaleString()}
                    </Text>
                  </View>
                  <Text style={styles.businessName}>{item.businessName}</Text>
                  <Text style={styles.metaText}>
                    {item.orderCategory} · {item.deliveryArea} · {item.status}
                  </Text>
                  {item.completedAt ? (
                    <Text style={styles.dateText}>
                      {new Date(item.completedAt).toLocaleString()}
                    </Text>
                  ) : null}
                </View>
              );
            })}
          </View>
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: NITOSI_COLORS.bone },
  container: { padding: NITOSI_SPACING.xl, paddingBottom: 42 },
  summaryStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: NITOSI_SPACING.xl,
    paddingVertical: 16,
  },
  summaryCell: {
    flex: 1,
  },
  summaryDivider: {
    width: 1,
    height: 36,
    backgroundColor: NITOSI_COLORS.border,
    marginHorizontal: 14,
  },
  summaryLabel: {
    ...NITOSI_TYPOGRAPHY.eyebrow,
    fontSize: 10,
    color: NITOSI_COLORS.muted,
  },
  summaryValue: {
    ...NITOSI_TYPOGRAPHY.metricLg,
    marginTop: 4,
  },
  loadingWrap: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    paddingVertical: 32,
  },
  emptyCard: {
    gap: 8,
  },
  emptyBody: {
    color: NITOSI_COLORS.charcoal,
  },
  retryBtn: {
    alignSelf: 'flex-start',
    marginTop: 6,
  },
  listSection: {
    marginTop: 2,
  },
  listCard: {
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: NITOSI_RADII.lg,
    overflow: 'hidden',
  },
  rowItem: {
    paddingHorizontal: 15,
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: NITOSI_COLORS.border,
  },
  rowItemLast: {
    borderBottomWidth: 0,
  },
  rowTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  orderCode: {
    ...NITOSI_TYPOGRAPHY.eyebrow,
    fontSize: 11,
  },
  earningsText: {
    ...NITOSI_TYPOGRAPHY.metric,
    fontSize: 16.5,
  },
  businessName: {
    ...NITOSI_TYPOGRAPHY.cardTitle,
    marginTop: 3,
  },
  metaText: {
    ...NITOSI_TYPOGRAPHY.helper,
    color: NITOSI_COLORS.charcoal,
    marginTop: 2,
  },
  dateText: {
    ...NITOSI_TYPOGRAPHY.helper,
    fontSize: 11.5,
    marginTop: 3,
  },
});
