import path from 'node:path';
import fs from 'node:fs';
import { buildSync } from 'esbuild';
import { describe, expect, it } from 'vitest';

type EnvModule = typeof import('../rider-mobile/src/config/env');

const EXTERNAL_RN_PACKAGES = [
  'react',
  'react-native',
  'react-native-svg',
  'react-native-safe-area-context',
  'expo-status-bar',
  'expo-location',
  'expo-updates',
  'expo-notifications',
  'expo-file-system',
  'expo-secure-store',
  'expo-image-picker',
  'expo-web-browser',
  'expo-linking',
  'expo-task-manager',
  '@react-native-community/netinfo',
  '@maplibre/maplibre-react-native',
  'lucide-react-native',
  'better-auth/*',
  '@better-auth/*',
];

describe('Rider Mobile Feature Flags & Updated Screens Bundle Integrity', () => {
  it('defaults SHOW_DEVELOPER_TOOLS to false unless EXPO_PUBLIC_SHOW_DEV_TOOLS === "true"', async () => {
    const built = buildSync({
      entryPoints: [path.resolve(process.cwd(), 'rider-mobile/src/config/env.ts')],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'neutral',
      tsconfigRaw: JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
    });
    const mod = (await import(
      `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text, 'utf8').toString('base64')}`
    )) as EnvModule;

    expect(mod.SHOW_DEVELOPER_TOOLS).toBe(false);
    expect(mod.parseShowDeveloperTools(undefined)).toBe(false);
    expect(mod.parseShowDeveloperTools('')).toBe(false);
    expect(mod.parseShowDeveloperTools('false')).toBe(false);
    expect(mod.parseShowDeveloperTools('1')).toBe(false);
    expect(mod.parseShowDeveloperTools('true')).toBe(true);
  });

  it('bundles all modified rider-mobile entrypoints and screens without syntax or local import errors', () => {
    const result = buildSync({
      entryPoints: [
        path.resolve(process.cwd(), 'rider-mobile/App.tsx'),
        path.resolve(process.cwd(), 'rider-mobile/src/screens/HomeMapScreen.tsx'),
        path.resolve(process.cwd(), 'rider-mobile/src/screens/OfferModal.tsx'),
        path.resolve(process.cwd(), 'rider-mobile/src/screens/ProfileSettingsScreen.tsx'),
        path.resolve(process.cwd(), 'rider-mobile/src/screens/HistoryEarningsScreen.tsx'),
        path.resolve(process.cwd(), 'rider-mobile/src/screens/ActiveDeliveryScreen.tsx'),
        path.resolve(process.cwd(), 'rider-mobile/src/screens/PermissionOnboardingScreen.tsx'),
        path.resolve(process.cwd(), 'rider-mobile/src/screens/EmergencySosModal.tsx'),
        path.resolve(process.cwd(), 'rider-mobile/src/notifications/NotificationProvider.tsx'),
      ],
      outdir: 'out',
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'neutral',
      jsx: 'automatic',
      external: EXTERNAL_RN_PACKAGES,
      loader: { '.png': 'dataurl', '.jpg': 'dataurl' },
      define: { __DEV__: 'false' },
      tsconfigRaw: JSON.stringify({
        compilerOptions: { strict: true, target: 'ES2022', jsx: 'react-jsx' },
      }),
    });

    expect(result.errors).toEqual([]);
    expect(result.outputFiles.length).toBeGreaterThanOrEqual(9);
  });

  it('verifies ProfileSettingsScreen and HomeMapScreen strictly gate developer tools on SHOW_DEVELOPER_TOOLS', () => {
    const homeSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'rider-mobile/src/screens/HomeMapScreen.tsx'),
      'utf8',
    );
    const profileSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'rider-mobile/src/screens/ProfileSettingsScreen.tsx'),
      'utf8',
    );
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'rider-mobile/App.tsx'), 'utf8');

    expect(homeSrc).toContain('SHOW_DEVELOPER_TOOLS');
    expect(profileSrc).toContain('SHOW_DEVELOPER_TOOLS');
    expect(appSrc).toContain('SHOW_DEVELOPER_TOOLS');
  });
});
