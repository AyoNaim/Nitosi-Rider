import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import MapLibreGL from '@maplibre/maplibre-react-native';
import * as Location from 'expo-location';
import {
  AlertTriangle,
  ChevronRight,
  Clock,
  Navigation2,
  RefreshCw,
  Terminal,
  User,
  WifiOff,
} from 'lucide-react-native';
import {
  MAPLIBRE_STYLE_URL,
  NITOSI_COLORS,
  NITOSI_RADII,
  NITOSI_SHADOWS,
  NITOSI_SPACING,
  NITOSI_TYPOGRAPHY,
  OSOGBO_DEFAULT_CENTER,
} from '../theme/tokens';
import { SHOW_DEVELOPER_TOOLS } from '../config/env';
import { riderApi } from '../lib/api';
import { logMobileDiagnostic, recordMobileGpsTelemetry } from '../lib/diagnostics';
import { useNotify } from '../notifications';
import { ActionButton } from '../components/ui';
import type { DeliveryOffer, RiderProfile } from '../types';

MapLibreGL.setAccessToken(null);

interface HomeMapScreenProps {
  rider: RiderProfile;
  pendingOffers: DeliveryOffer[];
  networkConnected: boolean;
  realtimeConnected: boolean;
  queuedActionCount: number;
  gpsAvailable: boolean;
  gpsWarning?: string | null;
  lastGpsSyncAt?: string | null;
  syncedGpsCoords?: {
    latitude: number;
    longitude: number;
    accuracy: number;
  } | null;
  syncingGps?: boolean;
  onRefresh: () => Promise<void>;
  onSyncGpsAndJobs: () => Promise<void>;
  onOpenOffer: (offer: DeliveryOffer) => void;
  onOpenSos: () => void;
  onOpenDevTools: () => void;
  onOpenHistory: () => void;
  onOpenProfile: () => void;
}

export function HomeMapScreen({
  rider,
  pendingOffers,
  networkConnected,
  realtimeConnected,
  queuedActionCount,
  gpsAvailable,
  gpsWarning,
  lastGpsSyncAt,
  syncedGpsCoords,
  syncingGps = false,
  onRefresh,
  onSyncGpsAndJobs,
  onOpenOffer,
  onOpenSos,
  onOpenDevTools,
  onOpenHistory,
  onOpenProfile,
}: HomeMapScreenProps) {
  const notify = useNotify();
  const [coords, setCoords] = useState<[number, number]>(
    syncedGpsCoords ? [syncedGpsCoords.longitude, syncedGpsCoords.latitude] : OSOGBO_DEFAULT_CENTER,
  );
  const [realGpsFix, setRealGpsFix] = useState<{
    latitude: number;
    longitude: number;
    accuracy: number;
  } | null>(syncedGpsCoords ?? null);
  const [toggling, setToggling] = useState(false);

  const isOnline = rider.availabilityStatus === 'ONLINE';
  const hasActiveDelivery = rider.availabilityStatus === 'ON_DELIVERY';

  useEffect(() => {
    if (syncedGpsCoords) {
      setCoords([syncedGpsCoords.longitude, syncedGpsCoords.latitude]);
      setRealGpsFix(syncedGpsCoords);
    }
  }, [syncedGpsCoords?.latitude, syncedGpsCoords?.longitude, syncedGpsCoords?.accuracy]);

  useEffect(() => {
    let active = true;
    Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced })
      .then((pos) => {
        if (!active || (pos.coords.latitude === 0 && pos.coords.longitude === 0)) return;
        setCoords([pos.coords.longitude, pos.coords.latitude]);
        setRealGpsFix({
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          accuracy: pos.coords.accuracy ?? 18,
        });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const handleToggleAvailability = async () => {
    notify.dismissByKey('availability-error');
    if (hasActiveDelivery) {
      notify.warning('Complete your active delivery before going offline.', {
        dedupeKey: 'availability-error',
      });
      return;
    }

    setToggling(true);
    try {
      if (isOnline) {
        await riderApi.goOffline();
        await onRefresh();
        notify.info('You are now offline.', { dedupeKey: 'availability' });
      } else {
        const fg = await Location.getForegroundPermissionsAsync();
        const bg = await Location.getBackgroundPermissionsAsync();
        if (fg.status !== 'granted' || bg.status !== 'granted') {
          notify.warning('Foreground and background location permissions are required to go online.', {
            dedupeKey: 'availability-error',
          });
          return;
        }
        let current = await Location.getCurrentPositionAsync({
          accuracy: Location.Accuracy.Balanced,
        }).catch(() => null);

        if (
          !current ||
          (current.coords.latitude === 0 && current.coords.longitude === 0) ||
          (current.coords.accuracy ?? 999) > 150 ||
          (typeof current.timestamp === 'number' && Date.now() - current.timestamp > 45_000)
        ) {
          const highFix = await Location.getCurrentPositionAsync({
            accuracy: Location.Accuracy.High,
          }).catch(() => null);
          if (highFix && !(highFix.coords.latitude === 0 && highFix.coords.longitude === 0)) {
            current = highFix;
          }
        }

        if (!current) {
          current = await Location.getLastKnownPositionAsync().catch(() => null);
        }

        let lat = current?.coords.latitude;
        let lng = current?.coords.longitude;
        let acc = current?.coords.accuracy ?? 18;
        if (lat !== undefined && lng !== undefined && !(lat === 0 && lng === 0)) {
          setCoords([lng, lat]);
          setRealGpsFix({ latitude: lat, longitude: lng, accuracy: acc });
        } else if (realGpsFix) {
          lat = realGpsFix.latitude;
          lng = realGpsFix.longitude;
          acc = realGpsFix.accuracy;
        } else {
          lat = undefined;
          lng = undefined;
        }

        // Never fall back to hardcoded OSOGBO_DEFAULT_CENTER coordinates when genuine GPS is absent
        if (lat !== undefined && lng !== undefined) {
          recordMobileGpsTelemetry({
            fix: {
              latitude: lat,
              longitude: lng,
              accuracy: acc,
              recordedAt: new Date().toISOString(),
              source: 'go_online',
            },
          });
        }
        await riderApi.goOnline(
          lat !== undefined && lng !== undefined
            ? {
                locationPermissionGranted: true,
                latitude: lat,
                longitude: lng,
                accuracyMeters: acc,
              }
            : {
                locationPermissionGranted: true,
              },
        );
        logMobileDiagnostic({
          level: lat !== undefined && lng !== undefined ? 'info' : 'warn',
          category: 'FLOW',
          event: 'rider_toggled_online',
          message:
            lat !== undefined && lng !== undefined
              ? `Rider went ONLINE with GPS ±${Math.round(acc)}m`
              : 'Rider went ONLINE without initial GPS fix',
          details: { hasGpsFix: lat !== undefined && lng !== undefined, accuracyMeters: Math.round(acc) },
        });
        await onRefresh();
        notify.success('You are now online.', { dedupeKey: 'availability', haptic: true });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to change availability status.';
      notify.error(msg, {
        title: 'Availability update failed',
        dedupeKey: 'availability-error',
        haptic: true,
        action: {
          label: 'Retry',
          onPress: () => {
            handleToggleAvailability().catch(() => {});
          },
        },
      });
    } finally {
      setToggling(false);
    }
  };

  const subtitleText = [
    rider.fullName,
    rider.plateNumber?.trim() || null,
    realtimeConnected ? 'Live dispatch active' : 'Auto-sync active',
  ]
    .filter(Boolean)
    .join(' · ');

  const lastSyncLabel = lastGpsSyncAt
    ? new Date(lastGpsSyncAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : null;

  return (
    <View style={styles.root}>
      <MapLibreGL.MapView
        style={styles.map}
        mapStyle={MAPLIBRE_STYLE_URL}
        attributionEnabled
        attributionPosition={{ bottom: 8, left: 8 }}
        logoEnabled={false}
      >
        <MapLibreGL.Camera
          zoomLevel={13.5}
          centerCoordinate={coords}
          animationMode="flyTo"
          animationDuration={700}
        />
        <MapLibreGL.UserLocation visible androidRenderMode="gps" />
        <MapLibreGL.PointAnnotation id="rider-current" coordinate={coords}>
          <View style={[styles.riderMarker, isOnline ? styles.riderMarkerOnline : styles.riderMarkerOffline]} />
        </MapLibreGL.PointAnnotation>
      </MapLibreGL.MapView>

      {/* Top Operational Status Header */}
      <View style={styles.topOverlay} pointerEvents="box-none">
        <View style={[styles.statusHeaderCard, NITOSI_SHADOWS.floating]}>
          <View style={styles.headerRow}>
            <View style={styles.headerInfoCol}>
              <View style={styles.kickerRow}>
                <View
                  style={[
                    styles.statusDot,
                    isOnline ? styles.statusDotOnline : styles.statusDotOffline,
                  ]}
                />
                <Text style={styles.kicker} numberOfLines={1}>
                  OSOGBO · {rider.operatingArea.toUpperCase()}
                </Text>
              </View>

              <Text style={styles.stateTitle} numberOfLines={1}>
                {isOnline ? 'Online & Listening' : 'Currently Offline'}
              </Text>

              <Text style={styles.metaText} numberOfLines={1}>
                {subtitleText}
              </Text>

              {isOnline && lastSyncLabel ? (
                <Text style={styles.gpsSyncText} numberOfLines={1}>
                  GPS synced {lastSyncLabel}
                  {realGpsFix ? ` · ±${Math.round(realGpsFix.accuracy)}m` : ''}
                </Text>
              ) : null}
            </View>

            <View style={styles.headerActionsCol}>
              <TouchableOpacity
                style={styles.sosBtn}
                onPress={onOpenSos}
                activeOpacity={0.85}
                accessibilityRole="button"
                accessibilityLabel="Emergency SOS Beacon"
              >
                <AlertTriangle size={16} color={NITOSI_COLORS.white} strokeWidth={2.3} />
                <Text style={styles.sosBtnText}>SOS</Text>
              </TouchableOpacity>

              {SHOW_DEVELOPER_TOOLS ? (
                <TouchableOpacity
                  style={styles.logsBtn}
                  onPress={onOpenDevTools}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityLabel="Open Rider DevTools Logs"
                >
                  <Terminal size={13} color={NITOSI_COLORS.obsidian} />
                  <Text style={styles.logsBtnText}>DevTools</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          </View>

          {(!networkConnected || !gpsAvailable || Boolean(gpsWarning) || queuedActionCount > 0) && (
            <View style={styles.alertStrip}>
              <WifiOff size={15} color={NITOSI_COLORS.red} strokeWidth={2.2} />
              <Text style={styles.alertStripText}>
                {!networkConnected
                  ? 'No mobile data — preserving rider state for automatic reconnect.'
                  : !gpsAvailable
                    ? 'GPS signal weak or disabled — enable location services to stay eligible.'
                    : gpsWarning
                      ? gpsWarning
                      : `${queuedActionCount} offline action(s) queued to sync with server.`}
              </Text>
            </View>
          )}
        </View>
      </View>

      {/* Bottom Operational Control Sheet */}
      <View style={[styles.bottomSheet, NITOSI_SHADOWS.sheet]}>
        <View style={styles.sheetHandle} />

        {pendingOffers.length > 0 ? (
          <View style={styles.offersStackWrap}>
            <View style={styles.offersHeaderRow}>
              <Text style={styles.offersHeaderText}>
                {pendingOffers.length} Pending Offer{pendingOffers.length > 1 ? 's' : ''}
              </Text>
              <TouchableOpacity
                style={styles.syncInlineBtn}
                onPress={() => onSyncGpsAndJobs().catch(() => {})}
                disabled={syncingGps}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                accessibilityRole="button"
                accessibilityLabel="Sync GPS and Jobs"
              >
                {syncingGps ? (
                  <ActivityIndicator size="small" color={NITOSI_COLORS.obsidian} />
                ) : (
                  <RefreshCw size={13} color={NITOSI_COLORS.obsidian} />
                )}
                <Text style={styles.syncInlineText}>
                  {syncingGps ? 'Syncing…' : 'Sync GPS & Jobs'}
                </Text>
              </TouchableOpacity>
            </View>

            <ScrollView style={styles.offersListScroll} contentContainerStyle={styles.offersListContent}>
              {pendingOffers.map((offer) => {
                const pickupMins = Math.max(1, Math.round(offer.estimatedPickupSeconds / 60));
                const earnings = Math.round(offer.estimatedEarningsKobo / 100).toLocaleString();
                return (
                  <TouchableOpacity
                    key={offer.id}
                    activeOpacity={0.88}
                    style={[styles.offerCard, offer.isEmergencyRescue && styles.offerCardRescue]}
                    onPress={() => onOpenOffer(offer)}
                    accessibilityRole="button"
                    accessibilityLabel={`Review offer from ${offer.pickupBusinessName}`}
                  >
                    <View style={styles.offerCardBody}>
                      <Text
                        style={[
                          styles.offerCardKicker,
                          offer.isEmergencyRescue && styles.offerCardKickerRescue,
                        ]}
                      >
                        {offer.isEmergencyRescue
                          ? 'EMERGENCY RESCUE OFFER'
                          : offer.dispatchSource === 'MANUAL_ADMIN'
                            ? `${offer.orderNumber} · ASSIGNED DISPATCH`
                            : `${offer.orderNumber} · WAVE ${offer.dispatchWave}`}
                      </Text>
                      <Text style={styles.offerCardTitle} numberOfLines={1}>
                        {offer.pickupBusinessName} → {offer.dropoffArea}
                      </Text>
                      <Text style={styles.offerCardMeta}>
                        {pickupMins} min pickup · ₦{earnings}
                      </Text>
                    </View>
                    <View style={styles.offerReviewCta}>
                      <Text style={styles.offerReviewText}>Review</Text>
                      <ChevronRight size={15} color={NITOSI_COLORS.white} strokeWidth={2.4} />
                    </View>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>
        ) : (
          <View style={styles.waitingBlock}>
            <View style={styles.waitingHeaderRow}>
              <Navigation2 size={16} color={isOnline ? NITOSI_COLORS.sageDark : NITOSI_COLORS.muted} />
              <Text style={styles.waitingText}>
                {isOnline
                  ? 'Dispatch is active across Osogbo. New kitchen & pharmacy jobs appear automatically.'
                  : 'Go online when ready to share live GPS and accept delivery requests in Osogbo.'}
              </Text>
            </View>

            {isOnline ? (
              <TouchableOpacity
                style={styles.refreshGpsBtn}
                onPress={() => onSyncGpsAndJobs().catch(() => {})}
                disabled={syncingGps}
                activeOpacity={0.8}
                accessibilityRole="button"
                accessibilityLabel="Refresh GPS and check available jobs"
              >
                {syncingGps ? (
                  <ActivityIndicator size="small" color={NITOSI_COLORS.obsidian} />
                ) : (
                  <RefreshCw size={14} color={NITOSI_COLORS.obsidian} />
                )}
                <Text style={styles.refreshGpsBtnText}>
                  {syncingGps ? 'Refreshing GPS…' : 'Refresh GPS & Check Jobs'}
                </Text>
              </TouchableOpacity>
            ) : null}
          </View>
        )}

        <ActionButton
          label={isOnline ? 'Go Offline (Pause Shift)' : 'Go Online & Start Shift'}
          onPress={handleToggleAvailability}
          variant={isOnline ? 'accent' : 'primary'}
          loading={toggling}
        />

        <View style={styles.quickNavRow}>
          <TouchableOpacity
            style={styles.quickNavBtn}
            onPress={onOpenHistory}
            activeOpacity={0.8}
            accessibilityRole="button"
            accessibilityLabel="Deliveries and Earnings"
          >
            <Clock size={16} color={NITOSI_COLORS.obsidian} strokeWidth={2.1} />
            <Text style={styles.quickNavText}>Deliveries & Earnings</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.quickNavBtn}
            onPress={onOpenProfile}
            activeOpacity={0.8}
            accessibilityRole="button"
            accessibilityLabel="Rider Profile"
          >
            <User size={16} color={NITOSI_COLORS.obsidian} strokeWidth={2.1} />
            <Text style={styles.quickNavText}>Rider Profile</Text>
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: NITOSI_COLORS.bone },
  map: { flex: 1 },
  riderMarker: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 3,
    borderColor: NITOSI_COLORS.white,
  },
  riderMarkerOnline: { backgroundColor: NITOSI_COLORS.sageDark },
  riderMarkerOffline: { backgroundColor: NITOSI_COLORS.charcoal },

  topOverlay: {
    position: 'absolute',
    top: 12,
    left: 14,
    right: 14,
  },
  statusHeaderCard: {
    backgroundColor: 'rgba(255, 255, 255, 0.96)',
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: NITOSI_RADII.lg,
    paddingHorizontal: 15,
    paddingVertical: 13,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  headerInfoCol: {
    flex: 1,
    minWidth: 0,
  },
  kickerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  statusDotOnline: { backgroundColor: NITOSI_COLORS.sageDark },
  statusDotOffline: { backgroundColor: NITOSI_COLORS.muted },
  kicker: {
    ...NITOSI_TYPOGRAPHY.eyebrow,
    fontSize: 10.5,
  },
  stateTitle: {
    ...NITOSI_TYPOGRAPHY.titleSection,
    marginTop: 2,
  },
  metaText: {
    ...NITOSI_TYPOGRAPHY.helper,
    color: NITOSI_COLORS.charcoal,
    marginTop: 2,
  },
  gpsSyncText: {
    fontSize: 11.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    color: NITOSI_COLORS.sageDark,
    marginTop: 3,
  },
  headerActionsCol: {
    gap: 6,
    alignItems: 'flex-end',
    flexShrink: 0,
  },
  sosBtn: {
    minHeight: 44,
    minWidth: 74,
    backgroundColor: NITOSI_COLORS.red,
    borderRadius: NITOSI_RADII.md,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  sosBtnText: {
    color: NITOSI_COLORS.white,
    fontWeight: '800',
    fontSize: 13,
    letterSpacing: 0.4,
  },
  logsBtn: {
    minHeight: 34,
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    borderRadius: NITOSI_RADII.sm,
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  logsBtnText: {
    color: NITOSI_COLORS.obsidian,
    fontWeight: '700',
    fontSize: 11.5,
  },
  alertStrip: {
    marginTop: 10,
    backgroundColor: NITOSI_COLORS.redBg,
    borderWidth: 1,
    borderColor: 'rgba(184, 51, 42, 0.3)',
    borderRadius: NITOSI_RADII.sm,
    paddingHorizontal: 10,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  alertStripText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 16,
    color: NITOSI_COLORS.red,
    fontWeight: '600',
  },

  bottomSheet: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderTopWidth: 1,
    borderTopColor: NITOSI_COLORS.border,
    borderTopLeftRadius: NITOSI_RADII.xl,
    borderTopRightRadius: NITOSI_RADII.xl,
    paddingHorizontal: NITOSI_SPACING.lg,
    paddingTop: 10,
    paddingBottom: 18,
    gap: 11,
  },
  sheetHandle: {
    alignSelf: 'center',
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: NITOSI_COLORS.borderStrong,
    marginBottom: 2,
  },
  waitingBlock: {
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: NITOSI_RADII.md,
    padding: 13,
    gap: 10,
  },
  waitingHeaderRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  waitingText: {
    flex: 1,
    ...NITOSI_TYPOGRAPHY.body,
    fontSize: 13,
    lineHeight: 18,
  },
  refreshGpsBtn: {
    alignSelf: 'flex-start',
    minHeight: 40,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    borderRadius: NITOSI_RADII.sm,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  refreshGpsBtnText: {
    fontSize: 12.5,
    fontWeight: '700',
    color: NITOSI_COLORS.obsidian,
  },

  offersStackWrap: { gap: 8 },
  offersHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 2,
  },
  offersHeaderText: {
    ...NITOSI_TYPOGRAPHY.label,
    fontSize: 13,
  },
  syncInlineBtn: {
    minHeight: 36,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    borderRadius: NITOSI_RADII.sm,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  syncInlineText: {
    fontSize: 12,
    fontWeight: '700',
    color: NITOSI_COLORS.obsidian,
  },
  offersListScroll: { maxHeight: 204 },
  offersListContent: { gap: 8 },
  offerCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: NITOSI_COLORS.obsidian,
    borderRadius: NITOSI_RADII.md,
    padding: 14,
  },
  offerCardRescue: {
    backgroundColor: NITOSI_COLORS.red,
  },
  offerCardBody: {
    flex: 1,
    minWidth: 0,
  },
  offerCardKicker: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.9,
    color: NITOSI_COLORS.sage,
  },
  offerCardKickerRescue: {
    color: NITOSI_COLORS.white,
  },
  offerCardTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: NITOSI_COLORS.boneElevated,
    marginTop: 2,
  },
  offerCardMeta: {
    fontSize: 12.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    color: 'rgba(245, 242, 234, 0.85)',
    marginTop: 3,
  },
  offerReviewCta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: NITOSI_COLORS.terracotta,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: NITOSI_RADII.sm,
  },
  offerReviewText: {
    color: NITOSI_COLORS.white,
    fontWeight: '700',
    fontSize: 13,
  },

  quickNavRow: {
    flexDirection: 'row',
    gap: 10,
  },
  quickNavBtn: {
    flex: 1,
    minHeight: 46,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    borderRadius: NITOSI_RADII.md,
    paddingVertical: 11,
    paddingHorizontal: 10,
  },
  quickNavText: {
    fontSize: 13,
    fontWeight: '700',
    color: NITOSI_COLORS.obsidian,
  },
});
