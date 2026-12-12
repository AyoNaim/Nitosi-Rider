/**
 * Centralized mobile runtime environment & feature flags.
 *
 * NOTE: Expo inlines `process.env.EXPO_PUBLIC_*` references at bundle time only when
 * accessed statically. Keep direct `process.env.EXPO_PUBLIC_*` reads here.
 */

export function parseShowDeveloperTools(rawValue: unknown): boolean {
  return typeof rawValue === 'string' && rawValue.trim() === 'true';
}

/**
 * Controls visibility of Developer Utilities (`DevTools`, manual `Check for App Updates`
 * button, and `RiderDevToolsModal`). Disabled by default in normal user builds.
 */
export const SHOW_DEVELOPER_TOOLS: boolean = parseShowDeveloperTools(
  process.env.EXPO_PUBLIC_SHOW_DEV_TOOLS,
);
