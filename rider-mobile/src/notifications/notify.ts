import type { NotificationOptions, NotificationVariant } from './types';

export interface NotificationController {
  show: (variant: NotificationVariant, message: string, options?: NotificationOptions) => string;
  dismiss: (id: string) => void;
  dismissByKey: (dedupeKey: string) => void;
  dismissAll: () => void;
}

interface PendingDispatch {
  id: string;
  variant: NotificationVariant;
  message: string;
  options?: NotificationOptions;
}

let activeController: NotificationController | null = null;
const preMountQueue: PendingDispatch[] = [];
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
  if (preMountQueue.length >= 4) {
    preMountQueue.shift();
  }
  preMountQueue.push({ id, variant, message: cleanMessage, options });
  return id;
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

  dismiss: (id: string): void => {
    activeController?.dismiss(id);
  },

  dismissByKey: (dedupeKey: string): void => {
    activeController?.dismissByKey(dedupeKey);
  },

  dismissAll: (): void => {
    preMountQueue.length = 0;
    activeController?.dismissAll();
  },
};
