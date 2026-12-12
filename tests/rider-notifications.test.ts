import path from 'node:path';
import { buildSync } from 'esbuild';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NotificationController } from '../rider-mobile/src/notifications/notify';

type NotifyModule = typeof import('../rider-mobile/src/notifications/notify');

describe('Rider Mobile Global Notification Dispatcher (notify.ts)', () => {
  let mod: NotifyModule;

  beforeAll(async () => {
    const result = buildSync({
      entryPoints: [path.resolve(process.cwd(), 'rider-mobile/src/notifications/notify.ts')],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'neutral',
      tsconfigRaw: JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
    });
    const code = result.outputFiles[0].text;
    const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
    mod = (await import(dataUrl)) as NotifyModule;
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

  it('dispatches loading notifications as persistent and non-dismissible unless overridden', () => {
    const controller: NotificationController = {
      show: vi.fn().mockReturnValue('loading-1'),
      dismiss: vi.fn(),
      dismissByKey: vi.fn(),
      dismissAll: vi.fn(),
    };
    mod.bindNotificationController(controller);

    const id = mod.notify.loading('Saving rider profile...', { dedupeKey: 'profile-save' });
    expect(id).toBe('loading-1');
    expect(controller.show).toHaveBeenCalledWith('loading', 'Saving rider profile...', {
      persistent: true,
      dismissible: false,
      dedupeKey: 'profile-save',
    });

    mod.notify.success('Profile updated successfully.', { dedupeKey: 'profile-save', haptic: true });
    expect(controller.show).toHaveBeenLastCalledWith('success', 'Profile updated successfully.', {
      dedupeKey: 'profile-save',
      haptic: true,
    });
  });
});
