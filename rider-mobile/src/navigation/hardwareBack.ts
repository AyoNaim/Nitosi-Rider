import { useEffect, useRef } from 'react';
import { BackHandler, Platform } from 'react-native';

export type SubScreen = 'MAIN' | 'HISTORY' | 'PROFILE' | 'UPDATE_PHOTO';

export const BACK_PRIORITY = {
  ROOT: 0,
  SCREEN: 100,
  INLINE_PANEL: 200,
  MODAL: 300,
  DIALOG: 400,
} as const;

export function currentSubScreen(stack: readonly SubScreen[]): SubScreen {
  if (stack.length === 0) return 'MAIN';
  return stack[stack.length - 1];
}

export function pushSubScreen(stack: readonly SubScreen[], next: SubScreen): SubScreen[] {
  const base: SubScreen[] = stack.length > 0 ? [...stack] : ['MAIN'];
  if (next === 'MAIN') {
    return ['MAIN'];
  }
  if (base[base.length - 1] === next) {
    return base;
  }
  return [...base, next];
}

export function popSubScreen(stack: readonly SubScreen[]): {
  nextStack: SubScreen[];
  popped: boolean;
} {
  if (stack.length <= 1) {
    return { nextStack: ['MAIN'], popped: false };
  }
  return {
    nextStack: stack.slice(0, stack.length - 1),
    popped: true,
  };
}

export function evaluateDoubleBackExit(
  lastBackAtMs: number | null,
  nowMs: number,
  windowMs = 2000,
): { shouldExit: boolean; nextLastBackAtMs: number | null } {
  if (lastBackAtMs !== null && nowMs - lastBackAtMs <= windowMs) {
    return { shouldExit: true, nextLastBackAtMs: null };
  }
  return { shouldExit: false, nextLastBackAtMs: nowMs };
}

export interface BackEntry {
  id: string;
  priority: number;
  seq: number;
  handler: () => boolean;
}

export class HardwareBackCoordinator {
  private entries = new Map<string, BackEntry>();
  private seqCounter = 0;

  register(id: string, priority: number, handler: () => boolean): () => void {
    this.seqCounter += 1;
    this.entries.set(id, {
      id,
      priority,
      seq: this.seqCounter,
      handler,
    });
    return () => {
      this.entries.delete(id);
    };
  }

  dispatch(): boolean {
    if (this.entries.size === 0) return false;
    const ordered = Array.from(this.entries.values()).sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      return b.seq - a.seq;
    });
    for (const entry of ordered) {
      try {
        if (entry.handler()) {
          return true;
        }
      } catch {
        // Never allow a single handler error to crash the back pipeline
      }
    }
    return false;
  }

  size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

export const hardwareBackCoordinator = new HardwareBackCoordinator();

let listenerHookSeq = 0;

/**
 * Registers a handler onto the single centralized hardware-back coordinator.
 * Guarantees LIFO + priority execution with zero duplicate BackHandler listeners.
 */
export function useHardwareBackHandler(
  handler: () => boolean,
  options: { enabled?: boolean; priority?: number } = {},
): void {
  const enabled = options.enabled ?? true;
  const priority = options.priority ?? BACK_PRIORITY.SCREEN;
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  const idRef = useRef<string | null>(null);
  if (idRef.current === null) {
    listenerHookSeq += 1;
    idRef.current = `back-handler-${listenerHookSeq}`;
  }

  useEffect(() => {
    if (!enabled) return;
    const id = idRef.current!;
    return hardwareBackCoordinator.register(id, priority, () => handlerRef.current());
  }, [enabled, priority]);
}

/**
 * Mounts the single root BackHandler subscription for Android.
 * Safe no-op on iOS (preserves native iOS swipe/navigation gestures) and Web.
 */
export function useRootAndroidBackListener(): void {
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () =>
      hardwareBackCoordinator.dispatch(),
    );
    return () => sub.remove();
  }, []);
}
