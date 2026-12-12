import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AccessibilityInfo,
  AppState,
  Platform,
  StatusBar as RNStatusBar,
  StyleSheet,
  Vibration,
  View,
} from 'react-native';
import { useSafeAreaInsets, type EdgeInsets } from 'react-native-safe-area-context';
import { NotificationItem } from './NotificationItem';
import { bindNotificationController, runPromiseNotification } from './notify';
import type {
  NotificationOptions,
  NotificationPromiseMessages,
  NotificationPromiseOptions,
  NotificationRecord,
  NotificationVariant,
} from './types';

const MAX_VISIBLE_NOTIFICATIONS = 2;
const MAX_QUEUED_NOTIFICATIONS = 6;
const DUPLICATE_COOLDOWN_MS = 1800;

const DEFAULT_DURATIONS: Record<NotificationVariant, number> = {
  success: 3200,
  info: 3400,
  warning: 4600,
  error: 5800,
  loading: 0,
};

interface TimerEntry {
  timeout: ReturnType<typeof setTimeout> | null;
  remainingMs: number;
  startedAt: number | null;
}

interface NotificationActionsContextValue {
  show: (variant: NotificationVariant, message: string, options?: NotificationOptions) => string;
  dismiss: (id: string) => void;
  dismissByKey: (dedupeKey: string) => void;
  dismissAll: () => void;
  has: (id: string) => boolean;
}

interface NotificationStateContextValue {
  visibleNotifications: NotificationRecord[];
  reducedMotion: boolean;
  insets: EdgeInsets;
  modalStack: string[];
  registerModalHost: (modalId: string) => void;
  unregisterModalHost: (modalId: string) => void;
  dismiss: (id: string) => void;
}

const NotificationActionsContext = createContext<NotificationActionsContextValue | null>(null);
const NotificationStateContext = createContext<NotificationStateContextValue | null>(null);

let idCounter = 0;
function createNotificationId(): string {
  idCounter += 1;
  return `notif-${Date.now()}-${idCounter}`;
}

function triggerRestrainedHaptic(variant: NotificationVariant, enabled: boolean): void {
  if (!enabled || Platform.OS === 'web') return;
  try {
    if (variant === 'error' || variant === 'warning') {
      Vibration.vibrate(24);
    } else {
      Vibration.vibrate(12);
    }
  } catch {
    // Device or runtime does not allow vibration; ignore safely.
  }
}

export function NotificationProvider({ children }: { children: React.ReactNode }) {
  const insets = useSafeAreaInsets();
  const [visibleNotifications, setVisibleNotifications] = useState<NotificationRecord[]>([]);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [modalStack, setModalStack] = useState<string[]>([]);

  const visibleRef = useRef<NotificationRecord[]>([]);
  visibleRef.current = visibleNotifications;
  const queueRef = useRef<NotificationRecord[]>([]);
  const timersRef = useRef<Map<string, TimerEntry>>(new Map());
  const recentlyShownAtRef = useRef<Map<string, number>>(new Map());
  const appActiveRef = useRef<boolean>(AppState.currentState === 'active');

  const clearTimer = useCallback((id: string) => {
    const entry = timersRef.current.get(id);
    if (entry?.timeout) {
      clearTimeout(entry.timeout);
    }
    timersRef.current.delete(id);
  }, []);

  const has = useCallback(
    (id: string) =>
      visibleRef.current.some((item) => item.id === id) ||
      queueRef.current.some((item) => item.id === id),
    [],
  );

  const dismiss = useCallback(
    (id: string) => {
      clearTimer(id);
      queueRef.current = queueRef.current.filter((item) => item.id !== id);
      const nextVisible = visibleRef.current.filter((item) => item.id !== id);
      if (nextVisible.length < MAX_VISIBLE_NOTIFICATIONS && queueRef.current.length > 0) {
        const promoted = queueRef.current.shift()!;
        visibleRef.current = [promoted, ...nextVisible];
      } else {
        visibleRef.current = nextVisible;
      }
      setVisibleNotifications(visibleRef.current);
    },
    [clearTimer],
  );

  const startOrResetTimer = useCallback(
    (record: NotificationRecord) => {
      clearTimer(record.id);
      if (record.persistent || record.duration <= 0) return;

      const entry: TimerEntry = {
        timeout: null,
        remainingMs: record.duration,
        startedAt: appActiveRef.current ? Date.now() : null,
      };
      if (appActiveRef.current) {
        entry.timeout = setTimeout(() => {
          dismiss(record.id);
        }, record.duration);
      }
      timersRef.current.set(record.id, entry);
    },
    [clearTimer, dismiss],
  );

  // Start timers for newly promoted visible notifications from the queue
  useEffect(() => {
    for (const item of visibleNotifications) {
      if (!item.persistent && item.duration > 0 && !timersRef.current.has(item.id)) {
        startOrResetTimer(item);
      }
    }
  }, [visibleNotifications, startOrResetTimer]);

  const dismissByKey = useCallback(
    (dedupeKey: string) => {
      const activeMatch = visibleRef.current.find((item) => item.dedupeKey === dedupeKey);
      if (activeMatch) {
        dismiss(activeMatch.id);
      }
      queueRef.current = queueRef.current.filter((item) => item.dedupeKey !== dedupeKey);
    },
    [dismiss],
  );

  const dismissAll = useCallback(() => {
    for (const entry of timersRef.current.values()) {
      if (entry.timeout) clearTimeout(entry.timeout);
    }
    timersRef.current.clear();
    queueRef.current = [];
    visibleRef.current = [];
    setVisibleNotifications([]);
  }, []);

  const show = useCallback(
    (variant: NotificationVariant, rawMessage: string, options?: NotificationOptions): string => {
      const message = rawMessage.trim();
      if (!message) return '';

      const title = options?.title?.trim() || undefined;
      const dedupeKey = options?.dedupeKey || `${variant}:${title ?? ''}:${message}`;
      const now = Date.now();

      const matchRecord = (item: NotificationRecord) =>
        (options?.id ? item.id === options.id : false) || item.dedupeKey === dedupeKey;

      const existingVisible = visibleRef.current.find(matchRecord);
      const persistent = Boolean(
        options?.persistent || options?.duration === 0 || variant === 'loading',
      );
      const duration = persistent
        ? 0
        : Math.max(1500, options?.duration ?? DEFAULT_DURATIONS[variant]);

      if (existingVisible) {
        const lastAt = recentlyShownAtRef.current.get(dedupeKey) ?? 0;
        const transitionedFromLoading = existingVisible.variant === 'loading' && variant !== 'loading';
        const updatedRecord: NotificationRecord = {
          ...existingVisible,
          variant,
          message,
          title,
          duration,
          persistent,
          dismissible: options?.dismissible ?? true,
          action: options?.action,
          haptic: options?.haptic ?? existingVisible.haptic,
          updatedAt: now,
        };
        recentlyShownAtRef.current.set(dedupeKey, now);
        visibleRef.current = visibleRef.current.map((item) =>
          item.id === existingVisible.id ? updatedRecord : item,
        );
        setVisibleNotifications(visibleRef.current);
        startOrResetTimer(updatedRecord);
        if (transitionedFromLoading) {
          triggerRestrainedHaptic(variant, Boolean(updatedRecord.haptic));
        }
        if (transitionedFromLoading || now - lastAt > DUPLICATE_COOLDOWN_MS) {
          AccessibilityInfo.announceForAccessibility?.(
            title ? `${title}. ${message}` : message,
          );
        }
        return existingVisible.id;
      }

      const queuedIndex = queueRef.current.findIndex(matchRecord);
      if (queuedIndex >= 0) {
        const existingQueued = queueRef.current[queuedIndex];
        queueRef.current[queuedIndex] = {
          ...existingQueued,
          variant,
          message,
          title,
          duration,
          persistent,
          dismissible: options?.dismissible ?? true,
          action: options?.action,
          haptic: options?.haptic ?? existingQueued.haptic,
          updatedAt: now,
        };
        return existingQueued.id;
      }

      if (options?.updateOnlyIfActive) {
        return '';
      }

      const id = options?.id || createNotificationId();
      const record: NotificationRecord = {
        id,
        variant,
        message,
        title,
        duration,
        persistent,
        dismissible: options?.dismissible ?? true,
        dedupeKey,
        action: options?.action,
        haptic: Boolean(options?.haptic),
        createdAt: now,
        updatedAt: now,
      };

      recentlyShownAtRef.current.set(dedupeKey, now);
      triggerRestrainedHaptic(variant, record.haptic);
      AccessibilityInfo.announceForAccessibility?.(title ? `${title}. ${message}` : message);

      const prev = visibleRef.current;
      if (prev.length < MAX_VISIBLE_NOTIFICATIONS) {
        visibleRef.current = [record, ...prev];
      } else if (variant === 'error' || variant === 'warning') {
        const evicted = prev[prev.length - 1];
        if (evicted) clearTimer(evicted.id);
        visibleRef.current = [record, ...prev.slice(0, MAX_VISIBLE_NOTIFICATIONS - 1)];
      } else {
        if (queueRef.current.length >= MAX_QUEUED_NOTIFICATIONS) {
          queueRef.current.shift();
        }
        queueRef.current.push(record);
        return id;
      }

      setVisibleNotifications(visibleRef.current);
      if (!record.persistent && record.duration > 0) {
        startOrResetTimer(record);
      }

      return id;
    },
    [clearTimer, startOrResetTimer],
  );

  // Sync imperative notify module with mounted provider
  useEffect(() => {
    bindNotificationController({
      show,
      dismiss,
      dismissByKey,
      dismissAll,
      has,
    });
    return () => {
      bindNotificationController(null);
      dismissAll();
    };
  }, [dismiss, dismissAll, dismissByKey, has, show]);

  // Respect system reduce-motion accessibility preference
  useEffect(() => {
    let active = true;
    AccessibilityInfo.isReduceMotionEnabled?.()
      .then((enabled) => {
        if (active) setReducedMotion(Boolean(enabled));
      })
      .catch(() => {});

    const sub = AccessibilityInfo.addEventListener?.('reduceMotionChanged', (enabled) => {
      setReducedMotion(Boolean(enabled));
    });
    return () => {
      active = false;
      sub?.remove?.();
    };
  }, []);

  // Pause active auto-dismiss timers while app is backgrounded, resume on foreground
  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      const isNowActive = nextState === 'active';
      appActiveRef.current = isNowActive;
      const now = Date.now();

      if (!isNowActive) {
        for (const entry of timersRef.current.values()) {
          if (entry.timeout) {
            clearTimeout(entry.timeout);
            entry.timeout = null;
          }
          if (entry.startedAt !== null) {
            entry.remainingMs = Math.max(600, entry.remainingMs - (now - entry.startedAt));
            entry.startedAt = null;
          }
        }
      } else {
        for (const [id, entry] of timersRef.current.entries()) {
          if (!entry.timeout && entry.remainingMs > 0) {
            entry.startedAt = now;
            entry.timeout = setTimeout(() => {
              dismiss(id);
            }, entry.remainingMs);
          }
        }
      }
    });
    return () => sub.remove();
  }, [dismiss]);

  const registerModalHost = useCallback((modalId: string) => {
    setModalStack((prev) => (prev.includes(modalId) ? prev : [...prev, modalId]));
  }, []);

  const unregisterModalHost = useCallback((modalId: string) => {
    setModalStack((prev) => prev.filter((id) => id !== modalId));
  }, []);

  const actionsValue = useMemo<NotificationActionsContextValue>(
    () => ({
      show,
      dismiss,
      dismissByKey,
      dismissAll,
      has,
    }),
    [dismiss, dismissAll, dismissByKey, has, show],
  );

  const stateValue = useMemo<NotificationStateContextValue>(
    () => ({
      visibleNotifications,
      reducedMotion,
      insets,
      modalStack,
      registerModalHost,
      unregisterModalHost,
      dismiss,
    }),
    [
      dismiss,
      insets,
      modalStack,
      reducedMotion,
      registerModalHost,
      unregisterModalHost,
      visibleNotifications,
    ],
  );

  return (
    <NotificationActionsContext.Provider value={actionsValue}>
      <NotificationStateContext.Provider value={stateValue}>
        {children}
      </NotificationStateContext.Provider>
    </NotificationActionsContext.Provider>
  );
}

export function useNotify() {
  const actions = useContext(NotificationActionsContext);
  if (!actions) {
    throw new Error('useNotify must be used inside NotificationProvider');
  }

  return useMemo(
    () => ({
      show: actions.show,
      success: (message: string, options?: NotificationOptions) =>
        actions.show('success', message, options),
      error: (message: string, options?: NotificationOptions) =>
        actions.show('error', message, options),
      info: (message: string, options?: NotificationOptions) =>
        actions.show('info', message, options),
      warning: (message: string, options?: NotificationOptions) =>
        actions.show('warning', message, options),
      loading: (message: string, options?: NotificationOptions) =>
        actions.show('loading', message, {
          persistent: true,
          dismissible: false,
          ...options,
        }),
      promise: <T,>(
        promiseOrFactory: Promise<T> | (() => Promise<T>),
        messages: NotificationPromiseMessages<T>,
        options?: NotificationPromiseOptions,
      ) =>
        runPromiseNotification(
          actions.show,
          actions.dismiss,
          actions.has,
          promiseOrFactory,
          messages,
          options,
        ),
      dismiss: actions.dismiss,
      dismissByKey: actions.dismissByKey,
      dismissAll: actions.dismissAll,
    }),
    [actions],
  );
}

interface NotificationViewportProps {
  /** Omit for the root screen layer; pass an ID inside React Native <Modal> layers. */
  modalId?: string;
  /** Optional visibility flag when rendered inside an always-mounted Modal component. */
  active?: boolean;
}

/**
 * Floating global notification presentation layer.
 * Renders cleanly on top of normal screens AND promotes itself into the topmost active React Native <Modal>
 * so notifications are never obscured behind native Android modal windows.
 */
export function NotificationViewport({ modalId, active = true }: NotificationViewportProps) {
  const ctx = useContext(NotificationStateContext);
  const registerModalHost = ctx?.registerModalHost;
  const unregisterModalHost = ctx?.unregisterModalHost;

  useEffect(() => {
    if (!modalId || !active || !registerModalHost || !unregisterModalHost) return;
    registerModalHost(modalId);
    return () => {
      unregisterModalHost(modalId);
    };
  }, [active, modalId, registerModalHost, unregisterModalHost]);

  if (!ctx) return null;

  const isTopLayer = modalId
    ? active && ctx.modalStack[ctx.modalStack.length - 1] === modalId
    : ctx.modalStack.length === 0;

  if (!isTopLayer || ctx.visibleNotifications.length === 0) {
    return null;
  }

  const androidStatusHeight = Platform.OS === 'android' ? RNStatusBar.currentHeight ?? 0 : 0;
  const topOffset = Math.max(ctx.insets.top, androidStatusHeight, 8) + 6;
  const horizontalLeft = Math.max(ctx.insets.left, 14);
  const horizontalRight = Math.max(ctx.insets.right, 14);

  return (
    <View
      pointerEvents="box-none"
      style={[
        styles.viewport,
        {
          top: topOffset,
          left: horizontalLeft,
          right: horizontalRight,
        },
      ]}
    >
      <View pointerEvents="box-none" style={styles.stackContainer}>
        {ctx.visibleNotifications.map((item) => (
          <NotificationItem
            key={item.id}
            item={item}
            reducedMotion={ctx.reducedMotion}
            onDismiss={ctx.dismiss}
          />
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  viewport: {
    position: 'absolute',
    zIndex: 9999,
    elevation: 24,
    alignItems: 'center',
  },
  stackContainer: {
    width: '100%',
    maxWidth: 420,
    alignItems: 'center',
    gap: 8,
  },
});
