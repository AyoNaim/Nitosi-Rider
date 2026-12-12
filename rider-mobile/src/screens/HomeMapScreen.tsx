import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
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
  NITOSI_FONTS,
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
import { ActionButton, HairlineDivider } from '../components/ui';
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
      setCoords((prev) =>
        Math.abs(prev[0] - syncedGpsCoords.longitude) < 1e-6 &&
        Math.abs(prev[1] - syncedGpsCoords.latitude) < 1e-6
          ? prev
          : [syncedGpsCoords.longitude, syncedGpsCoords.latitude],
      );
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
    if (toggling) return;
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
        await notify.promise(
          async () => {
            await riderApi.goOffline();
            await onRefresh();
          },
          {
            loading: 'Pausing shift…',
            success: 'You are now offline.',
            error: (err) => ({
              message: err instanceof Error ? err.message : 'Unable to change availability status.',
              action: {
                label: 'Retry',
                onPress: () => {
                  handleToggleAvailability().catch(() => {});
                },
              },
            }),
          },
          {
            dedupeKey: 'availability',
            fallbackErrorMessage: 'Unable to go offline right now.',
          },
        );
      } else {
        const fg = await Location.getForegroundPermissionsAsync();
        const bg = await Location.getBackgroundPermissionsAsync();
        if (fg.status !== 'granted' || bg.status !== 'granted') {
          notify.warning('Foreground and background location permissions are required to go online.', {
            dedupeKey: 'availability-error',
          });
          return;
        }

        await notify.promise(
          async () => {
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
              details: {
                hasGpsFix: lat !== undefined && lng !== undefined,
                accuracyMeters: Math.round(acc),
              },
            });

            await onRefresh();
          },
          {
            loading: 'Going online…',
            success: 'You are now online.',
            error: (err) => ({
              message: err instanceof Error ? err.message : 'Unable to go online right now.',
              action: {
                label: 'Retry',
                onPress: () => {
                  handleToggleAvailability().catch(() => {});
                },
              },
            }),
          },
          {
            dedupeKey: 'availability',
            fallbackErrorMessage: 'Unable to change availability status.',
          },
        );
      }
    } catch {
      // Handled visually via notify.promise
    } finally {
      setToggling(false);
    }
  };

  const handleManualSync = async () => {
    if (syncingGps) return;
    try {
      await notify.promise(
        onSyncGpsAndJobs,
        {
          loading: 'Syncing GPS and dispatch queue…',
          success: () =>
            pendingOffers.length > 0
              ? `GPS synced · ${pendingOffers.length} offer${pendingOffers.length > 1 ? 's' : ''} ready`
              : 'GPS synced — dispatch up to date.',
          error: (err) => ({
            message: err instanceof Error ? err.message : 'Unable to sync GPS right now.',
          }),
        },
        {
          dedupeKey: 'manual-gps-sync',
          fallbackErrorMessage: 'Unable to sync GPS right now.',
        },
      );
    } catch {
      // Handled visually via notify.promise
    }
  };

  const lastSyncLabel = lastGpsSyncAt
    ? new Date(lastGpsSyncAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : null;

  const metaSegments = [
    rider.fullName,
    rider.plateNumber?.trim() || null,
    isOnline && lastSyncLabel
      ? `GPS ${lastSyncLabel}${realGpsFix ? ` ±${Math.round(realGpsFix.accuracy)}m` : ''}`
      : realtimeConnected
        ? 'Live dispatch'
        : 'Auto-sync',
  ].filter(Boolean);

  const hasAlert = !networkConnected || !gpsAvailable || Boolean(gpsWarning) || queuedActionCount > 0;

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
          <View
            style={[
              styles.riderMarker,
              isOnline ? styles.riderMarkerOnline : styles.riderMarkerOffline,
            ]}
          />
        </MapLibreGL.PointAnnotation>
      </MapLibreGL.MapView>

      {/* Slim Floating Top Bar — Maximizes Map Viewport */}
      <View style={styles.topOverlay} pointerEvents="box-none">
        <View style={[styles.statusHeaderBar, NITOSI_SHADOWS.floating]}>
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
                {metaSegments.join(' · ')}
              </Text>
            </View>

            <View style={styles.headerActionsCol}>
              <TouchableOpacity
                style={styles.sosBtn}
                onPress={onOpenSos}
                activeOpacity={0.85}
                accessibilityRole="button"
                accessibilityLabel="Emergency SOS Beacon"
              >
                <AlertTriangle size={15} color={NITOSI_COLORS.white} strokeWidth={2.2} />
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
                  <Text style={styles.logsBtnText}>Logs</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          </View>

          {hasAlert ? (
            <View style={styles.alertStrip}>
              <WifiOff size={14} color={NITOSI_COLORS.red} strokeWidth={2.1} />
              <Text style={styles.alertStripText} numberOfLines={2}>
                {!networkConnected
                  ? 'No mobile data — preserving state for reconnect.'
                  : !gpsAvailable
                    ? 'GPS disabled — turn on device Location to receive offers.'
                    : gpsWarning
                      ? gpsWarning
                      : `${queuedActionCount} offline update(s) queued to sync.`}
              </Text>
            </View>
          ) : null}
        </View>
      </View>

      {/* De-Carded Operational Bottom Control Sheet */}
      <View style={[styles.bottomSheet, NITOSI_SHADOWS.sheet]}>
        <View style={styles.sheetHandle} />

        {pendingOffers.length > 0 ? (
          <View style={styles.offersSection}>
            <View style={styles.offersHeaderRow}>
              <Text style={styles.offersHeaderText}>
                {pendingOffers.length} Pending Offer{pendingOffers.length > 1 ? 's' : ''}
              </Text>
              <TouchableOpacity
                style={styles.inlineSyncLink}
                onPress={() => {
                  handleManualSync().catch(() => {});
                }}
                disabled={syncingGps}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                accessibilityRole="button"
                accessibilityLabel="Sync GPS and check jobs"
              >
                {syncingGps ? (
                  <ActivityIndicator size="small" color={NITOSI_COLORS.obsidian} />
                ) : (
                  <RefreshCw size={14} color={NITOSI_COLORS.obsidian} strokeWidth={2} />
                )}
                <Text style={styles.inlineSyncText}>
                  {syncingGps ? 'Syncing…' : 'Sync GPS'}
                </Text>
              </TouchableOpacity>
            </View>

            <ScrollView
              style={styles.offersListScroll}
              contentContainerStyle={styles.offersListContent}
              showsVerticalScrollIndicator={false}
            >
              {pendingOffers.map((offer) => {
                const pickupMins = Math.max(1, Math.round(offer.estimatedPickupSeconds / 60));
                const earnings = Math.round(offer.estimatedEarningsKobo / 100).toLocaleString();
                return (
                  <TouchableOpacity
                    key={offer.id}
                    activeOpacity={0.86}
                    style={[styles.offerRowCard, offer.isEmergencyRescue && styles.offerRowRescue]}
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
                            ? `${offer.orderNumber} · ASSIGNED`
                            : `${offer.orderNumber} · WAVE ${offer.dispatchWave}`}
                      </Text>
                      <Text style={styles.offerCardTitle} numberOfLines={1}>
                        {offer.pickupBusinessName} → {offer.dropoffArea}
                      </Text>
                      <Text style={styles.offerCardMeta}>
                        {pickupMins} min pickup · ₦{earnings}
                      </Text>
                    </View>
                    <View style={styles.offerReviewAction}>
                      <Text style={styles.offerReviewText}>Review</Text>
                      <ChevronRight size={15} color={NITOSI_COLORS.boneElevated} strokeWidth={2.2} />
                    </View>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>
        ) : (
          <View style={styles.dispatchStatusRow}>
            <Navigation2
              size={16}
              color={isOnline ? NITOSI_COLORS.sageDark : NITOSI_COLORS.muted}
              strokeWidth={2}
              style={styles.dispatchStatusIcon}
            />
            <View style={styles.dispatchStatusCopy}>
              <Text style={styles.dispatchStatusPrimary}>
                {isOnline ? 'Listening for Osogbo orders' : 'Shift paused'}
              </Text>
              <Text style={styles.dispatchStatusSecondary}>
                {isOnline
                  ? 'New kitchen and pharmacy offers appear here automatically.'
                  : 'Go online to share live GPS and receive delivery offers.'}
              </Text>
            </View>
            {isOnline ? (
              <TouchableOpacity
                style={styles.inlineSyncLink}
                onPress={() => {
                  handleManualSync().catch(() => {});
                }}
                disabled={syncingGps}
                hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                accessibilityRole="button"
                accessibilityLabel="Sync GPS and check jobs"
              >
                {syncingGps ? (
                  <ActivityIndicator size="small" color={NITOSI_COLORS.obsidian} />
                ) : (
                  <RefreshCw size={14} color={NITOSI_COLORS.obsidian} strokeWidth={2} />
                )}
                <Text style={styles.inlineSyncText}>
                  {syncingGps ? 'Syncing' : 'Sync GPS'}
                </Text>
              </TouchableOpacity>
            ) : null}
          </View>
        )}

        <ActionButton
          label={isOnline ? 'Go Offline (Pause Shift)' : 'Go Online & Start Shift'}
          onPress={() => {
            handleToggleAvailability().catch(() => {});
          }}
          variant={isOnline ? 'accent' : 'primary'}
          loading={toggling}
        />

        <HairlineDivider />

        {/* Clean Hairline-Separated Segmented Footer Navigation */}
        <View style={styles.footerNavRow}>
          <TouchableOpacity
            style={styles.footerNavItem}
            onPress={onOpenHistory}
            activeOpacity={0.72}
            accessibilityRole="button"
            accessibilityLabel="Deliveries and Earnings"
          >
            <Clock size={16} color={NITOSI_COLORS.obsidian} strokeWidth={1.9} />
            <Text style={styles.footerNavText} numberOfLines={1}>
              Deliveries & Earnings
            </Text>
          </TouchableOpacity>

          <View style={styles.footerNavDivider} />

          <TouchableOpacity
            style={styles.footerNavItem}
            onPress={onOpenProfile}
            activeOpacity={0.72}
            accessibilityRole="button"
            accessibilityLabel="Rider Profile"
          >
            <User size={16} color={NITOSI_COLORS.obsidian} strokeWidth={1.9} />
            <Text style={styles.footerNavText} numberOfLines={1}>
              Rider Profile
            </Text>
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
}

const ANDROID_TEXT_BASE = Platform.OS === 'android' ? { includeFontPadding: false } : {};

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
    top: 10,
    left: 14,
    right: 14,
  },
  statusHeaderBar: {
    backgroundColor: 'rgba(255, 255, 255, 0.96)',
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: NITOSI_RADII.md + 2,
    paddingHorizontal: 14,
    paddingVertical: 11,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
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
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  statusDotOnline: { backgroundColor: NITOSI_COLORS.sageDark },
  statusDotOffline: { backgroundColor: NITOSI_COLORS.muted },
  kicker: {
    ...NITOSI_TYPOGRAPHY.eyebrow,
    fontSize: 10.5,
  },
  stateTitle: {
    ...NITOSI_TYPOGRAPHY.titleSection,
    marginTop: 1,
  },
  metaText: {
    ...NITOSI_TYPOGRAPHY.helper,
    fontVariant: ['tabular-nums'],
    color: NITOSI_COLORS.charcoal,
    marginTop: 2,
  },
  headerActionsCol: {
    flexDirection: 'row',
    gap: 6,
    alignItems: 'center',
    flexShrink: 0,
  },
  sosBtn: {
    minHeight: 44,
    minWidth: 68,
    backgroundColor: NITOSI_COLORS.red,
    borderRadius: NITOSI_RADII.sm + 2,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  sosBtnText: {
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.medium,
    color: NITOSI_COLORS.white,
    fontWeight: '700',
    fontSize: 12.5,
    letterSpacing: 0.4,
  },
  logsBtn: {
    minHeight: 44,
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    borderRadius: NITOSI_RADII.sm + 2,
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  logsBtnText: {
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.medium,
    color: NITOSI_COLORS.obsidian,
    fontWeight: '600',
    fontSize: 12,
  },
  alertStrip: {
    marginTop: 9,
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: 'rgba(184, 51, 42, 0.2)',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  alertStripText: {
    ...ANDROID_TEXT_BASE,
    flex: 1,
    fontFamily: NITOSI_FONTS.medium,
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
    paddingBottom: 12,
    gap: 12,
  },
  sheetHandle: {
    alignSelf: 'center',
    width: 34,
    height: 4,
    borderRadius: 2,
    backgroundColor: NITOSI_COLORS.borderStrong,
  },
  dispatchStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 2,
    paddingVertical: 2,
  },
  dispatchStatusIcon: {
    flexShrink: 0,
  },
  dispatchStatusCopy: {
    flex: 1,
    minWidth: 0,
  },
  dispatchStatusPrimary: {
    ...NITOSI_TYPOGRAPHY.cardTitle,
    fontSize: 14.5,
  },
  dispatchStatusSecondary: {
    ...NITOSI_TYPOGRAPHY.helper,
    color: NITOSI_COLORS.charcoal,
    marginTop: 1,
  },
  inlineSyncLink: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    borderRadius: NITOSI_RADII.sm,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    backgroundColor: NITOSI_COLORS.white,
    flexShrink: 0,
  },
  inlineSyncText: {
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 12.5,
    fontWeight: '600',
    color: NITOSI_COLORS.obsidian,
  },

  offersSection: { gap: 8 },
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
  offersListScroll: { maxHeight: 196 },
  offersListContent: { gap: 8 },
  offerRowCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: NITOSI_COLORS.obsidian,
    borderRadius: NITOSI_RADII.md,
    borderLeftWidth: 3,
    borderLeftColor: NITOSI_COLORS.terracotta,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  offerRowRescue: {
    backgroundColor: NITOSI_COLORS.red,
    borderLeftColor: NITOSI_COLORS.white,
  },
  offerCardBody: {
    flex: 1,
    minWidth: 0,
  },
  offerCardKicker: {
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 10,
    fontWeight: '600',
    letterSpacing: 0.9,
    color: NITOSI_COLORS.sage,
  },
  offerCardKickerRescue: {
    color: NITOSI_COLORS.white,
  },
  offerCardTitle: {
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 14.5,
    fontWeight: '600',
    color: NITOSI_COLORS.boneElevated,
    marginTop: 2,
  },
  offerCardMeta: {
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.regular,
    fontSize: 12.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    color: 'rgba(245, 242, 234, 0.85)',
    marginTop: 2,
  },
  offerReviewAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    paddingLeft: 8,
  },
  offerReviewText: {
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.medium,
    color: NITOSI_COLORS.boneElevated,
    fontWeight: '600',
    fontSize: 13,
  },

  footerNavRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: -2,
  },
  footerNavItem: {
    flex: 1,
    minHeight: 46,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 6,
  },
  footerNavDivider: {
    width: 1,
    height: 22,
    backgroundColor: NITOSI_COLORS.borderStrong,
  },
  footerNavText: {
    ...ANDROID_TEXT_BASE,
    fontFamily: NITOSI_FONTS.medium,
    fontSize: 13,
    fontWeight: '600',
    color: NITOSI_COLORS.obsidian,
  },
});
