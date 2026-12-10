import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { NITOSI_COLORS } from '../theme/tokens';
import { riderApi } from '../lib/api';
import { useNotify } from '../notifications';
import type { RiderDeliveryHistoryItem } from '../types';

interface HistoryEarningsScreenProps {
  onBack: () => void;
}

export function HistoryEarningsScreen({ onBack }: HistoryEarningsScreenProps) {
  const notify = useNotify();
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
    <ScrollView style={styles.root} contentContainerStyle={styles.container}>
      <TouchableOpacity onPress={onBack}>
        <Text style={styles.backLink}>← Back to Dispatch Map</Text>
      </TouchableOpacity>

      <Text style={styles.title}>Deliveries & Earnings</Text>
      <Text style={styles.subtitle}>
        Recorded server-side totals from your completed Nítòsí Osogbo orders.
      </Text>

      <View style={styles.summaryRow}>
        <View style={styles.summaryCard}>
          <Text style={styles.summaryLabel}>TOTAL EARNINGS</Text>
          <Text style={styles.summaryValue}>₦{Math.round(totalKobo / 100).toLocaleString()}</Text>
        </View>
        <View style={styles.summaryCard}>
          <Text style={styles.summaryLabel}>COMPLETED TRIPS</Text>
          <Text style={styles.summaryValue}>{completedCount}</Text>
        </View>
      </View>

      {loading ? (
        <ActivityIndicator color={NITOSI_COLORS.obsidian} style={{ marginTop: 24 }} />
      ) : error && deliveries.length === 0 ? (
        <View style={styles.emptyCard}>
          <Text style={styles.emptyTitle}>Unable to Load Earnings</Text>
          <Text style={styles.emptyBody}>{error}</Text>
          <TouchableOpacity
            style={styles.retryBtn}
            onPress={() => {
              loadData().catch(() => {});
            }}
          >
            <Text style={styles.retryBtnText}>Retry</Text>
          </TouchableOpacity>
        </View>
      ) : deliveries.length === 0 ? (
        <View style={styles.emptyCard}>
          <Text style={styles.emptyTitle}>No Completed Deliveries Yet</Text>
          <Text style={styles.emptyBody}>
            Go online from the operational map to receive your first food or pharmacy offer in Osogbo.
          </Text>
        </View>
      ) : (
        deliveries.map((item) => (
          <View key={item.deliveryId} style={styles.rowCard}>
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
        ))
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: NITOSI_COLORS.bone },
  container: { padding: 20, paddingBottom: 40 },
  backLink: { color: NITOSI_COLORS.terracotta, fontWeight: '700', fontSize: 14, marginBottom: 14 },
  title: { fontSize: 26, fontWeight: '700', color: NITOSI_COLORS.obsidian },
  subtitle: { fontSize: 13, color: NITOSI_COLORS.charcoal, marginTop: 4, marginBottom: 16 },
  summaryRow: { flexDirection: 'row', gap: 10, marginBottom: 16 },
  summaryCard: {
    flex: 1,
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 10,
    padding: 14,
  },
  summaryLabel: { fontSize: 10, fontWeight: '700', letterSpacing: 1, color: NITOSI_COLORS.muted },
  summaryValue: { fontSize: 22, fontWeight: '800', color: NITOSI_COLORS.obsidian, marginTop: 4 },
  emptyCard: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 10,
    padding: 20,
  },
  emptyTitle: { fontSize: 16, fontWeight: '700', color: NITOSI_COLORS.obsidian, marginBottom: 4 },
  emptyBody: { fontSize: 13, lineHeight: 19, color: NITOSI_COLORS.charcoal },
  retryBtn: {
    marginTop: 12,
    alignSelf: 'flex-start',
    backgroundColor: NITOSI_COLORS.obsidian,
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  retryBtnText: { color: NITOSI_COLORS.bone, fontWeight: '700', fontSize: 13 },
  rowCard: {
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 8,
    padding: 14,
    marginBottom: 10,
  },
  rowTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  orderCode: { fontSize: 12, fontWeight: '700', color: NITOSI_COLORS.terracotta },
  earningsText: { fontSize: 16, fontWeight: '800', color: NITOSI_COLORS.obsidian },
  businessName: { fontSize: 15, fontWeight: '700', color: NITOSI_COLORS.obsidian, marginTop: 4 },
  metaText: { fontSize: 12, color: NITOSI_COLORS.charcoal, marginTop: 2 },
  dateText: { fontSize: 11, color: NITOSI_COLORS.muted, marginTop: 4 },
});
