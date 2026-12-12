import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, BackHandler, StyleSheet, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import NetInfo from '@react-native-community/netinfo';
import * as Location from 'expo-location';
import * as Updates from 'expo-updates';
import { NITOSI_COLORS } from './src/theme/tokens';
import { SHOW_DEVELOPER_TOOLS } from './src/config/env';
import { clearStoredRiderToken, getStoredRiderToken } from './src/lib/authClient';
import { ApiRequestError, flushOfflineDeliveryActions, getOfflineQueueCount, riderApi } from './src/lib/api';
import { setupAndroidNotificationChannels, triggerLocalOfferNotification } from './src/services/notifications';
import { syncBackgroundLocationTracking } from './src/services/locationTask';
import { RiderRealtimeClient } from './src/services/realtimeClient';
import {
  BACK_PRIORITY,
  currentSubScreen,
  evaluateDoubleBackExit,
  popSubScreen,
  pushSubScreen,
  useHardwareBackHandler,
  useRootAndroidBackListener,
  type SubScreen,
} from './src/navigation/hardwareBack';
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
import { RiderDevToolsModal } from './src/screens/RiderDevToolsModal';
import {
  logMobileDiagnostic,
  recordMobileGpsTelemetry,
  recordMobileOtaState,
  recordMobilePollOutcome,
} from './src/lib/diagnostics';
import type { ActiveDelivery, DeliveryOffer, RiderDocument, RiderProfile } from './src/types';

export default function App() {
  useRootAndroidBackListener();

  const [booting, setBooting] = useState(true);
  const [authMode, setAuthMode] = useState<'LOGIN' | 'REGISTER'>('LOGIN');
  const [rider, setRider] = useState<RiderProfile | null>(null);
  const [documents, setDocuments] = useState<RiderDocument[]>([]);
  const [activeDelivery, setActiveDelivery] = useState<ActiveDelivery | null>(null);
  const [pendingOffers, setPendingOffers] = useState<DeliveryOffer[]>([]);
  const [permissionsReady, setPermissionsReady] = useState(false);
  const [subScreenStack, setSubScreenStack] = useState<SubScreen[]>(['MAIN']);
  const subScreen = currentSubScreen(subScreenStack);
  const [activeOfferModal, setActiveOfferModal] = useState<DeliveryOffer | null>(null);
  const [sosOpen, setSosOpen] = useState(false);
  const [devToolsOpen, setDevToolsOpen] = useState(false);
  const lastRootBackAtRef = useRef<number | null>(null);

  const [networkConnected, setNetworkConnected] = useState(true);
  const [realtimeConnected, setRealtimeConnected] = useState(false);
  const [gpsAvailable, setGpsAvailable] = useState(true);
  const [gpsWarning, setGpsWarning] = useState<string | null>(null);
  const [lastGpsSyncAt, setLastGpsSyncAt] = useState<string | null>(null);
  const [syncedGpsCoords, setSyncedGpsCoords] = useState<{
    latitude: number;
    longitude: number;
    accuracy: number;
  } | null>(null);
  const [syncingGps, setSyncingGps] = useState(false);
  const [queuedActionCount, setQueuedActionCount] = useState(0);
  const [serverClockOffsetMs, setServerClockOffsetMs] = useState(0);
  const realtimeRef = useRef<RiderRealtimeClient | null>(null);
  const hasBootedRef = useRef(false);
  const networkInitializedRef = useRef(false);
  const wasConnectedRef = useRef(true);
  const lastOtaCheckRef = useRef(0);
  const otaCheckInFlightRef = useRef(false);
  const lastLoggedNativeOtaErrorRef = useRef<string | null>(null);
  const activeDeliveryRef = useRef<ActiveDelivery | null>(null);
  activeDeliveryRef.current = activeDelivery;
  const activeOfferModalRef = useRef<DeliveryOffer | null>(null);
  activeOfferModalRef.current = activeOfferModal;
  const riderRef = useRef<RiderProfile | null>(null);
  riderRef.current = rider;
  const minimizedOfferIdsRef = useRef<Set<string>>(new Set());
  const gpsHeartbeatInFlightRef = useRef(false);

  const updatesState = Updates.useUpdates();

  useEffect(() => {
    const running = updatesState.currentlyRunning;
    recordMobileOtaState({
      otaEnabled: Boolean(Updates.isEnabled),
      isEmbeddedLaunch: running.isEmbeddedLaunch,
      isEmergencyLaunch: running.isEmergencyLaunch,
      emergencyLaunchReason: running.emergencyLaunchReason ?? null,
      updateId: running.updateId ?? Updates.updateId ?? null,
      updateChannel: running.channel ?? Updates.channel ?? null,
      runtimeVersion: running.runtimeVersion ?? Updates.runtimeVersion ?? null,
      updateCreatedAt: running.createdAt instanceof Date ? running.createdAt.toISOString() : null,
      otaPendingUpdateId:
        updatesState.isUpdatePending && updatesState.downloadedUpdate && 'updateId' in updatesState.downloadedUpdate
          ? updatesState.downloadedUpdate.updateId ?? null
          : undefined,
    });

    const nativeErr = updatesState.checkError || updatesState.downloadError;
    if (nativeErr) {
      const msg = nativeErr.message || String(nativeErr);
      recordMobileOtaState({
        otaCheckStatus: 'error',
        otaLastError: msg,
        otaLastOutcome: 'native_ota_error',
      });
      if (lastLoggedNativeOtaErrorRef.current !== msg) {
        lastLoggedNativeOtaErrorRef.current = msg;
        logMobileDiagnostic({
          level: 'error',
          category: 'OTA',
          event: updatesState.downloadError ? 'ota_native_download_error' : 'ota_native_check_error',
          message: `[OTA] ${msg}`,
          details: {
            channel: running.channel ?? Updates.channel ?? null,
            runtimeVersion: running.runtimeVersion ?? Updates.runtimeVersion ?? null,
            isEmbeddedLaunch: running.isEmbeddedLaunch,
          },
        });
      }
    }
  }, [
    updatesState.currentlyRunning,
    updatesState.isUpdatePending,
    updatesState.downloadedUpdate,
    updatesState.checkError,
    updatesState.downloadError,
  ]);

  const applyPendingOtaIfSafe = useCallback(async () => {
    if (__DEV__ || !Updates.isEnabled) return false;
    if (activeDeliveryRef.current || activeOfferModalRef.current) {
      recordMobileOtaState({
        otaCheckStatus: 'update_ready',
        otaLastOutcome: 'update_deferred_until_idle',
      });
      return false;
    }
    recordMobileOtaState({
      otaCheckStatus: 'reloading',
      otaLastOutcome: 'reloading_to_apply_ota',
    });
    logMobileDiagnostic({
      level: 'info',
      category: 'OTA',
      event: 'ota_reload_triggered',
      message: '[OTA] Applying downloaded update and restarting JS bundle cleanly',
    });
    await Updates.reloadAsync();
    return true;
  }, []);

  useEffect(() => {
    if (updatesState.isUpdatePending && !activeDelivery && !activeOfferModal) {
      applyPendingOtaIfSafe().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        recordMobileOtaState({ otaCheckStatus: 'error', otaLastError: msg });
        logMobileDiagnostic({
          level: 'error',
          category: 'OTA',
          event: 'ota_reload_failed',
          message: `[OTA] Failed to apply pending update: ${msg}`,
        });
      });
    }
  }, [updatesState.isUpdatePending, activeDelivery, activeOfferModal, applyPendingOtaIfSafe]);

  const checkForOtaUpdate = useCallback(
    async (force = false): Promise<{ status: string; message: string }> => {
      if (__DEV__ || !Updates.isEnabled) {
        const msg = __DEV__
          ? 'OTA checks are disabled in local __DEV__ mode.'
          : 'expo-updates is disabled in this APK build.';
        recordMobileOtaState({
          otaEnabled: false,
          otaCheckStatus: 'disabled',
          otaLastOutcome: 'disabled',
        });
        if (force) {
          notify.info(msg, { dedupeKey: 'ota-status', duration: 3500 });
        }
        return { status: 'disabled', message: msg };
      }

      if (otaCheckInFlightRef.current) {
        return { status: 'busy', message: 'An OTA update check is already running.' };
      }

      const now = Date.now();
      if (!force && now - lastOtaCheckRef.current < 3 * 60_000) {
        return { status: 'throttled', message: 'Checked recently.' };
      }

      otaCheckInFlightRef.current = true;
      lastOtaCheckRef.current = now;
      const checkedAtIso = new Date(now).toISOString();
      recordMobileOtaState({
        otaCheckStatus: 'checking',
        otaLastCheckAt: checkedAtIso,
        otaLastError: null,
      });

      try {
        const update = await Updates.checkForUpdateAsync();
        if (!update.isAvailable) {
          const reason = update.isRollBackToEmbedded
            ? 'rollback_to_embedded'
            : update.reason ?? 'no_update_available';
          recordMobileOtaState({
            otaCheckStatus: 'up_to_date',
            otaLastOutcome: String(reason),
          });
          logMobileDiagnostic({
            level: 'info',
            category: 'OTA',
            event: 'ota_up_to_date',
            message: `[OTA] App bundle is up to date (${reason})`,
            details: {
              channel: Updates.channel ?? null,
              runtimeVersion: Updates.runtimeVersion ?? null,
              updateId: Updates.updateId ?? null,
              isEmbeddedLaunch: Updates.isEmbeddedLaunch,
            },
            skipRemote: !force,
          });
          if (force) {
            notify.info('Nítòsí Rider is already on the latest OTA update.', {
              dedupeKey: 'ota-status',
              duration: 3200,
            });
          }
          return { status: 'up_to_date', message: `Up to date (${reason}).` };
        }

        recordMobileOtaState({
          otaCheckStatus: 'downloading',
          otaLastOutcome: 'downloading_update',
        });
        const fetched = await Updates.fetchUpdateAsync();
        if (fetched.isNew) {
          const nextId =
            fetched.manifest && 'id' in fetched.manifest ? String(fetched.manifest.id) : null;
          recordMobileOtaState({
            otaCheckStatus: 'update_ready',
            otaPendingUpdateId: nextId,
            otaLastOutcome: 'downloaded_new_update',
          });
          logMobileDiagnostic({
            level: 'info',
            category: 'OTA',
            event: 'ota_update_downloaded',
            message: `[OTA] Downloaded new update ${nextId ?? ''}`,
            details: {
              nextUpdateId: nextId,
              channel: Updates.channel ?? null,
              runtimeVersion: Updates.runtimeVersion ?? null,
            },
          });

          if (!activeDeliveryRef.current && !activeOfferModalRef.current) {
            await applyPendingOtaIfSafe();
            return { status: 'reloading', message: 'Downloaded update and reloading app…' };
          }
          notify.success('App update downloaded and will apply as soon as you finish this delivery.', {
            dedupeKey: 'ota-status',
            duration: 4800,
          });
          return { status: 'update_ready', message: 'Update downloaded (deferred until delivery finishes).' };
        }

        recordMobileOtaState({
          otaCheckStatus: 'up_to_date',
          otaLastOutcome: fetched.isRollBackToEmbedded ? 'rollback_to_embedded' : 'no_new_bundle',
        });
        return { status: 'up_to_date', message: 'Already running latest bundle.' };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        recordMobileOtaState({
          otaCheckStatus: 'error',
          otaLastError: msg,
          otaLastOutcome: 'check_failed',
        });
        logMobileDiagnostic({
          level: 'error',
          category: 'OTA',
          event: 'ota_check_failed',
          message: `[OTA] Update check failed: ${msg}`,
          details: {
            channel: Updates.channel ?? null,
            runtimeVersion: Updates.runtimeVersion ?? null,
            isEmbeddedLaunch: Updates.isEmbeddedLaunch,
          },
        });
        if (force) {
          notify.error(`OTA check failed: ${msg}`, {
            title: 'Update check error',
            dedupeKey: 'ota-status',
            duration: 5000,
          });
        }
        return { status: 'error', message: msg };
      } finally {
        otaCheckInFlightRef.current = false;
      }
    },
    [applyPendingOtaIfSafe],
  );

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
      await syncBackgroundLocationTracking('OFFLINE').catch(() => {});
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
      recordMobilePollOutcome(me.pendingOffers.length);

      if (me.pendingOffers.length > 0) {
        logMobileDiagnostic({
          level: 'info',
          category: 'FLOW',
          event: 'mobile_offers_received_poll',
          message: `/api/rider/me returned ${me.pendingOffers.length} pending offer(s)`,
          route: '/api/rider/me',
          statusCode: 200,
          details: { offerIds: me.pendingOffers.map((o) => o.id), availability: me.rider.availabilityStatus },
        });
      }

      if (me.pendingOffers.length > 0 && !me.activeDelivery) {
        const currentIds = new Set(me.pendingOffers.map((o) => o.id));
        for (const id of Array.from(minimizedOfferIdsRef.current)) {
          if (!currentIds.has(id)) minimizedOfferIdsRef.current.delete(id);
        }
        const firstUnminimized = me.pendingOffers.find((o) => !minimizedOfferIdsRef.current.has(o.id));
        setActiveOfferModal((prev) => {
          if (prev && currentIds.has(prev.id)) {
            return me.pendingOffers.find((o) => o.id === prev.id) ?? prev;
          }
          return firstUnminimized ?? null;
        });
      } else if (me.activeDelivery || me.pendingOffers.length === 0) {
        minimizedOfferIdsRef.current.clear();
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
        await syncBackgroundLocationTracking('OFFLINE').catch(() => {});
        await clearStoredRiderToken();
        setRider(null);
        setDocuments([]);
        setActiveDelivery(null);
        setPendingOffers([]);
        setSubScreenStack(['MAIN']);
        setSosOpen(false);
        setDevToolsOpen(false);
        setActiveOfferModal(null);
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
    const errorUtils = (globalThis as {
      ErrorUtils?: {
        getGlobalHandler?: () => (error: unknown, isFatal?: boolean) => void;
        setGlobalHandler?: (handler: (error: unknown, isFatal?: boolean) => void) => void;
      };
    }).ErrorUtils;
    const prevHandler = errorUtils?.getGlobalHandler?.();
    if (errorUtils?.setGlobalHandler) {
      errorUtils.setGlobalHandler((err, isFatal) => {
        logMobileDiagnostic({
          level: 'error',
          category: 'ERROR',
          event: isFatal ? 'uncaught_fatal_js_error' : 'uncaught_js_error',
          message: err instanceof Error ? err.message : String(err),
          details: { isFatal: Boolean(isFatal) },
        });
        prevHandler?.(err, isFatal);
      });
    }

    setupAndroidNotificationChannels().catch(() => {});
    checkLocationPermissions().catch(() => {});
    refreshWorkspace().catch(() => {});
    const otaStartupTimer = setTimeout(() => {
      checkForOtaUpdate(false).catch(() => {});
    }, 4_500);

    return () => {
      clearTimeout(otaStartupTimer);
      if (prevHandler && errorUtils?.setGlobalHandler) {
        errorUtils.setGlobalHandler(prevHandler);
      }
    };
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

  const pushLiveGpsHeartbeat = useCallback(
    async (reason: 'mount' | 'resume' | 'interval' | 'manual'): Promise<boolean> => {
      const currentRider = riderRef.current;
      if (
        !currentRider ||
        currentRider.verificationStatus !== 'APPROVED' ||
        (currentRider.availabilityStatus !== 'ONLINE' && currentRider.availabilityStatus !== 'ON_DELIVERY')
      ) {
        return false;
      }
      if (gpsHeartbeatInFlightRef.current) return false;
      gpsHeartbeatInFlightRef.current = true;
      if (reason === 'manual') setSyncingGps(true);

      try {
        const fg = await Location.getForegroundPermissionsAsync().catch(() => ({ status: 'denied' }));
        if (fg.status !== 'granted') {
          setGpsWarning('Location permission required so dispatch can match orders.');
          return false;
        }
        const servicesOn = await Location.hasServicesEnabledAsync().catch(() => true);
        setGpsAvailable(Boolean(servicesOn));
        if (!servicesOn) {
          setGpsWarning('Turn on device Location (GPS) to remain eligible for offers.');
          return false;
        }

        let pos = await Location.getCurrentPositionAsync({
          accuracy: reason === 'manual' ? Location.Accuracy.High : Location.Accuracy.Balanced,
        }).catch(() => null);

        const isInvalidOrOld =
          !pos ||
          (pos.coords.latitude === 0 && pos.coords.longitude === 0) ||
          (pos.coords.accuracy ?? 999) > 150 ||
          (typeof pos.timestamp === 'number' && Date.now() - pos.timestamp > 45_000);

        if (isInvalidOrOld && reason !== 'manual') {
          const highPos = await Location.getCurrentPositionAsync({
            accuracy: Location.Accuracy.High,
          }).catch(() => null);
          if (highPos && !(highPos.coords.latitude === 0 && highPos.coords.longitude === 0)) {
            pos = highPos;
          }
        }

        if (!pos || (pos.coords.latitude === 0 && pos.coords.longitude === 0)) {
          const msg = 'Waiting for a valid GPS fix — move near an open area and tap Refresh GPS.';
          setGpsWarning(msg);
          recordMobileGpsTelemetry({ error: msg });
          logMobileDiagnostic({
            level: 'warn',
            category: 'GPS',
            event: 'fg_gps_no_fix',
            message: `${msg} (trigger: ${reason})`,
          });
          return false;
        }

        const acc = pos.coords.accuracy ?? 18;
        setSyncedGpsCoords({
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          accuracy: acc,
        });

        if (acc > 150) {
          const msg = `GPS accuracy is weak (±${Math.round(acc)}m, max 150m). Move near a window or outdoors and tap Refresh GPS.`;
          setGpsWarning(msg);
          recordMobileGpsTelemetry({ error: msg });
          logMobileDiagnostic({
            level: 'warn',
            category: 'GPS',
            event: 'fg_gps_accuracy_rejected',
            message: msg,
            details: { reason, accuracyMeters: Math.round(acc) },
          });
          return false;
        }

        const nowMs = Date.now();
        const fixAgeMs =
          typeof pos.timestamp === 'number' && Number.isFinite(pos.timestamp) ? nowMs - pos.timestamp : 0;
        const effectiveRecordedAt = new Date(
          fixAgeMs >= -30_000 && fixAgeMs <= 60_000 ? pos.timestamp : nowMs,
        ).toISOString();

        recordMobileGpsTelemetry({
          fix: {
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
            accuracy: acc,
            recordedAt: effectiveRecordedAt,
            source: 'foreground',
          },
        });

        await riderApi.sendLocation({
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          accuracyMeters: acc,
          headingDegrees: pos.coords.heading !== null && pos.coords.heading >= 0 ? pos.coords.heading : null,
          speedMps: pos.coords.speed !== null && pos.coords.speed >= 0 ? pos.coords.speed : null,
          recordedAt: effectiveRecordedAt,
          activeDeliveryId: activeDeliveryRef.current?.deliveryId ?? null,
        });

        const uploadedIso = new Date().toISOString();
        setGpsWarning(null);
        setLastGpsSyncAt(uploadedIso);
        recordMobileGpsTelemetry({ uploadedAt: uploadedIso, error: null });
        if (reason === 'manual' || reason === 'mount') {
          logMobileDiagnostic({
            level: 'info',
            category: 'GPS',
            event: 'fg_gps_synced',
            message: `Synced live GPS (${reason}, ±${Math.round(acc)}m)`,
            details: { reason, latitude: pos.coords.latitude, longitude: pos.coords.longitude, accuracyMeters: Math.round(acc) },
          });
        }
        return true;
      } catch (err) {
        if (err instanceof ApiRequestError && err.status === 409) {
          refreshWorkspace().catch(() => {});
          return false;
        }
        const msg = err instanceof Error ? err.message : 'Unable to sync GPS position with dispatch.';
        setGpsWarning(msg);
        recordMobileGpsTelemetry({ error: msg });
        return false;
      } finally {
        gpsHeartbeatInFlightRef.current = false;
        if (reason === 'manual') setSyncingGps(false);
      }
    },
    [refreshWorkspace],
  );

  // Foreground resume check
  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        checkLocationPermissions().catch(() => {});
        realtimeRef.current?.reconnectIfNeeded();
        pushLiveGpsHeartbeat('resume')
          .then(() => refreshWorkspace())
          .catch(() => refreshWorkspace().catch(() => {}));
        checkForOtaUpdate(false).catch(() => {});
      }
    });
    return () => sub.remove();
  }, [checkForOtaUpdate, checkLocationPermissions, pushLiveGpsHeartbeat, refreshWorkspace]);

  // Immediate + 45s foreground stationary GPS heartbeat across all screens while ONLINE or ON_DELIVERY
  useEffect(() => {
    if (
      !rider ||
      rider.verificationStatus !== 'APPROVED' ||
      (rider.availabilityStatus !== 'ONLINE' && rider.availabilityStatus !== 'ON_DELIVERY') ||
      !permissionsReady
    ) {
      return;
    }

    pushLiveGpsHeartbeat('mount')
      .then((sent) => {
        if (sent) {
          refreshWorkspace().catch(() => {});
        }
      })
      .catch(() => {});

    const timer = setInterval(() => {
      pushLiveGpsHeartbeat('interval')
        .then((sent) => {
          if (sent) {
            refreshWorkspace().catch(() => {});
          }
        })
        .catch(() => {});
    }, 45_000);

    return () => clearInterval(timer);
  }, [rider?.id, rider?.verificationStatus, rider?.availabilityStatus, permissionsReady, pushLiveGpsHeartbeat, refreshWorkspace]);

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
          minimizedOfferIdsRef.current.delete(offer.id);
          logMobileDiagnostic({
            level: 'info',
            category: 'REALTIME',
            event: 'realtime_rx_offer_received',
            message: `[DISPATCH] Received WS offer ${offer.orderNumber} (${offer.id})`,
            details: {
              orderId: offer.orderId,
              offerId: offer.id,
              dispatchSource: offer.dispatchSource ?? 'AUTO_WAVE',
            },
          });
          setPendingOffers((prev) => [offer, ...prev.filter((o) => o.id !== offer.id)]);
          if (!activeDeliveryRef.current) {
            setActiveOfferModal(offer);
          }
          notify.info(`${offer.pickupBusinessName} → ${offer.dropoffArea}`, {
            title: offer.isEmergencyRescue
              ? 'Urgent rescue offer'
              : offer.dispatchSource === 'MANUAL_ADMIN'
                ? 'Assigned delivery offer'
                : 'New delivery offer',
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
          refreshWorkspace().catch(() => {});
        } else if (msg.event === 'offer:cancelled' || msg.event === 'offer:expired') {
          const cancelledOfferId =
            typeof msg.data?.offerId === 'string' ? msg.data.offerId : null;
          const cancelledOrderId =
            typeof msg.data?.orderId === 'string' ? msg.data.orderId : null;
          if (cancelledOfferId) {
            minimizedOfferIdsRef.current.delete(cancelledOfferId);
          }
          setPendingOffers((prev) =>
            prev.filter((o) => {
              if (cancelledOfferId && o.id === cancelledOfferId) return false;
              if (cancelledOrderId && o.orderId === cancelledOrderId) return false;
              return true;
            }),
          );
          setActiveOfferModal((prev) => {
            if (!prev) return null;
            if (cancelledOfferId && prev.id === cancelledOfferId) return null;
            if (cancelledOrderId && prev.orderId === cancelledOrderId) return null;
            if (!cancelledOfferId && !cancelledOrderId) return null;
            return prev;
          });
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

  const navigateToSubScreen = useCallback((next: SubScreen) => {
    setSubScreenStack((prev) => pushSubScreen(prev, next));
  }, []);

  const navigateBackSubScreen = useCallback(() => {
    setSubScreenStack((prev) => popSubScreen(prev).nextStack);
  }, []);

  // Root-level modal fallbacks & double-back-to-exit guard when at top-level screens
  useHardwareBackHandler(
    () => {
      if (devToolsOpen) {
        setDevToolsOpen(false);
        return true;
      }
      if (sosOpen) {
        setSosOpen(false);
        return true;
      }
      if (activeOfferModal) {
        minimizedOfferIdsRef.current.add(activeOfferModal.id);
        setActiveOfferModal(null);
        return true;
      }
      return false;
    },
    { enabled: devToolsOpen || sosOpen || Boolean(activeOfferModal), priority: BACK_PRIORITY.MODAL },
  );

  useHardwareBackHandler(
    () => {
      const outcome = evaluateDoubleBackExit(lastRootBackAtRef.current, Date.now());
      if (outcome.shouldExit) {
        lastRootBackAtRef.current = null;
        notify.dismissAll();
        BackHandler.exitApp();
        return true;
      }
      lastRootBackAtRef.current = outcome.nextLastBackAtMs;
      notify.info('Press back again to exit Nítòsí Rider.', {
        dedupeKey: 'root-exit-hint',
        duration: 2000,
      });
      return true;
    },
    { enabled: !booting, priority: BACK_PRIORITY.ROOT },
  );

  const handleLogout = async () => {
    await notify.promise(
      async () => {
        await syncBackgroundLocationTracking('OFFLINE').catch(() => {});
        realtimeRef.current?.disconnect();
        await riderApi.logout();
        setRider(null);
        setDocuments([]);
        setActiveDelivery(null);
        setPendingOffers([]);
        setSubScreenStack(['MAIN']);
        setSosOpen(false);
        setDevToolsOpen(false);
        setActiveOfferModal(null);
        setAuthMode('LOGIN');
      },
      {
        loading: 'Signing out…',
        success: 'You have been signed out.',
        error: 'Could not complete sign out. Please try again.',
      },
      {
        dedupeKey: 'auth-logout',
      },
    );
  };

  return (
    <SafeAreaProvider>
      <NotificationProvider>
        <View style={styles.appRoot}>
          {booting ? (
            <SafeAreaView style={styles.center}>
              <StatusBar style="dark" backgroundColor={NITOSI_COLORS.bone} />
              <NitosiRiderLogo size="lg" layout="vertical" showSubtitle />
              <ActivityIndicator size="small" color={NITOSI_COLORS.terracottaDark} style={{ marginTop: 22 }} />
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
                      setSubScreenStack(['MAIN']);
                      setAuthMode('REGISTER');
                    }}
                  />
                ) : (
                  <RegistrationScreen
                    onRegistered={refreshWorkspace}
                    onBackToLogin={() => {
                      setSubScreenStack(['MAIN']);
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
                    navigateBackSubScreen();
                  }}
                  onBack={subScreen === 'UPDATE_PHOTO' ? navigateBackSubScreen : undefined}
                  onLogout={handleLogout}
                />
              ) : rider.verificationStatus !== 'APPROVED' ? (
                <VerificationStateScreen
                  rider={rider}
                  documents={documents}
                  onRefresh={refreshWorkspace}
                  onResubmit={() => navigateToSubScreen('UPDATE_PHOTO')}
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
                <HistoryEarningsScreen onBack={navigateBackSubScreen} />
              ) : subScreen === 'PROFILE' ? (
                <ProfileSettingsScreen
                  rider={rider}
                  onBack={navigateBackSubScreen}
                  onUpdated={refreshWorkspace}
                  onUpdatePhoto={() => navigateToSubScreen('UPDATE_PHOTO')}
                  onOpenDevTools={() => {
                    if (SHOW_DEVELOPER_TOOLS) setDevToolsOpen(true);
                  }}
                  onCheckOtaUpdate={SHOW_DEVELOPER_TOOLS ? () => checkForOtaUpdate(true) : undefined}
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
                  gpsWarning={gpsWarning}
                  lastGpsSyncAt={lastGpsSyncAt}
                  syncedGpsCoords={syncedGpsCoords}
                  syncingGps={syncingGps}
                  onRefresh={refreshWorkspace}
                  onSyncGpsAndJobs={async () => {
                    await pushLiveGpsHeartbeat('manual');
                    await refreshWorkspace();
                  }}
                  onOpenOffer={(offer) => setActiveOfferModal(offer)}
                  onOpenSos={() => setSosOpen(true)}
                  onOpenDevTools={() => {
                    if (SHOW_DEVELOPER_TOOLS) setDevToolsOpen(true);
                  }}
                  onOpenHistory={() => navigateToSubScreen('HISTORY')}
                  onOpenProfile={() => navigateToSubScreen('PROFILE')}
                />
              )}

              <OfferModal
                offer={activeOfferModal}
                clockOffsetMs={serverClockOffsetMs}
                onDismiss={() => {
                  if (activeOfferModal) {
                    minimizedOfferIdsRef.current.add(activeOfferModal.id);
                  }
                  setActiveOfferModal(null);
                }}
                onAccepted={async () => {
                  if (activeOfferModal) {
                    minimizedOfferIdsRef.current.delete(activeOfferModal.id);
                  }
                  setActiveOfferModal(null);
                  await refreshWorkspace();
                }}
                onDeclined={async () => {
                  if (activeOfferModal) {
                    minimizedOfferIdsRef.current.delete(activeOfferModal.id);
                  }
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

              {SHOW_DEVELOPER_TOOLS ? (
                <RiderDevToolsModal
                  visible={devToolsOpen}
                  onClose={() => setDevToolsOpen(false)}
                  rider={rider}
                  pendingOffers={pendingOffers}
                  networkConnected={networkConnected}
                  realtimeConnected={realtimeConnected}
                  permissionsReady={permissionsReady}
                  gpsAvailable={gpsAvailable}
                  gpsWarning={gpsWarning}
                  lastGpsSyncAt={lastGpsSyncAt}
                  syncedGpsCoords={syncedGpsCoords}
                  onRunSyncTest={async () => {
                    realtimeRef.current?.reconnectIfNeeded({ manual: true });
                    await pushLiveGpsHeartbeat('manual');
                    await refreshWorkspace();
                  }}
                  onCheckOtaUpdate={() => checkForOtaUpdate(true)}
                />
              ) : null}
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
