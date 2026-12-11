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
import { AlertTriangle, WifiOff, Navigation2, Clock, RefreshCw, User, Terminal } from 'lucide-react-native';
import { MAPLIBRE_STYLE_URL, NITOSI_COLORS, OSOGBO_DEFAULT_CENTER } from '../theme/tokens';
import { riderApi } from '../lib/api';
import { logMobileDiagnostic, recordMobileGpsTelemetry } from '../lib/diagnostics';
import { useNotify } from '../notifications';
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
    realtimeConnected ? 'Live Dispatch Connected' : 'Polling Mode (6s)',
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
      <View style={styles.topOverlay}>
        <View style={styles.statusHeaderCard}>
          <View style={styles.headerRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.kicker}>OSOGBO DISPATCH · {rider.operatingArea.toUpperCase()}</Text>
              <Text style={styles.stateTitle}>
                {isOnline ? 'Online & Listening for Orders' : 'Currently Offline'}
              </Text>
              <Text style={styles.metaText}>{subtitleText}</Text>
              {isOnline && lastSyncLabel ? (
                <Text style={styles.gpsSyncText}>
                  GPS synced at {lastSyncLabel}
                  {realGpsFix ? ` · ±${Math.round(realGpsFix.accuracy)}m` : ''}
                </Text>
              ) : null}
            </View>
            <View style={styles.headerActionsCol}>
              <TouchableOpacity style={styles.sosBtn} onPress={onOpenSos} accessibilityLabel="Emergency SOS Beacon">
                <AlertTriangle size={18} color={NITOSI_COLORS.white} />
                <Text style={styles.sosBtnText}>SOS</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.logsBtn}
                onPress={onOpenDevTools}
                accessibilityLabel="Open Rider DevTools Logs"
              >
                <Terminal size={13} color={NITOSI_COLORS.obsidian} />
                <Text style={styles.logsBtnText}>DevTools</Text>
              </TouchableOpacity>
            </View>
          </View>

          {(!networkConnected || !gpsAvailable || Boolean(gpsWarning) || queuedActionCount > 0) && (
            <View style={styles.alertStrip}>
              <WifiOff size={15} color={NITOSI_COLORS.red} />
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
      <View style={styles.bottomSheet}>
        {pendingOffers.length > 0 ? (
          <View style={styles.offersStackWrap}>
            <View style={styles.offersHeaderRow}>
              <Text style={styles.offersHeaderText}>
                {pendingOffers.length} Pending Delivery Offer{pendingOffers.length > 1 ? 's' : ''}
              </Text>
              <TouchableOpacity
                style={styles.syncChipBtn}
                onPress={() => onSyncGpsAndJobs().catch(() => {})}
                disabled={syncingGps}
              >
                <RefreshCw size={12} color={NITOSI_COLORS.obsidian} />
                <Text style={styles.syncChipText}>{syncingGps ? 'Syncing…' : 'Sync GPS & Jobs'}</Text>
              </TouchableOpacity>
            </View>
            <ScrollView style={styles.offersListScroll} contentContainerStyle={styles.offersListContent}>
              {pendingOffers.map((offer) => (
                <TouchableOpacity
                  key={offer.id}
                  style={[styles.offerBanner, offer.isEmergencyRescue && styles.offerBannerRescue]}
                  onPress={() => onOpenOffer(offer)}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={styles.offerBannerKicker}>
                      {offer.isEmergencyRescue
                        ? 'EMERGENCY RESCUE OFFER'
                        : offer.dispatchSource === 'MANUAL_ADMIN'
                          ? `${offer.orderNumber} · MANUAL ADMIN DISPATCH`
                          : `${offer.orderNumber} · WAVE ${offer.dispatchWave}`}
                    </Text>
                    <Text style={styles.offerBannerTitle}>
                      {offer.pickupBusinessName} → {offer.dropoffArea}
                    </Text>
                    <Text style={styles.offerBannerMeta}>
                      {Math.max(1, Math.round(offer.estimatedPickupSeconds / 60))} min pickup · ₦
                      {Math.round(offer.estimatedEarningsKobo / 100).toLocaleString()}
                    </Text>
                  </View>
                  <Text style={styles.offerReviewCta}>Review</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
          </View>
        ) : (
          <View style={styles.waitingCard}>
            <Navigation2 size={16} color={NITOSI_COLORS.charcoal} style={{ marginTop: 2 }} />
            <View style={{ flex: 1, gap: 8 }}>
              <Text style={styles.waitingText}>
                {isOnline
                  ? 'Road-ETA dispatch active across Osogbo. Offers appear automatically when a kitchen or verified pharmacy releases an order.'
                  : 'Go online when ready to share live GPS and receive nearby Osogbo delivery offers.'}
              </Text>
              {isOnline ? (
                <TouchableOpacity
                  style={styles.refreshGpsBtn}
                  onPress={() => onSyncGpsAndJobs().catch(() => {})}
                  disabled={syncingGps}
                >
                  {syncingGps ? (
                    <ActivityIndicator size="small" color={NITOSI_COLORS.obsidian} />
                  ) : (
                    <>
                      <RefreshCw size={13} color={NITOSI_COLORS.obsidian} />
                      <Text style={styles.refreshGpsBtnText}>Refresh GPS & Check Jobs</Text>
                    </>
                  )}
                </TouchableOpacity>
              ) : null}
            </View>
          </View>
        )}

        <TouchableOpacity
          style={[
            styles.toggleBtn,
            isOnline ? styles.toggleBtnOffline : styles.toggleBtnOnline,
            toggling && { opacity: 0.65 },
          ]}
          onPress={handleToggleAvailability}
          disabled={toggling}
        >
          {toggling ? (
            <ActivityIndicator color={NITOSI_COLORS.bone} />
          ) : (
            <Text style={styles.toggleBtnText}>
              {isOnline ? 'Go Offline (Pause Location & Offers)' : 'Go Online & Start Shift'}
            </Text>
          )}
        </TouchableOpacity>

        <View style={styles.quickNavRow}>
          <TouchableOpacity style={styles.quickNavBtn} onPress={onOpenHistory}>
            <Clock size={16} color={NITOSI_COLORS.obsidian} />
            <Text style={styles.quickNavText}>Deliveries & Earnings</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.quickNavBtn} onPress={onOpenProfile}>
            <User size={16} color={NITOSI_COLORS.obsidian} />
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
  topOverlay: { position: 'absolute', top: 12, left: 14, right: 14 },
  statusHeaderCard: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 10,
    padding: 14,
  },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  kicker: { fontSize: 10, fontWeight: '700', letterSpacing: 1.1, color: NITOSI_COLORS.terracotta },
  stateTitle: { fontSize: 18, fontWeight: '700', color: NITOSI_COLORS.obsidian, marginTop: 2 },
  metaText: { fontSize: 12, color: NITOSI_COLORS.charcoal, marginTop: 2 },
  gpsSyncText: { fontSize: 11, color: NITOSI_COLORS.sageDark, fontWeight: '600', marginTop: 3 },
  headerActionsCol: { gap: 6, alignItems: 'flex-end' },
  sosBtn: {
    backgroundColor: NITOSI_COLORS.red,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  sosBtnText: { color: NITOSI_COLORS.white, fontWeight: '800', fontSize: 13 },
  logsBtn: {
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 6,
    paddingHorizontal: 9,
    paddingVertical: 5,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  logsBtnText: { color: NITOSI_COLORS.obsidian, fontWeight: '700', fontSize: 11 },
  alertStrip: {
    marginTop: 10,
    backgroundColor: NITOSI_COLORS.redBg,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.red,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  alertStripText: { flex: 1, fontSize: 12, color: NITOSI_COLORS.red, fontWeight: '600' },
  bottomSheet: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderTopWidth: 1,
    borderTopColor: NITOSI_COLORS.border,
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 18,
    gap: 10,
  },
  waitingCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 8,
    padding: 12,
  },
  waitingText: { fontSize: 12, lineHeight: 18, color: NITOSI_COLORS.charcoal },
  refreshGpsBtn: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: NITOSI_COLORS.bone,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  refreshGpsBtnText: { fontSize: 12, fontWeight: '700', color: NITOSI_COLORS.obsidian },
  offersStackWrap: { gap: 8 },
  offersHeaderRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  offersHeaderText: { fontSize: 12, fontWeight: '700', color: NITOSI_COLORS.obsidian },
  syncChipBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 6,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  syncChipText: { fontSize: 11, fontWeight: '700', color: NITOSI_COLORS.obsidian },
  offersListScroll: { maxHeight: 205 },
  offersListContent: { gap: 8 },
  offerBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: NITOSI_COLORS.obsidian,
    borderRadius: 8,
    padding: 14,
  },
  offerBannerRescue: {
    backgroundColor: NITOSI_COLORS.red,
  },
  offerBannerKicker: { fontSize: 10, fontWeight: '700', letterSpacing: 1, color: NITOSI_COLORS.sage },
  offerBannerTitle: { fontSize: 15, fontWeight: '700', color: NITOSI_COLORS.bone, marginTop: 2 },
  offerBannerMeta: { fontSize: 12, color: NITOSI_COLORS.boneElevated, marginTop: 2 },
  offerReviewCta: {
    backgroundColor: NITOSI_COLORS.terracotta,
    color: NITOSI_COLORS.white,
    fontWeight: '700',
    fontSize: 13,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 6,
    overflow: 'hidden',
  },
  toggleBtn: {
    borderRadius: 8,
    paddingVertical: 15,
    alignItems: 'center',
  },
  toggleBtnOnline: { backgroundColor: NITOSI_COLORS.obsidian },
  toggleBtnOffline: { backgroundColor: NITOSI_COLORS.terracotta },
  toggleBtnText: { color: NITOSI_COLORS.bone, fontSize: 15, fontWeight: '700' },
  quickNavRow: { flexDirection: 'row', gap: 10 },
  quickNavBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: 8,
    paddingVertical: 12,
  },
  quickNavText: { fontSize: 13, fontWeight: '700', color: NITOSI_COLORS.obsidian },
});
