import fs from 'node:fs';
import path from 'node:path';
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

describe('Rider Mobile Feature Flags, Brand Assets & Full UI Bundle Integrity', () => {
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

  it('bundles all rider-mobile entrypoints, screens, components, and navigation cleanly under strict TypeScript', () => {
    const entryPoints = [
      'rider-mobile/App.tsx',
      'rider-mobile/src/navigation/hardwareBack.ts',
      'rider-mobile/src/components/NitosiRiderLogo.tsx',
      'rider-mobile/src/components/ui.tsx',
      'rider-mobile/src/components/FormField.tsx',
      'rider-mobile/src/notifications/NotificationProvider.tsx',
      'rider-mobile/src/notifications/NotificationItem.tsx',
      'rider-mobile/src/screens/AuthScreen.tsx',
      'rider-mobile/src/screens/RegistrationScreen.tsx',
      'rider-mobile/src/screens/VehicleVerificationScreen.tsx',
      'rider-mobile/src/screens/VerificationStateScreen.tsx',
      'rider-mobile/src/screens/PermissionOnboardingScreen.tsx',
      'rider-mobile/src/screens/HomeMapScreen.tsx',
      'rider-mobile/src/screens/OfferModal.tsx',
      'rider-mobile/src/screens/ActiveDeliveryScreen.tsx',
      'rider-mobile/src/screens/HistoryEarningsScreen.tsx',
      'rider-mobile/src/screens/ProfileSettingsScreen.tsx',
      'rider-mobile/src/screens/EmergencySosModal.tsx',
      'rider-mobile/src/screens/RiderDevToolsModal.tsx',
    ].map((rel) => path.resolve(process.cwd(), rel));

    const result = buildSync({
      entryPoints,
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
    expect(result.outputFiles).toHaveLength(entryPoints.length);
  });

  it('gates developer tools strictly and avoids colored icon badges, pills, or heavy obsidian toast blocks', () => {
    const read = (rel: string) => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');

    const homeSrc = read('rider-mobile/src/screens/HomeMapScreen.tsx');
    const profileSrc = read('rider-mobile/src/screens/ProfileSettingsScreen.tsx');
    const appSrc = read('rider-mobile/App.tsx');
    const toastSrc = read('rider-mobile/src/notifications/NotificationItem.tsx');
    const regSrc = read('rider-mobile/src/screens/RegistrationScreen.tsx');
    const verifyStateSrc = read('rider-mobile/src/screens/VerificationStateScreen.tsx');
    const logoSrc = read('rider-mobile/src/components/NitosiRiderLogo.tsx');
    const sosSrc = read('rider-mobile/src/screens/EmergencySosModal.tsx');
    const devToolsSrc = read('rider-mobile/src/screens/RiderDevToolsModal.tsx');

    expect(homeSrc).toContain('SHOW_DEVELOPER_TOOLS');
    expect(profileSrc).toContain('SHOW_DEVELOPER_TOOLS');
    expect(appSrc).toContain('SHOW_DEVELOPER_TOOLS');

    // Removed faded colored icon badge boxes & static Approved pill badge
    expect(toastSrc).not.toContain('iconBadge');
    expect(toastSrc).toContain('NITOSI_COLORS.white');
    expect(toastSrc).toContain("alignSelf: 'center'");
    expect(profileSrc).not.toContain('selectorIconBox');
    expect(profileSrc).not.toContain('statusBadge');
    expect(regSrc).not.toContain('modeIconWrap');
    expect(verifyStateSrc).not.toContain('emblemWrap');

    // Optical typography fix for Android font metrics on NitosiRiderLogo
    expect(logoSrc).toContain('includeFontPadding: false');
    expect(logoSrc).toContain('NITOSI_FONTS');

    // Hidden modals do not render empty overlays or swallow Android Back
    expect(sosSrc).toContain('if (!visible) return null;');
    expect(sosSrc).toContain('onRequestClose');
    expect(devToolsSrc).toContain('if (!visible) return null;');
    expect(devToolsSrc).toContain('onRequestClose');
  });

  it('configures Android navigation bar, transparent notification_icon drawable, and metadata in build config', () => {
    const appJson = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'rider-mobile/app.json'), 'utf8'));
    const pluginSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'rider-mobile/plugins/withOptimizedAndroidBuild.js'),
      'utf8',
    );
    const notifPng = fs.readFileSync(path.resolve(process.cwd(), 'rider-mobile/assets/notification-icon.png'));

    expect(appJson.expo.androidNavigationBar).toEqual({
      backgroundColor: '#EDE9DF',
      barStyle: 'dark-content',
    });
    expect(pluginSrc).toContain('expo.modules.notifications.default_notification_icon');
    expect(pluginSrc).toContain('@drawable/notification_icon');
    // PNG colorType 6 === RGBA (transparent monochrome notification icon)
    expect(notifPng[25]).toBe(6);
  });
});
