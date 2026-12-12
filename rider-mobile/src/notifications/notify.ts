import { detectAppLevelError, toSafeToastErrorMessage } from './errorMessage';
import type {
  NotificationOptions,
  NotificationOutcome,
  NotificationOutcomeConfig,
  NotificationPromiseMessages,
  NotificationPromiseOptions,
  NotificationVariant,
} from './types';

export interface NotificationController {
  show: (variant: NotificationVariant, message: string, options?: NotificationOptions) => string;
  dismiss: (id: string) => void;
  dismissByKey: (dedupeKey: string) => void;
  dismissAll: () => void;
  has?: (id: string) => boolean;
}

interface PendingDispatch {
  id: string;
  variant: NotificationVariant;
  message: string;
  options?: NotificationOptions;
}

let activeController: NotificationController | null = null;
const preMountQueue: PendingDispatch[] = [];
const manuallyDismissedPreMountIds = new Set<string>();
let localSeq = 0;

function nextId(): string {
  localSeq += 1;
  return `nitosi-notif-${Date.now()}-${localSeq}`;
}

export function bindNotificationController(controller: NotificationController | null): void {
  activeController = controller;
  if (controller && preMountQueue.length > 0) {
    const flushed = preMountQueue.splice(0, preMountQueue.length);
    for (const item of flushed) {
      controller.show(item.variant, item.message, { ...item.options, id: item.id });
    }
  }
}

function dispatch(variant: NotificationVariant, message: string, options?: NotificationOptions): string {
  const cleanMessage = message.trim();
  if (!cleanMessage) return '';
  if (activeController) {
    return activeController.show(variant, cleanMessage, options);
  }
  const id = options?.id || nextId();
  if (options?.updateOnlyIfActive) {
    const existingIndex = preMountQueue.findIndex(
      (item) => item.id === id || (options.dedupeKey && item.options?.dedupeKey === options.dedupeKey),
    );
    if (existingIndex < 0) {
      return '';
    }
    preMountQueue[existingIndex] = { id, variant, message: cleanMessage, options };
    return id;
  }
  if (preMountQueue.length >= 4) {
    preMountQueue.shift();
  }
  preMountQueue.push({ id, variant, message: cleanMessage, options });
  return id;
}

function isToastStillActive(id: string): boolean {
  if (manuallyDismissedPreMountIds.has(id)) {
    return false;
  }
  if (activeController) {
    return activeController.has ? activeController.has(id) : true;
  }
  return preMountQueue.some((item) => item.id === id);
}

function resolveOutcome<Arg>(
  outcome: NotificationOutcome<Arg> | undefined,
  arg: Arg,
  fallbackMessage: string,
): NotificationOutcomeConfig | null {
  if (outcome === undefined) {
    return { message: fallbackMessage };
  }
  const evaluated = typeof outcome === 'function' ? outcome(arg) : outcome;
  if (evaluated === null || evaluated === undefined) {
    return null;
  }
  if (typeof evaluated === 'string') {
    const trimmed = evaluated.trim();
    return trimmed ? { message: trimmed } : null;
  }
  const trimmed = evaluated.message.trim();
  return trimmed ? { ...evaluated, message: trimmed } : null;
}

export async function runPromiseNotification<T>(
  showFn: (variant: NotificationVariant, message: string, options?: NotificationOptions) => string,
  dismissFn: (id: string) => void,
  isActiveFn: ((id: string) => boolean) | undefined,
  promiseOrFactory: Promise<T> | (() => Promise<T>),
  messages: NotificationPromiseMessages<T>,
  options?: NotificationPromiseOptions,
): Promise<T> {
  const id = options?.id || nextId();
  const dedupeKey = options?.dedupeKey || `promise:${id}`;
  const suppressIfDismissed = options?.suppressIfDismissed ?? true;

  showFn('loading', messages.loading, {
    id,
    dedupeKey,
    title: messages.loadingTitle,
    persistent: true,
    dismissible: options?.dismissible ?? true,
  });

  try {
    const promise = typeof promiseOrFactory === 'function' ? promiseOrFactory() : promiseOrFactory;
    const value = await promise;

    if (messages.isAppError) {
      const appErrorFlag = messages.isAppError(value);
      if (appErrorFlag) {
        throw new Error(
          typeof appErrorFlag === 'string'
            ? appErrorFlag
            : options?.fallbackErrorMessage || 'Request could not be completed.',
        );
      }
    } else {
      const autoAppError = detectAppLevelError(value);
      if (autoAppError) {
        throw autoAppError;
      }
    }

    const stillActive = isActiveFn ? isActiveFn(id) : true;
    if (suppressIfDismissed && !stillActive) {
      return value;
    }

    const resolvedSuccess = resolveOutcome(messages.success, value, '');
    if (!resolvedSuccess) {
      dismissFn(id);
      return value;
    }

    showFn('success', resolvedSuccess.message, {
      id,
      dedupeKey,
      title: resolvedSuccess.title,
      duration: resolvedSuccess.duration ?? options?.successDuration,
      action: resolvedSuccess.action,
      haptic: resolvedSuccess.haptic ?? options?.haptic ?? true,
      persistent: false,
      dismissible: true,
      updateOnlyIfActive: suppressIfDismissed,
    });

    return value;
  } catch (err) {
    const stillActive = isActiveFn ? isActiveFn(id) : true;
    if (suppressIfDismissed && !stillActive) {
      throw err;
    }

    const safeDefault = toSafeToastErrorMessage(
      err,
      options?.fallbackErrorMessage || 'Action failed. Please try again.',
    );
    const resolvedError =
      messages.error === undefined
        ? { message: safeDefault }
        : resolveOutcome(messages.error, err, safeDefault);

    if (!resolvedError) {
      dismissFn(id);
      throw err;
    }

    const safeMessage = toSafeToastErrorMessage(
      resolvedError.message,
      options?.fallbackErrorMessage || safeDefault,
    );

    showFn('error', safeMessage, {
      id,
      dedupeKey,
      title: resolvedError.title,
      duration: resolvedError.duration ?? options?.errorDuration,
      action: resolvedError.action,
      haptic: resolvedError.haptic ?? options?.haptic ?? true,
      persistent: false,
      dismissible: true,
      updateOnlyIfActive: suppressIfDismissed,
    });

    throw err;
  }
}

export const notify = {
  show: (variant: NotificationVariant, message: string, options?: NotificationOptions): string =>
    dispatch(variant, message, options),

  success: (message: string, options?: NotificationOptions): string =>
    dispatch('success', message, options),

  error: (message: string, options?: NotificationOptions): string =>
    dispatch('error', message, options),

  info: (message: string, options?: NotificationOptions): string =>
    dispatch('info', message, options),

  warning: (message: string, options?: NotificationOptions): string =>
    dispatch('warning', message, options),

  loading: (message: string, options?: NotificationOptions): string =>
    dispatch('loading', message, {
      persistent: true,
      dismissible: false,
      ...options,
    }),

  promise: <T>(
    promiseOrFactory: Promise<T> | (() => Promise<T>),
    messages: NotificationPromiseMessages<T>,
    options?: NotificationPromiseOptions,
  ): Promise<T> =>
    runPromiseNotification(
      dispatch,
      (id) => notify.dismiss(id),
      isToastStillActive,
      promiseOrFactory,
      messages,
      options,
    ),

  dismiss: (id: string): void => {
    manuallyDismissedPreMountIds.add(id);
    if (manuallyDismissedPreMountIds.size > 40) {
      const oldest = manuallyDismissedPreMountIds.values().next().value;
      if (oldest) manuallyDismissedPreMountIds.delete(oldest);
    }
    const idx = preMountQueue.findIndex((item) => item.id === id);
    if (idx >= 0) {
      preMountQueue.splice(idx, 1);
    }
    activeController?.dismiss(id);
  },

  dismissByKey: (dedupeKey: string): void => {
    for (let i = preMountQueue.length - 1; i >= 0; i -= 1) {
      if (preMountQueue[i]?.options?.dedupeKey === dedupeKey) {
        manuallyDismissedPreMountIds.add(preMountQueue[i].id);
        preMountQueue.splice(i, 1);
      }
    }
    activeController?.dismissByKey(dedupeKey);
  },

  dismissAll: (): void => {
    preMountQueue.length = 0;
    manuallyDismissedPreMountIds.clear();
    activeController?.dismissAll();
  },
};
