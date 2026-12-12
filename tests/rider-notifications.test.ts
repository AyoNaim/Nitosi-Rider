import path from 'node:path';
import { buildSync } from 'esbuild';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NotificationController } from '../rider-mobile/src/notifications/notify';
import type { NotificationOptions, NotificationVariant } from '../rider-mobile/src/notifications/types';

type NotifyModule = typeof import('../rider-mobile/src/notifications/notify');
type ErrorMessageModule = typeof import('../rider-mobile/src/notifications/errorMessage');

async function loadBundledModule<T>(relPath: string): Promise<T> {
  const result = buildSync({
    entryPoints: [path.resolve(process.cwd(), relPath)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    tsconfigRaw: JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
  });
  const code = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  return (await import(dataUrl)) as T;
}

describe('Rider Mobile Global Notification Dispatcher & Sonner Promise Lifecycle', () => {
  let mod: NotifyModule;
  let errMod: ErrorMessageModule;

  beforeAll(async () => {
    mod = await loadBundledModule<NotifyModule>('rider-mobile/src/notifications/notify.ts');
    errMod = await loadBundledModule<ErrorMessageModule>('rider-mobile/src/notifications/errorMessage.ts');
  });

  afterEach(() => {
    mod?.notify.dismissAll();
    mod?.bindNotificationController(null);
  });

  afterAll(() => {
    mod?.notify.dismissAll();
    mod?.bindNotificationController(null);
  });

  it('queues notifications dispatched before NotificationProvider mounts and flushes them FIFO upon bind', () => {
    const firstId = mod.notify.info('Boot check message');
    const secondId = mod.notify.warning('Offline queue pending', { dedupeKey: 'offline-q' });
    expect(firstId).toBeTruthy();
    expect(secondId).toBeTruthy();

    const show = vi.fn().mockReturnValue('mounted-id');
    const controller: NotificationController = {
      show,
      dismiss: vi.fn(),
      dismissByKey: vi.fn(),
      dismissAll: vi.fn(),
      has: vi.fn().mockReturnValue(true),
    };

    mod.bindNotificationController(controller);

    expect(show).toHaveBeenCalledTimes(2);
    expect(show).toHaveBeenNthCalledWith(1, 'info', 'Boot check message', { id: firstId });
    expect(show).toHaveBeenNthCalledWith(2, 'warning', 'Offline queue pending', {
      dedupeKey: 'offline-q',
      id: secondId,
    });
  });

  it('caps pre-mount queue at 4 notifications and ignores blank messages', () => {
    expect(mod.notify.error('   ')).toBe('');

    for (let i = 1; i <= 6; i++) {
      mod.notify.info(`Event ${i}`);
    }

    const show = vi.fn().mockReturnValue('id');
    mod.bindNotificationController({
      show,
      dismiss: vi.fn(),
      dismissByKey: vi.fn(),
      dismissAll: vi.fn(),
      has: vi.fn().mockReturnValue(true),
    });

    expect(show).toHaveBeenCalledTimes(4);
    expect(show.mock.calls.map((c) => c[1])).toEqual(['Event 3', 'Event 4', 'Event 5', 'Event 6']);
  });

  it('forwards live notifications, dedupeKey dismissals, and full dismissal to the mounted controller', () => {
    const controller: NotificationController = {
      show: vi.fn().mockReturnValue('live-1'),
      dismiss: vi.fn(),
      dismissByKey: vi.fn(),
      dismissAll: vi.fn(),
      has: vi.fn().mockReturnValue(true),
    };
    mod.bindNotificationController(controller);

    const id = mod.notify.success('Delivery completed!', { dedupeKey: 'delivery-stage', haptic: true });
    expect(id).toBe('live-1');
    expect(controller.show).toHaveBeenCalledWith('success', 'Delivery completed!', {
      dedupeKey: 'delivery-stage',
      haptic: true,
    });

    mod.notify.dismiss('live-1');
    expect(controller.dismiss).toHaveBeenCalledWith('live-1');

    mod.notify.dismissByKey('delivery-stage');
    expect(controller.dismissByKey).toHaveBeenCalledWith('delivery-stage');

    mod.notify.dismissAll();
    expect(controller.dismissAll).toHaveBeenCalledTimes(1);
  });

  it('dispatches loading notifications as persistent and transitions cleanly in-place via notify.promise (profile update)', async () => {
    const activeMap = new Map<string, { variant: NotificationVariant; message: string; options?: NotificationOptions }>();
    const controller: NotificationController = {
      show: vi.fn((variant, message, options) => {
        const id = options?.id || `generated-${activeMap.size + 1}`;
        if (options?.updateOnlyIfActive && !activeMap.has(id)) {
          return '';
        }
        activeMap.set(id, { variant, message, options });
        return id;
      }),
      dismiss: vi.fn((id) => activeMap.delete(id)),
      dismissByKey: vi.fn(),
      dismissAll: vi.fn(() => activeMap.clear()),
      has: vi.fn((id) => activeMap.has(id)),
    };
    mod.bindNotificationController(controller);

    const updatedRider = { fullName: 'Ayo Mide', operatingArea: 'Olaiya' };
    const result = await mod.notify.promise(
      async () => updatedRider,
      {
        loading: 'Saving rider profile…',
        success: (r) => `Profile updated (${r.operatingArea}).`,
        error: 'Could not save profile.',
      },
      { dedupeKey: 'profile-save' },
    );

    expect(result).toEqual(updatedRider);
    expect(controller.show).toHaveBeenCalledTimes(2);
    const [firstCall, secondCall] = (controller.show as ReturnType<typeof vi.fn>).mock.calls;
    expect(firstCall[0]).toBe('loading');
    expect(firstCall[1]).toBe('Saving rider profile…');
    expect(secondCall[0]).toBe('success');
    expect(secondCall[1]).toBe('Profile updated (Olaiya).');
    // Exact same toast ID & dedupeKey reused across transition
    expect(secondCall[2]?.id).toBe(firstCall[2]?.id);
    expect(secondCall[2]?.dedupeKey).toBe('profile-save');
    expect(secondCall[2]?.persistent).toBe(false);
    expect(activeMap.size).toBe(1);
  });

  it('transitions loading -> error with sanitized rider-friendly copy and re-throws on failed API promise', async () => {
    const activeIds = new Set<string>();
    const controller: NotificationController = {
      show: vi.fn((_variant, _msg, options) => {
        const id = options?.id || 'err-toast-1';
        activeIds.add(id);
        return id;
      }),
      dismiss: vi.fn((id) => activeIds.delete(id)),
      dismissByKey: vi.fn(),
      dismissAll: vi.fn(() => activeIds.clear()),
      has: vi.fn((id) => activeIds.has(id)),
    };
    mod.bindNotificationController(controller);

    await expect(
      mod.notify.promise(
        async () => {
          throw new Error('SQLSTATE[23505] duplicate key value violates unique constraint at pg.js:12:4');
        },
        {
          loading: 'Signing in…',
          success: 'Signed in.',
        },
        {
          dedupeKey: 'auth-email',
          fallbackErrorMessage: 'Unable to sign in right now. Please verify your details.',
        },
      ),
    ).rejects.toThrow('SQLSTATE');

    const calls = (controller.show as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][0]).toBe('loading');
    expect(calls[1][0]).toBe('error');
    expect(calls[1][1]).toBe('Unable to sign in right now. Please verify your details.');
    expect(calls[1][2]?.id).toBe(calls[0][2]?.id);
  });

  it('treats HTTP-200 { ok: false } and { success: false } payloads as errors in notify.promise', async () => {
    const activeIds = new Set<string>();
    const controller: NotificationController = {
      show: vi.fn((_v, _m, opts) => {
        const id = opts?.id || 'app-err-1';
        activeIds.add(id);
        return id;
      }),
      dismiss: vi.fn((id) => activeIds.delete(id)),
      dismissByKey: vi.fn(),
      dismissAll: vi.fn(),
      has: vi.fn((id) => activeIds.has(id)),
    };
    mod.bindNotificationController(controller);

    await expect(
      mod.notify.promise(
        async () => ({ ok: false, error: 'Offer was already claimed by another rider.' }),
        {
          loading: 'Accepting delivery offer…',
          success: 'Delivery accepted.',
        },
        { dedupeKey: 'offer-accept' },
      ),
    ).rejects.toThrow('Offer was already claimed by another rider.');

    const calls = (controller.show as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[1][0]).toBe('error');
    expect(calls[1][1]).toBe('Offer was already claimed by another rider.');
  });

  it('keeps concurrent notify.promise operations completely isolated with unique IDs and dedupeKeys', async () => {
    const stateById = new Map<string, { variant: NotificationVariant; message: string; dedupeKey?: string }>();
    const controller: NotificationController = {
      show: vi.fn((variant, message, opts) => {
        const id = opts?.id || `c-${stateById.size + 1}`;
        stateById.set(id, { variant, message, dedupeKey: opts?.dedupeKey });
        return id;
      }),
      dismiss: vi.fn((id) => stateById.delete(id)),
      dismissByKey: vi.fn(),
      dismissAll: vi.fn(() => stateById.clear()),
      has: vi.fn((id) => stateById.has(id)),
    };
    mod.bindNotificationController(controller);

    let resolveA!: (v: string) => void;
    let rejectB!: (e: Error) => void;

    const pA = mod.notify.promise(
      new Promise<string>((r) => {
        resolveA = r;
      }),
      {
        loading: 'Going online…',
        success: 'You are now online.',
      },
    );

    const pB = mod.notify.promise(
      new Promise<string>((_r, rej) => {
        rejectB = rej;
      }),
      {
        loading: 'Syncing GPS…',
        success: 'GPS synced.',
        error: 'GPS fix unavailable.',
      },
    );

    expect(stateById.size).toBe(2);
    const entriesBefore = Array.from(stateById.entries());
    expect(entriesBefore[0][0]).not.toBe(entriesBefore[1][0]);
    expect(entriesBefore[0][1].dedupeKey).not.toBe(entriesBefore[1][1].dedupeKey);

    resolveA('ONLINE');
    rejectB(new Error('No satellite lock'));

    await expect(pA).resolves.toBe('ONLINE');
    await expect(pB).rejects.toThrow('No satellite lock');

    const finalValues = Array.from(stateById.values());
    expect(finalValues.map((x) => `${x.variant}:${x.message}`)).toEqual([
      'success:You are now online.',
      'error:GPS fix unavailable.',
    ]);
  });

  it('does NOT resurrect an orphaned toast when the user manually dismisses a loading toast before settle', async () => {
    const activeIds = new Set<string>();
    const show = vi.fn((variant, message, opts) => {
      const id = opts?.id || 'manual-dismiss-test';
      if (opts?.updateOnlyIfActive && !activeIds.has(id)) {
        return '';
      }
      activeIds.add(id);
      return id;
    });
    const controller: NotificationController = {
      show,
      dismiss: vi.fn((id) => {
        activeIds.delete(id);
      }),
      dismissByKey: vi.fn(),
      dismissAll: vi.fn(() => activeIds.clear()),
      has: vi.fn((id) => activeIds.has(id)),
    };
    mod.bindNotificationController(controller);

    let resolveOp!: (v: boolean) => void;
    const op = mod.notify.promise(
      new Promise<boolean>((r) => {
        resolveOp = r;
      }),
      {
        loading: 'Uploading motorcycle photo…',
        success: 'Motorcycle verification uploaded.',
      },
    );

    const loadingId = show.mock.calls[0]?.[2]?.id as string;
    expect(loadingId).toBeTruthy();
    expect(activeIds.has(loadingId)).toBe(true);

    // User swipes away / closes the loading toast before upload resolves
    mod.notify.dismiss(loadingId);
    expect(activeIds.has(loadingId)).toBe(false);

    resolveOp(true);
    await expect(op).resolves.toBe(true);

    // Must not call show('success', ...) or leave an orphan toast behind
    expect(show).toHaveBeenCalledTimes(1);
    expect(activeIds.size).toBe(0);
  });

  it('sanitizes network errors, bearer tokens, HTML payloads, and long messages safely', () => {
    expect(errMod.toSafeToastErrorMessage(new Error('Network request failed'))).toContain('Check your connection');
    expect(errMod.toSafeToastErrorMessage(new Error('Authorization: Bearer eyJhbGciOi.secret.sig failed'), 'Auth failed')).toBe(
      'Auth failed',
    );
    expect(errMod.toSafeToastErrorMessage('<!DOCTYPE html><html>502 Bad Gateway</html>', 'Server busy')).toBe(
      'Server busy',
    );
    expect(errMod.toSafeToastErrorMessage(new Error('Request timed out after 15000ms'))).toContain('timed out');
    expect(errMod.detectAppLevelError({ ok: true })).toBeNull();
    expect(errMod.detectAppLevelError({ success: false, message: 'Shift locked' })?.message).toBe('Shift locked');
  });
});
