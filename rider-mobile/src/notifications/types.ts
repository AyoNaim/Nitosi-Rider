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
  /** Keep visible until dismissed manually or replaced via dedupeKey / matching id. */
  persistent?: boolean;
  /** Allow swipe/close dismissal. Defaults to true (including dismissible loading states unless overridden). */
  dismissible?: boolean;
  /** Prevent duplicate stacking; updates the active notification in-place when matched. */
  dedupeKey?: string;
  /** Optional single contextual action button such as "Retry" or "View offer". */
  action?: NotificationAction;
  /** Trigger restrained tactile feedback on supported devices for important events. */
  haptic?: boolean;
  /** Internal flag: skip recreating a toast if the user already dismissed it before completion. */
  updateOnlyIfActive?: boolean;
}

export interface NotificationOutcomeConfig {
  message: string;
  title?: string;
  duration?: number;
  action?: NotificationAction;
  haptic?: boolean;
}

export type NotificationOutcome<Arg> =
  | string
  | NotificationOutcomeConfig
  | ((value: Arg) => string | NotificationOutcomeConfig | null | undefined);

export interface NotificationPromiseMessages<T> {
  loading: string;
  success: NotificationOutcome<T>;
  error?: NotificationOutcome<unknown>;
  loadingTitle?: string;
  /** Optional predicate to treat resolved HTTP-200 failure envelopes as errors. */
  isAppError?: (value: T) => boolean | string | null | undefined;
}

export interface NotificationPromiseOptions {
  id?: string;
  dedupeKey?: string;
  dismissible?: boolean;
  haptic?: boolean;
  fallbackErrorMessage?: string;
  successDuration?: number;
  errorDuration?: number;
  /**
   * When true, resolving/rejecting after the user manually dismissed the loading toast
   * suppresses surfacing a replacement outcome toast (errors still default to silent unless specified).
   */
  suppressIfDismissed?: boolean;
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
