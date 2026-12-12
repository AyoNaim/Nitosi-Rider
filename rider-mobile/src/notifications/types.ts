export type NotificationVariant = 'success' | 'error' | 'info' | 'warning' | 'loading';

export interface NotificationAction {
  label: string;
  onPress: () => void | Promise<void>;
  /** Defaults to true. Dismisses the notification automatically after the action handler runs. */
  closeOnPress?: boolean;
}

export interface NotificationOptions {
  /** Optional explicit identifier. */
  id?: string;
  /** Optional concise heading. Keep simple notifications title-free for minimal visual noise. */
  title?: string;
  /** Auto-dismiss delay in milliseconds. Use 0 or persistent: true to keep until dismissed. */
  duration?: number;
  /** Keep visible until dismissed manually or replaced via dedupeKey. */
  persistent?: boolean;
  /** Allow swipe/close dismissal. Defaults to true (false while loading unless explicitly overridden). */
  dismissible?: boolean;
  /** Prevent duplicate stacking; updates the active notification in-place when matched. */
  dedupeKey?: string;
  /** Optional single contextual action button such as "Retry" or "View offer". */
  action?: NotificationAction;
  /** Trigger restrained tactile feedback on supported devices for important events. */
  haptic?: boolean;
}

export interface NotificationRecord {
  id: string;
  variant: NotificationVariant;
  message: string;
  title?: string;
  duration: number;
  persistent: boolean;
  dismissible: boolean;
  dedupeKey: string;
  action?: NotificationAction;
  haptic: boolean;
  createdAt: number;
  updatedAt: number;
}
