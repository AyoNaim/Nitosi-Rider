import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, StyleSheet, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import NetInfo from '@react-native-community/netinfo';
import * as Location from 'expo-location';
import * as Updates from 'expo-updates';
import { NITOSI_COLORS } from './src/theme/tokens';
import { clearStoredRiderToken, getStoredRiderToken } from './src/lib/authClient';
import { ApiRequestError, flushOfflineDeliveryActions, getOfflineQueueCount, riderApi } from './src/lib/api';
import { setupAndroidNotificationChannels, triggerLocalOfferNotification } from './src/services/notifications';
import { syncBackgroundLocationTracking } from './src/services/locationTask';
import { RiderRealtimeClient } from './src/services/realtimeClient';
import { NotificationProvider, NotificationViewport, notify } from './src/notifications';
import { NitosiRiderLogo } from './src/components/NitosiRiderLogo';
import { AuthScreen } from './src/screens/AuthScreen';
import { RegistrationScreen } from './src/screens/RegistrationScreen';
import { VehicleVerificationScreen } from './src/screens/VehicleVerificationScreen';
import { VerificationStateScreen } from './src/screens/VerificationStateScreen';
import { PermissionOnboardingScreen } from './src/screens/PermissionOnboardingScreen';
import { HomeMapScreen } from './src/screens/HomeMapScreen';
import { OfferModal } from './src/screens/OfferModal';
import { ActiveDeliveryScreen } from './src/screens/ActiveDeliveryScreen';
import { EmergencySosModal } from './src/screens/EmergencySosModal';
import { HistoryEarningsScreen } from './src/screens/HistoryEarningsScreen';
import { ProfileSettingsScreen } from './src/screens/ProfileSettingsScreen';
import type { ActiveDelivery, DeliveryOffer, RiderDocument, RiderProfile } from './src/types';

type SubScreen = 'MAIN' | 'HISTORY' | 'PROFILE' | 'UPDATE_PHOTO';

export default function App() {
  const [booting, setBooting] = useState(true);
  const [authMode, setAuthMode] = useState<'LOGIN' | 'REGISTER'>('LOGIN');
  const [rider, setRider] = useState<RiderProfile | null>(null);
  const [documents, setDocuments] = useState<RiderDocument[]>([]);
  const [activeDelivery, setActiveDelivery] = useState<ActiveDelivery | null>(null);
  const [pendingOffers, setPendingOffers] = useState<DeliveryOffer[]>([]);
  const [permissionsReady, setPermissionsReady] = useState(false);
  const [subScreen, setSubScreen] = useState<SubScreen>('MAIN');
  const [activeOfferModal, setActiveOfferModal] = useState<DeliveryOffer | null>(null);
  const [sosOpen, setSosOpen] = useState(false);

  const [networkConnected, setNetworkConnected] = useState(true);
  const [realtimeConnected, setRealtimeConnected] = useState(false);
  const [gpsAvailable, setGpsAvailable] = useState(true);
  const [queuedActionCount, setQueuedActionCount] = useState(0);
  const [serverClockOffsetMs, setServerClockOffsetMs] = useState(0);
  const realtimeRef = useRef<RiderRealtimeClient | null>(null);
  const hasBootedRef = useRef(false);
  const networkInitializedRef = useRef(false);
  const wasConnectedRef = useRef(true);
  const lastOtaCheckRef = useRef(0);
  const activeDeliveryRef = useRef<ActiveDelivery | null>(null);
  activeDeliveryRef.current = activeDelivery;

  const checkForOtaUpdate = useCallback(async (force = false) => {
    if (__DEV__ || !Updates.isEnabled) return;
    const now = Date.now();
    if (!force && now - lastOtaCheckRef.current < 5 * 60_000) return;
    lastOtaCheckRef.current = now;
    try {
      const update = await Updates.checkForUpdateAsync();
      if (update.isAvailable) {
        const fetched = await Updates.fetchUpdateAsync();
        // Apply immediately only when rider is not mid-delivery; otherwise applies on next app restart
        if (fetched.isNew && !activeDeliveryRef.current) {
          await Updates.reloadAsync();
        }
      }
    } catch {
      // Non-fatal: app continues cleanly with embedded/cached JS bundle
    }
  }, []);

  const checkLocationPermissions = useCallback(async () => {
    const fg = await Location.getForegroundPermissionsAsync().catch(() => ({ status: 'denied' }));
    const bg = await Location.getBackgroundPermissionsAsync().catch(() => ({ status: 'denied' }));
    const servicesOn = await Location.hasServicesEnabledAsync().catch(() => true);
    setGpsAvailable(Boolean(servicesOn));
    const granted = fg.status === 'granted' && bg.status === 'granted';
    setPermissionsReady(granted);
    return granted;
  }, []);

  const refreshWorkspace = useCallback(async () => {
    const token = await getStoredRiderToken();
    if (!token) {
      setRider(null);
      setDocuments([]);
      setActiveDelivery(null);
      setPendingOffers([]);
      setBooting(false);
      hasBootedRef.current = true;
      return;
    }

    try {
      const me = await riderApi.getMe();
      if (me.serverTime) {
        const parsedServerMs = Date.parse(me.serverTime);
        if (!Number.isNaN(parsedServerMs)) {
          setServerClockOffsetMs(parsedServerMs - Date.now());
        }
      }
      notify.dismissByKey('auth-session-notice');
      notify.dismissByKey('workspace-network-error');
      setRider(me.rider);
      setDocuments(me.documents);
      setActiveDelivery(me.activeDelivery);
      setPendingOffers(me.pendingOffers);
      setQueuedActionCount(await getOfflineQueueCount());

      if (me.pendingOffers.length > 0 && !me.activeDelivery) {
        setActiveOfferModal(me.pendingOffers[0]);
      } else if (me.activeDelivery || me.pendingOffers.length === 0) {
        setActiveOfferModal(null);
      }

      if (me.rider.verificationStatus === 'APPROVED') {
        const mode = me.activeDelivery
          ? 'ACTIVE_DELIVERY'
          : me.rider.availabilityStatus === 'ONLINE'
            ? 'IDLE_ONLINE'
            : 'OFFLINE';
        await syncBackgroundLocationTracking(mode).catch(() => {});
      } else {
        await syncBackgroundLocationTracking('OFFLINE').catch(() => {});
      }
    } catch (err) {
      if (err instanceof ApiRequestError && (err.status === 401 || err.status === 403)) {
        await clearStoredRiderToken();
        setRider(null);
        setDocuments([]);
        setActiveDelivery(null);
        setPendingOffers([]);
        if (err.status === 403) {
          notify.warning(
            err.message ||
              'This account does not have a Nítòsí Rider profile. Apply as a rider below or sign in with your rider account.',
            {
              title: 'Rider profile required',
              dedupeKey: 'auth-session-notice',
              duration: 6000,
              haptic: true,
            },
          );
        } else if (hasBootedRef.current) {
          notify.warning('Your session has expired. Please sign in again.', {
            title: 'Session expired',
            dedupeKey: 'auth-session-notice',
            duration: 5500,
            haptic: true,
          });
        }
      } else {
        notify.error(
          err instanceof Error
            ? err.message
            : 'Unable to reach Nítòsí servers right now. Check your connection and try again.',
          {
            title: 'Connection issue',
            dedupeKey: 'workspace-network-error',
            action: {
              label: 'Retry',
              onPress: () => {
                refreshWorkspace().catch(() => {});
              },
            },
          },
        );
      }
    } finally {
      hasBootedRef.current = true;
      setBooting(false);
    }
  }, []);

  useEffect(() => {
    setupAndroidNotificationChannels().catch(() => {});
    checkLocationPermissions().catch(() => {});
    refreshWorkspace().catch(() => {});
    checkForOtaUpdate(true).catch(() => {});
  }, [checkForOtaUpdate, checkLocationPermissions, refreshWorkspace]);

  // Network reconnection & offline queue flush
  useEffect(() => {
    const unsub = NetInfo.addEventListener((state) => {
      const online = Boolean(state.isConnected && state.isInternetReachable !== false);
      setNetworkConnected(online);

      if (!networkInitializedRef.current) {
        networkInitializedRef.current = true;
        wasConnectedRef.current = online;
        if (!online) {
          notify.warning('Your internet connection is offline. Changes will sync when reconnected.', {
            dedupeKey: 'network-status',
            duration: 4800,
          });
        }
      } else if (wasConnectedRef.current !== online) {
        wasConnectedRef.current = online;
        if (!online) {
          notify.warning('Your internet connection is offline. Changes will sync when reconnected.', {
            dedupeKey: 'network-status',
            duration: 4800,
          });
        } else {
          notify.info('Back online.', {
            dedupeKey: 'network-status',
            duration: 2400,
          });
        }
      }

      if (online) {
        realtimeRef.current?.reconnectIfNeeded();
        flushOfflineDeliveryActions()
          .then(async (flushed) => {
            setQueuedActionCount(await getOfflineQueueCount());
            if (flushed > 0) {
              notify.success(
                `Synced ${flushed} queued delivery update${flushed > 1 ? 's' : ''}.`,
                { dedupeKey: 'network-sync' },
              );
            }
            // Always reconcile with server after connectivity recovery even when 0 actions were queued
            await refreshWorkspace();
          })
          .catch(() => {
            refreshWorkspace().catch(() => {});
          });
      }
    });
    return () => unsub();
  }, [refreshWorkspace]);

  // Foreground resume check
  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        checkLocationPermissions().catch(() => {});
        realtimeRef.current?.reconnectIfNeeded();
        refreshWorkspace().catch(() => {});
        checkForOtaUpdate(false).catch(() => {});
      }
    });
    return () => sub.remove();
  }, [checkForOtaUpdate, checkLocationPermissions, refreshWorkspace]);

  // Private Realtime WebSocket subscription for approved riders
  useEffect(() => {
    if (!rider || rider.verificationStatus !== 'APPROVED') {
      realtimeRef.current?.disconnect();
      realtimeRef.current = null;
      return;
    }

    const client = new RiderRealtimeClient(
      (msg) => {
        if (msg.event === 'offer:received' && msg.data?.offer) {
          const offer = msg.data.offer as DeliveryOffer;
          setPendingOffers((prev) => [offer, ...prev.filter((o) => o.id !== offer.id)]);
          setActiveOfferModal(offer);
          notify.info(`${offer.pickupBusinessName} → ${offer.dropoffArea}`, {
            title: offer.isEmergencyRescue ? 'Urgent rescue offer' : 'New delivery offer',
            dedupeKey: `offer-${offer.id}`,
            duration: 4200,
            haptic: true,
            action: {
              label: 'View',
              onPress: () => setActiveOfferModal(offer),
            },
          });
          triggerLocalOfferNotification({
            offerId: offer.id,
            orderNumber: offer.orderNumber,
            businessName: offer.pickupBusinessName,
            pickupMinutes: Math.max(1, Math.round(offer.estimatedPickupSeconds / 60)),
            isEmergencyRescue: offer.isEmergencyRescue,
          }).catch(() => {});
        } else if (msg.event === 'offer:cancelled' || msg.event === 'offer:expired') {
          notify.info('A delivery offer is no longer available.', {
            dedupeKey: 'offer-unavailable',
            duration: 3200,
          });
          refreshWorkspace().catch(() => {});
        } else if (
          msg.event === 'delivery:updated' ||
          msg.event === 'emergency:sos' ||
          msg.event === 'rider:availability' ||
          msg.event === 'rider:verification_updated'
        ) {
          refreshWorkspace().catch(() => {});
        }
      },
      setRealtimeConnected,
      () => {
        refreshWorkspace().catch(() => {});
      },
    );

    realtimeRef.current = client;
    client.connect().catch(() => {});

    return () => {
      client.disconnect();
    };
  }, [rider?.id, rider?.verificationStatus, refreshWorkspace]);

  // Adaptive polling backup: 15s when live WebSocket is active, 6s when in polling mode
  useEffect(() => {
    if (!rider || rider.verificationStatus !== 'APPROVED') return;
    const intervalMs = realtimeConnected ? 15_000 : 6_000;
    const fallbackPoll = setInterval(() => {
      refreshWorkspace().catch(() => {});
    }, intervalMs);
    return () => clearInterval(fallbackPoll);
  }, [rider?.id, rider?.verificationStatus, realtimeConnected, refreshWorkspace]);

  const handleLogout = async () => {
    await syncBackgroundLocationTracking('OFFLINE').catch(() => {});
    realtimeRef.current?.disconnect();
    await riderApi.logout();
    setRider(null);
    setDocuments([]);
    setActiveDelivery(null);
    setPendingOffers([]);
    setSubScreen('MAIN');
    setAuthMode('LOGIN');
    notify.info('You have been signed out.', { dedupeKey: 'auth-logout' });
  };

  return (
    <SafeAreaProvider>
      <NotificationProvider>
        <View style={styles.appRoot}>
          {booting ? (
            <SafeAreaView style={styles.center}>
              <StatusBar style="dark" backgroundColor={NITOSI_COLORS.bone} />
              <NitosiRiderLogo size="lg" />
              <ActivityIndicator size="small" color={NITOSI_COLORS.terracottaDark} style={{ marginTop: 18 }} />
            </SafeAreaView>
          ) : (
            <SafeAreaView style={styles.safeRoot}>
              <StatusBar style="dark" backgroundColor={NITOSI_COLORS.bone} />
              {!rider ? (
                authMode === 'LOGIN' ? (
                  <AuthScreen
                    onSignedIn={refreshWorkspace}
                    onNavigateRegister={() => {
                      notify.dismissByKey('auth-session-notice');
                      setSubScreen('MAIN');
                      setAuthMode('REGISTER');
                    }}
                  />
                ) : (
                  <RegistrationScreen
                    onRegistered={refreshWorkspace}
                    onBackToLogin={() => {
                      setSubScreen('MAIN');
                      setAuthMode('LOGIN');
                    }}
                  />
                )
              ) : rider.verificationStatus === 'NOT_SUBMITTED' || subScreen === 'UPDATE_PHOTO' ? (
                <VehicleVerificationScreen
                  rider={rider}
                  documents={documents}
                  onRefresh={async () => {
                    await refreshWorkspace();
                    setSubScreen('MAIN');
                  }}
                  onBack={subScreen === 'UPDATE_PHOTO' ? () => setSubScreen('MAIN') : undefined}
                  onLogout={handleLogout}
                />
              ) : rider.verificationStatus !== 'APPROVED' ? (
                <VerificationStateScreen
                  rider={rider}
                  documents={documents}
                  onRefresh={refreshWorkspace}
                  onResubmit={() => setSubScreen('UPDATE_PHOTO')}
                  onLogout={handleLogout}
                />
              ) : !permissionsReady ? (
                <PermissionOnboardingScreen
                  onPermissionsReady={() => {
                    setPermissionsReady(true);
                    refreshWorkspace().catch(() => {});
                  }}
                />
              ) : subScreen === 'HISTORY' ? (
                <HistoryEarningsScreen onBack={() => setSubScreen('MAIN')} />
              ) : subScreen === 'PROFILE' ? (
                <ProfileSettingsScreen
                  rider={rider}
                  onBack={() => setSubScreen('MAIN')}
                  onUpdated={refreshWorkspace}
                  onUpdatePhoto={() => setSubScreen('UPDATE_PHOTO')}
                  onLogout={handleLogout}
                />
              ) : activeDelivery ? (
                <ActiveDeliveryScreen
                  delivery={activeDelivery}
                  networkConnected={networkConnected}
                  onRefresh={refreshWorkspace}
                  onOpenSos={() => setSosOpen(true)}
                />
              ) : (
                <HomeMapScreen
                  rider={rider}
                  pendingOffers={pendingOffers}
                  networkConnected={networkConnected}
                  realtimeConnected={realtimeConnected}
                  queuedActionCount={queuedActionCount}
                  gpsAvailable={gpsAvailable}
                  onRefresh={refreshWorkspace}
                  onOpenOffer={(offer) => setActiveOfferModal(offer)}
                  onOpenSos={() => setSosOpen(true)}
                  onOpenHistory={() => setSubScreen('HISTORY')}
                  onOpenProfile={() => setSubScreen('PROFILE')}
                />
              )}

              <OfferModal
                offer={activeOfferModal}
                clockOffsetMs={serverClockOffsetMs}
                onDismiss={() => setActiveOfferModal(null)}
                onAccepted={async () => {
                  setActiveOfferModal(null);
                  await refreshWorkspace();
                }}
                onDeclined={async () => {
                  setActiveOfferModal(null);
                  await refreshWorkspace();
                }}
              />

              <EmergencySosModal
                visible={sosOpen}
                deliveryId={activeDelivery?.deliveryId ?? null}
                onClose={() => setSosOpen(false)}
                onTriggered={refreshWorkspace}
              />
            </SafeAreaView>
          )}
          <NotificationViewport />
        </View>
      </NotificationProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  appRoot: { flex: 1, backgroundColor: NITOSI_COLORS.bone },
  safeRoot: { flex: 1, backgroundColor: NITOSI_COLORS.bone },
  center: {
    flex: 1,
    backgroundColor: NITOSI_COLORS.bone,
    justifyContent: 'center',
    alignItems: 'center',
  },
});
