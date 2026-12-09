import { isStrictProductionRuntime } from './env';
import { emitStructuredLog } from '../middleware/requestLogger';

export interface DemoDataConfig {
  enabled: boolean;
  source: 'env' | 'default_disabled' | 'invalid_fail_closed';
  isValid: boolean;
  configuredValue: string | null;
}

let warnedInvalidValue: string | null = null;

/**
 * Centralized, fail-closed configuration for simulated, seeded, and demo records.
 *
 * Only the exact string "true" (case-insensitive, trimmed) enables demo mode.
 * Unset, empty, "false", or any unrecognized value (e.g. "yes", "1") resolves to false.
 */
export function getDemoDataConfig(): DemoDataConfig {
  const raw = process.env.ENABLE_DEMO_DATA;
  if (raw === undefined || raw.trim() === '') {
    return {
      enabled: false,
      source: 'default_disabled',
      isValid: true,
      configuredValue: null,
    };
  }

  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true') {
    return {
      enabled: true,
      source: 'env',
      isValid: true,
      configuredValue: 'true',
    };
  }

  if (normalized === 'false') {
    return {
      enabled: false,
      source: 'env',
      isValid: true,
      configuredValue: 'false',
    };
  }

  if (warnedInvalidValue !== normalized) {
    warnedInvalidValue = normalized;
    emitStructuredLog('warn', 'invalid_enable_demo_data_value', {
      configuredValue: raw.trim().slice(0, 32),
      fallbackEnabled: false,
    });
  }

  return {
    enabled: false,
    source: 'invalid_fail_closed',
    isValid: false,
    configuredValue: raw.trim(),
  };
}

export function isDemoDataEnabled(): boolean {
  return getDemoDataConfig().enabled;
}

export function assertSeedAllowed(options?: { forceProduction?: boolean }): void {
  const config = getDemoDataConfig();
  if (!config.enabled) {
    throw new Error(
      'Demo/seed execution aborted: set ENABLE_DEMO_DATA=true to run seed operations explicitly.',
    );
  }

  if (isStrictProductionRuntime()) {
    const allowProdEnv = process.env.ALLOW_PRODUCTION_SEED?.trim().toLowerCase() === 'true';
    if (!allowProdEnv || !options?.forceProduction) {
      throw new Error(
        'Refusing to seed demo data against a production runtime without both ALLOW_PRODUCTION_SEED=true and --force-production.',
      );
    }
  }
}
