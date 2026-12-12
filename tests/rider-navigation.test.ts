import path from 'node:path';
import { build, buildSync, type Plugin } from 'esbuild';
import { describe, expect, it } from 'vitest';
import type { RiderProfile } from '../rider-mobile/src/types';

type HardwareBackModule = typeof import('../rider-mobile/src/navigation/hardwareBack');
type ProfileValidationModule = typeof import('../rider-mobile/src/lib/profileValidation');

const rnStubPlugin: Plugin = {
  name: 'rn-test-stub',
  setup(buildApi) {
    buildApi.onResolve({ filter: /^(react|react-native)$/ }, (args) => ({
      path: args.path,
      namespace: 'rn-stub',
    }));
    buildApi.onLoad({ filter: /.*/, namespace: 'rn-stub' }, (args) => {
      if (args.path === 'react') {
        return {
          contents: `
            export function useEffect() {}
            export function useRef(init) { return { current: init }; }
          `,
          loader: 'js',
        };
      }
      return {
        contents: `
          export const Platform = { OS: 'android' };
          export const BackHandler = { addEventListener: () => ({ remove() {} }) };
        `,
        loader: 'js',
      };
    });
  },
};

async function loadHardwareBackModule(): Promise<HardwareBackModule> {
  const res = await build({
    entryPoints: [path.resolve(process.cwd(), 'rider-mobile/src/navigation/hardwareBack.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    plugins: [rnStubPlugin],
    tsconfigRaw: JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
  });
  return (await import(
    `data:text/javascript;base64,${Buffer.from(res.outputFiles[0].text, 'utf8').toString('base64')}`
  )) as HardwareBackModule;
}

async function loadProfileValidationModule(): Promise<ProfileValidationModule> {
  const res = buildSync({
    entryPoints: [path.resolve(process.cwd(), 'rider-mobile/src/lib/profileValidation.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    tsconfigRaw: JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
  });
  return (await import(
    `data:text/javascript;base64,${Buffer.from(res.outputFiles[0].text, 'utf8').toString('base64')}`
  )) as ProfileValidationModule;
}

describe('Rider Mobile Hardware Back Navigation, Sub-Screen Stack & Dirty Form Checks', () => {
  it('pushes and pops nested sub-screens deterministically without losing parent context', async () => {
    const nav = await loadHardwareBackModule();

    let stack = nav.pushSubScreen(['MAIN'], 'PROFILE');
    expect(stack).toEqual(['MAIN', 'PROFILE']);
    expect(nav.currentSubScreen(stack)).toBe('PROFILE');

    // Duplicate push to active route is a no-op
    expect(nav.pushSubScreen(stack, 'PROFILE')).toEqual(['MAIN', 'PROFILE']);

    // Navigate from Profile -> Update Photo -> Back -> Profile -> Back -> Home
    stack = nav.pushSubScreen(stack, 'UPDATE_PHOTO');
    expect(stack).toEqual(['MAIN', 'PROFILE', 'UPDATE_PHOTO']);
    expect(nav.currentSubScreen(stack)).toBe('UPDATE_PHOTO');

    const pop1 = nav.popSubScreen(stack);
    expect(pop1.popped).toBe(true);
    expect(pop1.nextStack).toEqual(['MAIN', 'PROFILE']);
    expect(nav.currentSubScreen(pop1.nextStack)).toBe('PROFILE');

    const pop2 = nav.popSubScreen(pop1.nextStack);
    expect(pop2.popped).toBe(true);
    expect(pop2.nextStack).toEqual(['MAIN']);

    // Popping root stack does not underflow
    const popRoot = nav.popSubScreen(pop2.nextStack);
    expect(popRoot.popped).toBe(false);
    expect(popRoot.nextStack).toEqual(['MAIN']);
  });

  it('dispatches HardwareBackCoordinator in strict DIALOG > MODAL > INLINE_PANEL > SCREEN > ROOT LIFO order', async () => {
    const nav = await loadHardwareBackModule();
    const coordinator = new nav.HardwareBackCoordinator();
    const log: string[] = [];

    const unsubRoot = coordinator.register('root', nav.BACK_PRIORITY.ROOT, () => {
      log.push('root');
      return true;
    });
    const unsubScreen = coordinator.register('screen', nav.BACK_PRIORITY.SCREEN, () => {
      log.push('screen');
      return true;
    });
    const unsubModalA = coordinator.register('modalA', nav.BACK_PRIORITY.MODAL, () => {
      log.push('modalA');
      return false; // declined -> falls through to next registered MODAL/lower layer
    });
    const unsubModalB = coordinator.register('modalB', nav.BACK_PRIORITY.MODAL, () => {
      log.push('modalB');
      return true;
    });
    const unsubDialog = coordinator.register('dialog', nav.BACK_PRIORITY.DIALOG, () => {
      log.push('dialog');
      return true;
    });

    expect(coordinator.dispatch()).toBe(true);
    expect(log).toEqual(['dialog']);

    unsubDialog();
    log.length = 0;
    // Both modalA & modalB share MODAL priority; modalB registered later (higher seq) runs first
    expect(coordinator.dispatch()).toBe(true);
    expect(log).toEqual(['modalB']);

    unsubModalB();
    log.length = 0;
    // modalA returns false, so dispatch cleanly falls through to SCREEN
    expect(coordinator.dispatch()).toBe(true);
    expect(log).toEqual(['modalA', 'screen']);

    unsubModalA();
    unsubScreen();
    log.length = 0;
    expect(coordinator.dispatch()).toBe(true);
    expect(log).toEqual(['root']);

    unsubRoot();
    expect(coordinator.size()).toBe(0);
    expect(coordinator.dispatch()).toBe(false);
  });

  it('enforces 2000ms double-back-to-exit threshold at root routes', async () => {
    const nav = await loadHardwareBackModule();

    const first = nav.evaluateDoubleBackExit(null, 10_000, 2000);
    expect(first.shouldExit).toBe(false);
    expect(first.nextLastBackAtMs).toBe(10_000);

    // Within 2s -> exit
    const quickSecond = nav.evaluateDoubleBackExit(first.nextLastBackAtMs, 11_400, 2000);
    expect(quickSecond.shouldExit).toBe(true);
    expect(quickSecond.nextLastBackAtMs).toBeNull();

    // After >2s -> reset timer and stay in app
    const lateSecond = nav.evaluateDoubleBackExit(first.nextLastBackAtMs, 12_500, 2000);
    expect(lateSecond.shouldExit).toBe(false);
    expect(lateSecond.nextLastBackAtMs).toBe(12_500);
  });

  it('detects unsaved profile changes accurately via hasProfileFormChanges', async () => {
    const validation = await loadProfileValidationModule();

    const currentRider: RiderProfile = {
      id: 'r-1',
      userId: 'u-1',
      email: 'rider@nitosi.ng',
      fullName: 'Ayo Mide',
      phone: '08031234567',
      residentialAddress: '14 Station Road, Osogbo',
      operatingArea: 'Olaiya',
      vehicleType: 'MOTORCYCLE',
      plateNumber: 'OSG-244-QA',
      vehicleModel: 'Bajaj Boxer',
      verificationStatus: 'APPROVED',
      availabilityStatus: 'ONLINE',
      operationalState: 'ONLINE_AVAILABLE',
      locationPermissionGranted: true,
      rejectionReason: null,
      suspensionReason: null,
      completedDeliveriesCount: 12,
      emergencyContactName: 'Tunde',
      emergencyContactPhone: '08098765432',
    };

    const form = validation.riderToProfileFormValues(currentRider);
    expect(validation.hasProfileFormChanges(form, currentRider)).toBe(false);

    // Extra whitespace / casing differences should NOT mark form dirty
    expect(
      validation.hasProfileFormChanges(
        {
          ...form,
          fullName: '  Ayo   Mide ',
          plateNumber: 'osg-244-qa',
        },
        currentRider,
      ),
    ).toBe(false);

    // Real field edit SHOULD mark form dirty
    expect(
      validation.hasProfileFormChanges(
        {
          ...form,
          operatingArea: 'Oke-Fia',
        },
        currentRider,
      ),
    ).toBe(true);
  });
});
