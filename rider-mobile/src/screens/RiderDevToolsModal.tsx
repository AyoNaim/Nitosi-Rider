import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { X, RefreshCw, Trash2, UploadCloud } from 'lucide-react-native';
import { NITOSI_COLORS } from '../theme/tokens';
import {
  clearMobileDiagnostics,
  flushMobileTelemetryNow,
  getMobileDiagnosticEntries,
  getMobileRuntimeSnapshot,
  subscribeMobileDiagnostics,
  type MobileDiagnosticCategory,
  type MobileDiagnosticEntry,
} from '../lib/diagnostics';
import type { DeliveryOffer, RiderProfile } from '../types';

interface RiderDevToolsModalProps {
  visible: boolean;
  onClose: () => void;
  rider: RiderProfile | null;
  pendingOffers: DeliveryOffer[];
  networkConnected: boolean;
  realtimeConnected: boolean;
  permissionsReady: boolean;
  gpsAvailable: boolean;
  gpsWarning: string | null;
  lastGpsSyncAt: string | null;
  syncedGpsCoords: { latitude: number; longitude: number; accuracy: number } | null;
  onRunSyncTest: () => Promise<void>;
  onCheckOtaUpdate?: () => Promise<{ status: string; message: string }>;
}

type LogFilter = 'ALL' | 'ERRORS' | MobileDiagnosticCategory;

export function RiderDevToolsModal({
  visible,
  onClose,
  rider,
  pendingOffers,
  networkConnected,
  realtimeConnected,
  permissionsReady,
  gpsAvailable,
  gpsWarning,
  lastGpsSyncAt,
  syncedGpsCoords,
  onRunSyncTest,
  onCheckOtaUpdate,
}: RiderDevToolsModalProps) {
  const [entries, setEntries] = useState<MobileDiagnosticEntry[]>(() => getMobileDiagnosticEntries());
  const [runtime, setRuntime] = useState(() => getMobileRuntimeSnapshot());
  const [filter, setFilter] = useState<LogFilter>('ALL');
  const [testingSync, setTestingSync] = useState(false);
  const [checkingOta, setCheckingOta] = useState(false);
  const [shippingLogs, setShippingLogs] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return;
    setEntries(getMobileDiagnosticEntries());
    setRuntime(getMobileRuntimeSnapshot());
    const unsub = subscribeMobileDiagnostics(() => {
      setEntries(getMobileDiagnosticEntries());
      setRuntime(getMobileRuntimeSnapshot());
    });
    return unsub;
  }, [visible]);

  const effectiveCoords = syncedGpsCoords ?? runtime.lastGpsFix;
  const effectiveGpsSyncIso = lastGpsSyncAt ?? runtime.lastGpsUploadAt;
  const gpsAgeSeconds = effectiveGpsSyncIso
    ? Math.max(0, Math.round((Date.now() - Date.parse(effectiveGpsSyncIso)) / 1000))
    : null;

  const flowSteps = useMemo(() => {
    const isSignedIn = Boolean(rider);
    const isApproved = rider?.verificationStatus === 'APPROVED';
    const isOnline = rider?.availabilityStatus === 'ONLINE' || rider?.availabilityStatus === 'ON_DELIVERY';
    const gpsOk = Boolean(gpsAvailable && permissionsReady && effectiveGpsSyncIso && !gpsWarning && (gpsAgeSeconds ?? 999) < 300);

    return [
      {
        label: '1. Signed In Session',
        status: isSignedIn ? 'PASS' : 'FAIL',
        detail: isSignedIn ? `${rider!.fullName} (${rider!.id.slice(0, 8)}…)` : 'No rider token / signed out',
      },
      {
        label: '2. Rider Account Approved',
        status: isApproved ? 'PASS' : 'FAIL',
        detail: rider ? `Status: ${rider.verificationStatus}` : 'Awaiting sign in',
      },
      {
        label: '3. Shift Availability Online',
        status: isOnline ? 'PASS' : 'WARN',
        detail: rider ? `Availability: ${rider.availabilityStatus} (${rider.operationalState})` : 'Offline',
      },
      {
        label: '4. Device GPS & Background Permission',
        status: gpsAvailable && permissionsReady ? 'PASS' : 'FAIL',
        detail: !gpsAvailable
          ? 'Device Location Services OFF'
          : !permissionsReady
            ? 'Missing Always-Allow Background GPS permission'
            : 'Foreground + Background GPS granted',
      },
      {
        label: '5. Live GPS Synced to Server (< 5m)',
        status: gpsOk ? 'PASS' : effectiveGpsSyncIso ? 'WARN' : 'FAIL',
        detail: effectiveCoords
          ? `${effectiveCoords.latitude.toFixed(5)}, ${effectiveCoords.longitude.toFixed(5)} (±${Math.round(effectiveCoords.accuracy)}m) · ${gpsAgeSeconds !== null ? `${gpsAgeSeconds}s ago` : 'unconfirmed'}${gpsWarning ? ` · ${gpsWarning}` : ''}`
          : gpsWarning || runtime.lastGpsError || 'No live GPS coordinate uploaded yet',
      },
      {
        label: '6. Offer Channel & Dispatch Polling',
        status: !networkConnected ? 'FAIL' : pendingOffers.length > 0 ? 'PASS' : 'WARN',
        detail: !networkConnected
          ? 'Device network offline'
          : `${realtimeConnected ? 'Realtime WebSocket LIVE' : `HTTP Polling (${runtime.realtimeStatus})`} · ${pendingOffers.length} offer(s) returned · Last poll ${runtime.lastPollAt ? new Date(runtime.lastPollAt).toLocaleTimeString() : 'pending'}`,
      },
    ] as const;
  }, [
    rider,
    gpsAvailable,
    permissionsReady,
    effectiveGpsSyncIso,
    gpsWarning,
    gpsAgeSeconds,
    effectiveCoords,
    runtime,
    networkConnected,
    pendingOffers.length,
    realtimeConnected,
  ]);

  const filteredEntries = useMemo(() => {
    if (filter === 'ALL') return entries;
    if (filter === 'ERRORS') return entries.filter((e) => e.level === 'error' || e.level === 'warn');
    return entries.filter((e) => e.category === filter);
  }, [entries, filter]);

  const handleRunSyncTest = async () => {
    setTestingSync(true);
    setStatusNotice(null);
    try {
      await onRunSyncTest();
      setStatusNotice('GPS upload & /api/rider/me poll completed — see log below.');
    } catch (err) {
      setStatusNotice(err instanceof Error ? err.message : 'Sync test failed.');
    } finally {
      setTestingSync(false);
    }
  };

  const handleShipLogs = async () => {
    setShippingLogs(true);
    setStatusNotice(null);
    try {
      const sent = await flushMobileTelemetryNow();
      setStatusNotice(sent > 0 ? `Uploaded ${sent} diagnostic log(s) to Admin DevTools.` : 'No pending logs to upload.');
    } finally {
      setShippingLogs(false);
    }
  };

  const handleCheckOta = async () => {
    if (!onCheckOtaUpdate) return;
    setCheckingOta(true);
    setStatusNotice(null);
    try {
      const res = await onCheckOtaUpdate();
      setStatusNotice(`OTA Check: ${res.message}`);
    } catch (err) {
      setStatusNotice(err instanceof Error ? `OTA Check failed: ${err.message}` : 'OTA check failed.');
    } finally {
      setCheckingOta(false);
    }
  };

  if (!visible) return null;

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={styles.root}>
        <View style={styles.header}>
          <View style={{ flex: 1 }}>
            <Text style={styles.kicker}>RIDER DEVTOOLS · CONSOLE &amp; NETWORK</Text>
            <Text style={styles.title}>Live Flow &amp; Error Inspector</Text>
          </View>
          <TouchableOpacity style={styles.closeBtn} onPress={onClose} accessibilityLabel="Close DevTools">
            <X size={20} color={NITOSI_COLORS.obsidian} />
          </TouchableOpacity>
        </View>

        <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
          {/* Action Toolbar */}
          <View style={styles.actionRow}>
            <TouchableOpacity style={styles.primaryActionBtn} onPress={handleRunSyncTest} disabled={testingSync}>
              {testingSync ? (
                <ActivityIndicator size="small" color={NITOSI_COLORS.bone} />
              ) : (
                <>
                  <RefreshCw size={14} color={NITOSI_COLORS.bone} />
                  <Text style={styles.primaryActionText}>Test GPS &amp; Jobs Sync</Text>
                </>
              )}
            </TouchableOpacity>
            {onCheckOtaUpdate ? (
              <TouchableOpacity style={styles.secondaryActionBtn} onPress={handleCheckOta} disabled={checkingOta}>
                <Text style={styles.secondaryActionText}>{checkingOta ? 'Checking…' : 'Check OTA'}</Text>
              </TouchableOpacity>
            ) : null}
            <TouchableOpacity style={styles.secondaryActionBtn} onPress={handleShipLogs} disabled={shippingLogs}>
              <UploadCloud size={14} color={NITOSI_COLORS.obsidian} />
              <Text style={styles.secondaryActionText}>{shippingLogs ? 'Sending…' : 'Send Logs'}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.secondaryActionBtn}
              onPress={() => {
                clearMobileDiagnostics();
                setStatusNotice('Local DevTools buffer cleared.');
              }}
            >
              <Trash2 size={14} color={NITOSI_COLORS.obsidian} />
            </TouchableOpacity>
          </View>

          {statusNotice ? (
            <View style={styles.noticeBanner}>
              <Text style={styles.noticeText}>{statusNotice}</Text>
            </View>
          ) : null}

          {/* Runtime & Environment Card */}
          <View style={styles.sectionCard}>
            <Text style={styles.sectionTitle}>App Build &amp; Environment</Text>
            <Text style={styles.monoLine}>API: {runtime.apiBaseUrl}</Text>
            <Text style={styles.monoLine}>
              OTA Channel: {runtime.updateChannel ?? 'none'} · Runtime: {runtime.runtimeVersion ?? 'unknown'} ·{' '}
              {runtime.otaEnabled ? 'ENABLED' : 'DISABLED'}
            </Text>
            <Text style={styles.monoLine}>
              Bundle Source:{' '}
              {runtime.isEmbeddedLaunch === true
                ? 'EMBEDDED (APK)'
                : runtime.isEmbeddedLaunch === false
                  ? 'OTA DOWNLOADED'
                  : 'DEV / UNKNOWN'}{' '}
              · ID: {runtime.updateId ? runtime.updateId.slice(0, 18) : 'none'}
            </Text>
            <Text style={styles.monoLine}>
              OTA Status: {runtime.otaCheckStatus}
              {runtime.otaLastOutcome ? ` · ${runtime.otaLastOutcome}` : ''}
              {runtime.otaLastError ? ` (${runtime.otaLastError})` : ''}
            </Text>
            <Text style={styles.monoLine}>
              Realtime: {runtime.realtimeMode} ({runtime.realtimeStatus})
              {runtime.realtimeDetail ? ` — ${runtime.realtimeDetail}` : ''}
            </Text>
          </View>

          {/* 6-Step Logic Flow Checklist */}
          <View style={styles.sectionCard}>
            <Text style={styles.sectionTitle}>End-to-End Dispatch Flow Check</Text>
            {flowSteps.map((step) => (
              <View key={step.label} style={styles.flowRow}>
                <View
                  style={[
                    styles.badge,
                    step.status === 'PASS'
                      ? styles.badgePass
                      : step.status === 'WARN'
                        ? styles.badgeWarn
                        : styles.badgeFail,
                  ]}
                >
                  <Text
                    style={[
                      styles.badgeText,
                      step.status === 'PASS'
                        ? styles.badgeTextPass
                        : step.status === 'WARN'
                          ? styles.badgeTextWarn
                          : styles.badgeTextFail,
                    ]}
                  >
                    {step.status}
                  </Text>
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.flowLabel}>{step.label}</Text>
                  <Text style={styles.flowDetail}>{step.detail}</Text>
                </View>
              </View>
            ))}
          </View>

          {/* Filter Bar */}
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filterRow}>
            {(['ALL', 'ERRORS', 'HTTP', 'GPS', 'REALTIME', 'OTA', 'FLOW'] as LogFilter[]).map((item) => (
              <TouchableOpacity
                key={item}
                style={[styles.filterBtn, filter === item && styles.filterBtnActive]}
                onPress={() => setFilter(item)}
              >
                <Text style={[styles.filterText, filter === item && styles.filterTextActive]}>{item}</Text>
              </TouchableOpacity>
            ))}
          </ScrollView>

          {/* Console & Network Log Stream */}
          <View style={styles.consoleBox}>
            <Text style={styles.consoleTitle}>
              Console &amp; Network Stream ({filteredEntries.length})
            </Text>
            {filteredEntries.length === 0 ? (
              <Text style={styles.emptyConsole}>No matching mobile events captured yet.</Text>
            ) : (
              filteredEntries.map((entry) => (
                <View key={entry.id} style={styles.logItem}>
                  <View style={styles.logMetaRow}>
                    <Text
                      style={[
                        styles.logLevelTag,
                        entry.level === 'error'
                          ? styles.logError
                          : entry.level === 'warn'
                            ? styles.logWarn
                            : styles.logInfo,
                      ]}
                    >
                      {entry.level.toUpperCase()} · {entry.category}
                      {typeof entry.statusCode === 'number' ? ` · ${entry.statusCode}` : ''}
                      {typeof entry.durationMs === 'number' ? ` · ${entry.durationMs}ms` : ''}
                    </Text>
                    <Text style={styles.logTime}>
                      {new Date(entry.createdAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                      })}
                    </Text>
                  </View>
                  <Text style={styles.logEvent}>{entry.event}</Text>
                  <Text style={styles.logMessage}>{entry.message}</Text>
                  {entry.details && Object.keys(entry.details).length > 0 ? (
                    <Text style={styles.logDetails}>{JSON.stringify(entry.details)}</Text>
                  ) : null}
                </View>
              ))
            )}
          </View>
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: NITOSI_COLORS.bone },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 18,
    paddingVertical: 14,
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderBottomWidth: 1,
    borderBottomColor: NITOSI_COLORS.border,
  },
  kicker: { fontSize: 10, fontWeight: '800', letterSpacing: 1, color: NITOSI_COLORS.terracotta },
  title: { fontSize: 18, fontWeight: '700', color: NITOSI_COLORS.obsidian, marginTop: 2 },
  closeBtn: {
    padding: 8,
    borderRadius: 8,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
  },
  scroll: { flex: 1 },
  scrollContent: { padding: 16, gap: 12, paddingBottom: 36 },
  actionRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  primaryActionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: NITOSI_COLORS.obsidian,
    borderRadius: 8,
    paddingVertical: 11,
    paddingHorizontal: 12,
  },
  primaryActionText: { color: NITOSI_COLORS.bone, fontSize: 12, fontWeight: '700' },
  secondaryActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 8,
    paddingVertical: 11,
    paddingHorizontal: 12,
  },
  secondaryActionText: { color: NITOSI_COLORS.obsidian, fontSize: 12, fontWeight: '700' },
  noticeBanner: {
    backgroundColor: NITOSI_COLORS.sageBg,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.sageDark,
    borderRadius: 8,
    padding: 10,
  },
  noticeText: { fontSize: 12, fontWeight: '600', color: NITOSI_COLORS.sageDark },
  sectionCard: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 10,
    padding: 12,
    gap: 8,
  },
  sectionTitle: { fontSize: 13, fontWeight: '800', color: NITOSI_COLORS.obsidian },
  monoLine: { fontSize: 11, fontFamily: 'monospace', color: NITOSI_COLORS.charcoal },
  flowRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    paddingTop: 6,
    borderTopWidth: 1,
    borderTopColor: NITOSI_COLORS.border,
  },
  badge: {
    borderRadius: 5,
    paddingHorizontal: 7,
    paddingVertical: 3,
    minWidth: 46,
    alignItems: 'center',
    marginTop: 2,
  },
  badgePass: { backgroundColor: NITOSI_COLORS.sageBg },
  badgeWarn: { backgroundColor: NITOSI_COLORS.amberBg },
  badgeFail: { backgroundColor: NITOSI_COLORS.redBg },
  badgeText: { fontSize: 10, fontWeight: '800' },
  badgeTextPass: { color: NITOSI_COLORS.sageDark },
  badgeTextWarn: { color: NITOSI_COLORS.obsidian },
  badgeTextFail: { color: NITOSI_COLORS.red },
  flowLabel: { fontSize: 12, fontWeight: '700', color: NITOSI_COLORS.obsidian },
  flowDetail: { fontSize: 11, color: NITOSI_COLORS.charcoal, marginTop: 2, lineHeight: 16 },
  filterRow: { flexDirection: 'row', gap: 6, paddingVertical: 2 },
  filterBtn: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 6,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
  },
  filterBtnActive: { backgroundColor: NITOSI_COLORS.obsidian, borderColor: NITOSI_COLORS.obsidian },
  filterText: { fontSize: 11, fontWeight: '700', color: NITOSI_COLORS.charcoal },
  filterTextActive: { color: NITOSI_COLORS.bone },
  consoleBox: {
    backgroundColor: '#1B1B19',
    borderRadius: 10,
    padding: 12,
    gap: 8,
  },
  consoleTitle: { fontSize: 12, fontWeight: '800', color: '#EDE9DF' },
  emptyConsole: { fontSize: 12, color: '#A5A29A', paddingVertical: 10 },
  logItem: {
    borderTopWidth: 1,
    borderTopColor: 'rgba(237, 233, 223, 0.14)',
    paddingTop: 8,
    gap: 2,
  },
  logMetaRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  logLevelTag: { fontSize: 10, fontWeight: '800', fontFamily: 'monospace' },
  logError: { color: '#FF8A80' },
  logWarn: { color: '#FFD180' },
  logInfo: { color: '#A5D6A7' },
  logTime: { fontSize: 10, fontFamily: 'monospace', color: '#9E9B93' },
  logEvent: { fontSize: 11, fontWeight: '700', fontFamily: 'monospace', color: '#F5F2EA' },
  logMessage: { fontSize: 11, color: '#D7D2C5', lineHeight: 16 },
  logDetails: { fontSize: 10, fontFamily: 'monospace', color: '#9E9B93', marginTop: 2 },
});
