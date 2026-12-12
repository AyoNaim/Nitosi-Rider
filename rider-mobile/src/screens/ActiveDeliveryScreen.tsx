import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import MapLibreGL from '@maplibre/maplibre-react-native';
import * as Location from 'expo-location';
import {
  AlertTriangle,
  CheckCircle2,
  Navigation,
  Phone,
  ShieldAlert,
  WifiOff,
} from 'lucide-react-native';
import {
  MAPLIBRE_STYLE_URL,
  NITOSI_COLORS,
  NITOSI_RADII,
  NITOSI_SHADOWS,
  NITOSI_TYPOGRAPHY,
} from '../theme/tokens';
import { enqueueOfflineDeliveryAction, riderApi } from '../lib/api';
import { NotificationViewport, useNotify } from '../notifications';
import { routeToGeoJsonLine, shouldRecalculateRoute } from '../services/navigationEngine';
import type { ActiveDelivery, RouteEstimate } from '../types';

MapLibreGL.setAccessToken(null);

interface ActiveDeliveryScreenProps {
  delivery: ActiveDelivery;
  networkConnected: boolean;
  onRefresh: () => Promise<void>;
  onOpenSos: () => void;
}

export function ActiveDeliveryScreen({
  delivery,
  networkConnected,
  onRefresh,
  onOpenSos,
}: ActiveDeliveryScreenProps) {
  const isDropoffStage = delivery.stage === 'TO_CUSTOMER';
  const targetLat = isDropoffStage ? delivery.dropoffLat : delivery.pickupLat;
  const targetLng = isDropoffStage ? delivery.dropoffLng : delivery.pickupLng;

  const notify = useNotify();
  const [riderCoords, setRiderCoords] = useState<[number, number]>([targetLng, targetLat]);
  const [route, setRoute] = useState<RouteEstimate | null>(delivery.routeToActiveTarget);
  const [busyAction, setBusyAction] = useState(false);
  const [issueOpen, setIssueOpen] = useState(false);
  const [issueType, setIssueType] = useState<'MERCHANT_DELAYED' | 'CUSTOMER_UNAVAILABLE' | 'WRONG_ADDRESS' | 'ORDER_MISMATCH'>('MERCHANT_DELAYED');
  const [issueDetails, setIssueDetails] = useState('');

  useEffect(() => {
    setRoute(delivery.routeToActiveTarget);
  }, [delivery.stage, delivery.routeToActiveTarget]);

  useEffect(() => {
    let sub: Location.LocationSubscription | null = null;
    Location.watchPositionAsync(
      {
        accuracy: Location.Accuracy.BestForNavigation,
        timeInterval: 4000,
        distanceInterval: 10,
      },
      (pos) => {
        const nextCoords: [number, number] = [pos.coords.longitude, pos.coords.latitude];
        setRiderCoords(nextCoords);
        if (shouldRecalculateRoute(pos.coords.latitude, pos.coords.longitude, route)) {
          riderApi
            .getRoute(pos.coords.latitude, pos.coords.longitude, targetLat, targetLng)
            .then((res) => setRoute(res.route))
            .catch(() => {});
        }
      },
    )
      .then((s) => {
        sub = s;
      })
      .catch(() => {});

    return () => {
      sub?.remove();
    };
  }, [targetLat, targetLng, delivery.stage]);

  const executeLifecycleAction = async (
    apiCall: () => Promise<unknown>,
    offlineFallback: { path: string; body: Record<string, unknown> },
    successMessage: string,
    hapticSuccess = false,
  ) => {
    notify.dismissByKey('delivery-action-error');
    setBusyAction(true);
    try {
      if (!networkConnected) {
        try {
          await apiCall();
          await onRefresh();
          notify.success(successMessage, {
            dedupeKey: 'delivery-stage',
            haptic: hapticSuccess,
          });
        } catch {
          await enqueueOfflineDeliveryAction(offlineFallback.path, 'POST', offlineFallback.body);
          notify.warning('Saved offline. Will sync automatically when connected.', {
            title: 'Queued offline',
            dedupeKey: 'delivery-offline-queue',
          });
        }
        return;
      }

      await notify.promise(
        async () => {
          await apiCall();
          await onRefresh();
        },
        {
          loading: 'Updating delivery status…',
          success: { message: successMessage, haptic: hapticSuccess },
          error: (err) => ({
            message: err instanceof Error ? err.message : 'Unable to update delivery stage.',
          }),
        },
        {
          dedupeKey: 'delivery-stage',
          fallbackErrorMessage: 'Unable to update delivery stage.',
        },
      );
    } catch {
      // Handled visually via notify.promise
    } finally {
      setBusyAction(false);
    }
  };

  const handleSubmitIssue = async () => {
    if (issueDetails.trim().length < 5) {
      notify.warning('Describe the issue briefly before notifying operations.', {
        dedupeKey: 'issue-validation',
      });
      return;
    }
    setBusyAction(true);
    notify.dismissByKey('issue-error');
    try {
      await notify.promise(
        async () => {
          await riderApi.reportIssue(delivery.deliveryId, issueType, issueDetails.trim());
          setIssueOpen(false);
          setIssueDetails('');
          await onRefresh();
        },
        {
          loading: 'Sending issue report…',
          success: 'Issue report sent to Nítòsí operations.',
          error: (err) => ({
            message: err instanceof Error ? err.message : 'Could not report delivery issue.',
          }),
        },
        {
          dedupeKey: 'delivery-issue',
          fallbackErrorMessage: 'Could not report delivery issue.',
        },
      );
    } catch {
      // Handled visually via notify.promise
    } finally {
      setBusyAction(false);
    }
  };

  const nextManeuver = route?.maneuvers[0];
  const etaMins = route ? Math.max(1, Math.round(route.durationSeconds / 60)) : delivery.estimatedMinutes;
  const distKm = route ? (route.distanceMeters / 1000).toFixed(1) : '—';
  const stageColor = isDropoffStage ? NITOSI_COLORS.sageDark : NITOSI_COLORS.terracotta;

  return (
    <View style={styles.root}>
      {/* Live MapLibre Motorcycle Route Viewport */}
      <MapLibreGL.MapView
        style={styles.map}
        mapStyle={MAPLIBRE_STYLE_URL}
        attributionEnabled
        attributionPosition={{ bottom: 8, left: 8 }}
        logoEnabled={false}
      >
        <MapLibreGL.Camera
          zoomLevel={14}
          centerCoordinate={riderCoords}
          animationMode="flyTo"
          animationDuration={500}
        />
        <MapLibreGL.UserLocation visible androidRenderMode="gps" />

        {route?.geometry && route.geometry.length >= 2 ? (
          <MapLibreGL.ShapeSource id="active-route-src" shape={routeToGeoJsonLine(route.geometry)}>
            <MapLibreGL.LineLayer
              id="active-route-line"
              style={{
                lineColor: stageColor,
                lineWidth: 5,
                lineCap: 'round',
                lineJoin: 'round',
              }}
            />
          </MapLibreGL.ShapeSource>
        ) : null}

        <MapLibreGL.PointAnnotation id="pickup-pin" coordinate={[delivery.pickupLng, delivery.pickupLat]}>
          <View style={[styles.pinMarker, { backgroundColor: NITOSI_COLORS.terracotta }]} />
        </MapLibreGL.PointAnnotation>

        <MapLibreGL.PointAnnotation id="dropoff-pin" coordinate={[delivery.dropoffLng, delivery.dropoffLat]}>
          <View style={[styles.pinMarker, { backgroundColor: NITOSI_COLORS.sageDark }]} />
        </MapLibreGL.PointAnnotation>
      </MapLibreGL.MapView>

      {/* Top Navigation Banner + Emergency SOS */}
      <View style={styles.topOverlay}>
        <View style={[styles.navBanner, { backgroundColor: isDropoffStage ? NITOSI_COLORS.obsidian : NITOSI_COLORS.terracottaDark }]}>
          <Navigation size={20} color={NITOSI_COLORS.bone} />
          <View style={{ flex: 1 }}>
            <Text style={styles.navKicker}>
              {delivery.stage === 'TO_PICKUP'
                ? 'STAGE 1 · HEADING TO PICKUP'
                : delivery.stage === 'AT_PICKUP'
                  ? 'STAGE 1B · ARRIVED AT MERCHANT'
                  : 'STAGE 2 · DELIVERING TO CUSTOMER'}
            </Text>
            <Text style={styles.navInstruction} numberOfLines={2}>
              {nextManeuver
                ? `${nextManeuver.instruction}${nextManeuver.streetName ? ` (${nextManeuver.streetName})` : ''}`
                : isDropoffStage
                  ? `Follow road to ${delivery.deliveryArea}`
                  : `Head to ${delivery.businessName}`}
            </Text>
          </View>
          <TouchableOpacity style={styles.sosMiniBtn} onPress={onOpenSos}>
            <AlertTriangle size={16} color={NITOSI_COLORS.white} />
            <Text style={styles.sosMiniText}>SOS</Text>
          </TouchableOpacity>
        </View>

        {!networkConnected ? (
          <View style={styles.offlineBanner}>
            <WifiOff size={14} color={NITOSI_COLORS.red} />
            <Text style={styles.offlineText}>
              Offline mode — delivery preserved locally; transitions queue until reconnected.
            </Text>
          </View>
        ) : null}
      </View>

      {/* Bottom Action & Target Details Sheet */}
      <View style={styles.bottomSheet}>
        <View style={styles.stageHeadlineRow}>
          <View style={{ flex: 1 }}>
            <Text style={styles.orderMeta}>
              {delivery.orderNumber} · {delivery.orderCategory} · {etaMins} min ({distKm} km)
            </Text>
            <Text style={styles.targetTitle}>
              {isDropoffStage ? delivery.customerName : delivery.businessName}
            </Text>
            <Text style={styles.targetAddress}>
              {isDropoffStage
                ? `${delivery.deliveryAddress} (${delivery.deliveryArea})`
                : `${delivery.businessAddress} (${delivery.businessArea})`}
            </Text>
            {isDropoffStage && delivery.deliveryInstructions ? (
              <Text style={styles.instructions}>Note: {delivery.deliveryInstructions}</Text>
            ) : null}
          </View>

          <TouchableOpacity
            style={styles.callBtn}
            onPress={() => {
              const phone = isDropoffStage ? delivery.customerPhone : delivery.businessPhone;
              if (phone) Linking.openURL(`tel:${phone}`).catch(() => {});
            }}
          >
            <Phone size={18} color={NITOSI_COLORS.obsidian} />
          </TouchableOpacity>
        </View>

        {delivery.items.length > 0 ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.itemsStrip}>
            {delivery.items.map((item) => (
              <View key={item.id} style={styles.itemChip}>
                <Text style={styles.itemChipText}>
                  {item.quantity}x {item.itemName}
                </Text>
              </View>
            ))}
          </ScrollView>
        ) : null}

        {/* Explicit Rider Lifecycle Action Buttons */}
        {delivery.stage === 'TO_PICKUP' ? (
          <TouchableOpacity
            style={[styles.primaryBtn, { backgroundColor: NITOSI_COLORS.terracotta }]}
            onPress={() =>
              executeLifecycleAction(
                () => riderApi.arrivedPickup(delivery.deliveryId, riderCoords[1], riderCoords[0]),
                {
                  path: `/api/rider/delivery/${delivery.deliveryId}/arrived-pickup`,
                  body: { latitude: riderCoords[1], longitude: riderCoords[0] },
                },
                'Arrival at pickup confirmed.',
              )
            }
            disabled={busyAction}
          >
            {busyAction ? (
              <ActivityIndicator color={NITOSI_COLORS.white} />
            ) : (
              <Text style={styles.primaryBtnText}>Confirm Arrival at Pickup</Text>
            )}
          </TouchableOpacity>
        ) : null}

        {delivery.stage === 'AT_PICKUP' ? (
          <TouchableOpacity
            style={[styles.primaryBtn, { backgroundColor: NITOSI_COLORS.obsidian }]}
            onPress={() =>
              executeLifecycleAction(
                () => riderApi.confirmPickedUp(delivery.deliveryId, 'Collected sealed order from counter'),
                {
                  path: `/api/rider/delivery/${delivery.deliveryId}/picked-up`,
                  body: { proofNote: 'Collected sealed order from counter' },
                },
                'Order picked up. Follow route to customer.',
              )
            }
            disabled={busyAction}
          >
            {busyAction ? (
              <ActivityIndicator color={NITOSI_COLORS.bone} />
            ) : (
              <Text style={styles.primaryBtnText}>Confirm Order Picked Up → Start Drop-off Route</Text>
            )}
          </TouchableOpacity>
        ) : null}

        {delivery.stage === 'TO_CUSTOMER' ? (
          <View style={styles.dropoffActionRow}>
            {!delivery.arrivedDropoffAt ? (
              <TouchableOpacity
                style={[styles.secondaryStageBtn, { flex: 1 }]}
                onPress={() =>
                  executeLifecycleAction(
                    () => riderApi.arrivedDropoff(delivery.deliveryId),
                    { path: `/api/rider/delivery/${delivery.deliveryId}/arrived-dropoff`, body: {} },
                    'Arrival at customer confirmed.',
                  )
                }
                disabled={busyAction}
              >
                <Text style={styles.secondaryStageText}>Arrived at Customer</Text>
              </TouchableOpacity>
            ) : null}

            <TouchableOpacity
              style={[styles.primaryBtn, { flex: 1.4, backgroundColor: NITOSI_COLORS.sageDark }]}
              onPress={() =>
                executeLifecycleAction(
                  () => riderApi.completeDelivery(delivery.deliveryId, 'Handed directly to recipient'),
                  {
                    path: `/api/rider/delivery/${delivery.deliveryId}/complete`,
                    body: { proofNote: 'Handed directly to recipient' },
                  },
                  'Delivery completed!',
                  true,
                )
              }
              disabled={busyAction}
            >
              {busyAction ? (
                <ActivityIndicator color={NITOSI_COLORS.white} />
              ) : (
                <View style={styles.completeInner}>
                  <CheckCircle2 size={18} color={NITOSI_COLORS.white} />
                  <Text style={styles.primaryBtnText}>Complete Delivery</Text>
                </View>
              )}
            </TouchableOpacity>
          </View>
        ) : null}

        <TouchableOpacity style={styles.issueLink} onPress={() => setIssueOpen(true)}>
          <ShieldAlert size={14} color={NITOSI_COLORS.charcoal} />
          <Text style={styles.issueLinkText}>Report Merchant Delay / Customer Unavailable / Address Issue</Text>
        </TouchableOpacity>
      </View>

      <Modal
        visible={issueOpen}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() => {
          if (!busyAction) setIssueOpen(false);
        }}
      >
        <View style={styles.issueBackdrop}>
          <NotificationViewport modalId="delivery-issue-modal" active={issueOpen} />
          <View style={styles.issueCard}>
            <Text style={styles.issueTitle}>Report Delivery Issue</Text>
            <View style={styles.issueTypeRow}>
              {(
                [
                  ['MERCHANT_DELAYED', 'Merchant Delayed'],
                  ['CUSTOMER_UNAVAILABLE', 'Customer Unavailable'],
                  ['WRONG_ADDRESS', 'Wrong Address'],
                ] as const
              ).map(([code, label]) => (
                <TouchableOpacity
                  key={code}
                  style={[styles.issueTypeBtn, issueType === code && styles.issueTypeBtnActive]}
                  onPress={() => setIssueType(code)}
                >
                  <Text style={[styles.issueTypeText, issueType === code && styles.issueTypeTextActive]}>
                    {label}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
            <TextInput
              style={styles.issueInput}
              multiline
              placeholder="Explain what happened so Osogbo operations can assist..."
              value={issueDetails}
              onChangeText={setIssueDetails}
            />
            <View style={styles.issueActions}>
              <TouchableOpacity style={styles.issueCancelBtn} onPress={() => setIssueOpen(false)}>
                <Text style={styles.issueCancelText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.issueSubmitBtn} onPress={handleSubmitIssue} disabled={busyAction}>
                <Text style={styles.issueSubmitText}>Send Issue Report</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: NITOSI_COLORS.bone },
  map: { flex: 1 },
  pinMarker: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 3,
    borderColor: NITOSI_COLORS.white,
  },
  topOverlay: { position: 'absolute', top: 12, left: 14, right: 14, gap: 8 },
  navBanner: {
    borderRadius: NITOSI_RADII.lg,
    padding: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    ...NITOSI_SHADOWS.floating,
  },
  navKicker: { fontSize: 10, fontWeight: '700', letterSpacing: 1, color: NITOSI_COLORS.sage },
  navInstruction: { fontSize: 15, fontWeight: '700', color: NITOSI_COLORS.bone, marginTop: 2 },
  sosMiniBtn: {
    minHeight: 44,
    backgroundColor: NITOSI_COLORS.red,
    borderRadius: NITOSI_RADII.md,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  sosMiniText: { color: NITOSI_COLORS.white, fontWeight: '800', fontSize: 12.5 },
  offlineBanner: {
    backgroundColor: NITOSI_COLORS.redBg,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.red,
    borderRadius: NITOSI_RADII.md,
    padding: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  offlineText: { flex: 1, color: NITOSI_COLORS.red, fontSize: 12, fontWeight: '600' },
  bottomSheet: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderTopWidth: 1,
    borderTopColor: NITOSI_COLORS.border,
    borderTopLeftRadius: NITOSI_RADII.xl,
    borderTopRightRadius: NITOSI_RADII.xl,
    padding: 18,
    gap: 10,
    ...NITOSI_SHADOWS.sheet,
  },
  stageHeadlineRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  orderMeta: {
    ...NITOSI_TYPOGRAPHY.eyebrow,
    fontSize: 11,
    fontVariant: ['tabular-nums'],
  },
  targetTitle: { ...NITOSI_TYPOGRAPHY.titleSection, fontSize: 20, marginTop: 2 },
  targetAddress: { ...NITOSI_TYPOGRAPHY.body, fontSize: 13.5, marginTop: 2 },
  instructions: { fontSize: 12.5, color: NITOSI_COLORS.obsidian, fontStyle: 'italic', marginTop: 4 },
  callBtn: {
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    justifyContent: 'center',
    alignItems: 'center',
  },
  itemsStrip: { maxHeight: 38 },
  itemChip: {
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.border,
    borderRadius: NITOSI_RADII.sm,
    paddingHorizontal: 10,
    paddingVertical: 6,
    marginRight: 8,
  },
  itemChipText: { fontSize: 12, fontWeight: '600', color: NITOSI_COLORS.obsidian },
  dropoffActionRow: { flexDirection: 'row', gap: 10 },
  primaryBtn: {
    minHeight: 50,
    borderRadius: NITOSI_RADII.md,
    paddingVertical: 14,
    paddingHorizontal: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtnText: { color: NITOSI_COLORS.white, fontWeight: '700', fontSize: 14.5 },
  completeInner: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  secondaryStageBtn: {
    minHeight: 50,
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    borderRadius: NITOSI_RADII.md,
    paddingVertical: 14,
    paddingHorizontal: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryStageText: { color: NITOSI_COLORS.obsidian, fontWeight: '700', fontSize: 13 },
  issueLink: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 6,
  },
  issueLinkText: { fontSize: 12.5, fontWeight: '600', color: NITOSI_COLORS.charcoal },
  issueBackdrop: {
    flex: 1,
    backgroundColor: NITOSI_COLORS.scrim,
    justifyContent: 'center',
    padding: 20,
  },
  issueCard: {
    backgroundColor: NITOSI_COLORS.boneElevated,
    borderRadius: NITOSI_RADII.lg,
    padding: 18,
    gap: 12,
    ...NITOSI_SHADOWS.floating,
  },
  issueTitle: { ...NITOSI_TYPOGRAPHY.titleSection },
  issueTypeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  issueTypeBtn: {
    minHeight: 38,
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    borderRadius: NITOSI_RADII.sm,
    paddingHorizontal: 11,
    paddingVertical: 7,
    backgroundColor: NITOSI_COLORS.white,
  },
  issueTypeBtnActive: { backgroundColor: NITOSI_COLORS.obsidian, borderColor: NITOSI_COLORS.obsidian },
  issueTypeText: { fontSize: 12, fontWeight: '600', color: NITOSI_COLORS.charcoal },
  issueTypeTextActive: { color: NITOSI_COLORS.bone },
  issueInput: {
    backgroundColor: NITOSI_COLORS.white,
    borderWidth: 1,
    borderColor: NITOSI_COLORS.borderStrong,
    borderRadius: NITOSI_RADII.md,
    minHeight: 92,
    padding: 12,
    textAlignVertical: 'top',
    fontSize: 14,
    color: NITOSI_COLORS.obsidian,
  },
  issueActions: { flexDirection: 'row', gap: 10, justifyContent: 'flex-end' },
  issueCancelBtn: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 14, paddingVertical: 10 },
  issueCancelText: { color: NITOSI_COLORS.muted, fontWeight: '600' },
  issueSubmitBtn: {
    minHeight: 44,
    justifyContent: 'center',
    backgroundColor: NITOSI_COLORS.obsidian,
    borderRadius: NITOSI_RADII.md,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  issueSubmitText: { color: NITOSI_COLORS.bone, fontWeight: '700' },
});
