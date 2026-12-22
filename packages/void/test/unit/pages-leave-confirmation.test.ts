import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { createFormController, submitIslandForm } from '../../src/pages/form-controller.ts';
import { allowUnload, confirmLeave, createLeaveGuard } from '../../src/pages/leave-confirmation.ts';
import type { LeaveGuard } from '../../src/pages/leave-confirmation.ts';

let guards: Array<LeaveGuard> = [];
let windowStub: EventTarget & { location: object };

function mountGuard(state: { changed: boolean }): LeaveGuard {
  const guard = createLeaveGuard(() => state.changed);
  guard.mount();
  guards.push(guard);
  return guard;
}

/** Whether the browser would show its own prompt for a document load started now. */
function browserAsks(): boolean {
  return !windowStub.dispatchEvent(new Event('beforeunload', { cancelable: true }));
}

beforeEach(() => {
  windowStub = Object.assign(new EventTarget(), {
    location: { origin: 'http://localhost', pathname: '/', search: '', href: '', reload: vi.fn() },
  });
  vi.stubGlobal('window', windowStub);
});

afterEach(() => {
  for (const guard of guards) {
    guard.unmount();
  }
  guards = [];
  vi.unstubAllGlobals();
});

describe('leave confirmation', () => {
  it('listens for an unload only while there are changes', () => {
    const listen = vi.spyOn(windowStub, 'addEventListener');
    const state = { changed: false };
    const guard = mountGuard(state);
    expect(listen).not.toHaveBeenCalled();

    state.changed = true;
    guard.update();
    expect(browserAsks()).toBe(true);

    state.changed = false;
    guard.update();
    const unlisten = vi.spyOn(windowStub, 'removeEventListener');
    guard.unmount();
    expect(unlisten).toHaveBeenCalledWith('beforeunload', expect.any(Function));
    expect(browserAsks()).toBe(false);
  });

  it('still asks later when a load was allowed without changes', () => {
    const state = { changed: false };
    const guard = mountGuard(state);
    allowUnload();
    state.changed = true;
    guard.update();
    expect(browserAsks()).toBe(true);
  });

  it('drops the visit, without calling it a stay, when the component that asks goes away', async () => {
    const guard = mountGuard({ changed: true });
    const left = confirmLeave();
    expect(guard.isAsking()).toBe(true);
    guard.unmount();
    await expect(left).resolves.toBe('dropped');
    expect(guard.isAsking()).toBe(false);
  });

  it('leaves without asking once a save clears the changes', async () => {
    const state = { changed: true };
    const guard = mountGuard(state);
    state.changed = false;
    await expect(confirmLeave()).resolves.toEqual(new Set());
    expect(guard.isAsking()).toBe(false);
  });

  it('ignores an answer when nothing is asked', async () => {
    const guard = mountGuard({ changed: true });
    guard.leave();
    guard.stay();
    const left = confirmLeave();
    expect(guard.isAsking()).toBe(true);
    guard.stay();
    await expect(left).resolves.toBe('stay');
  });

  it.each([
    ['reload', new Response(null, { status: 200 })],
    [
      'redirect',
      new Response(null, { headers: { 'X-VoidPages-Redirect': '303', Location: '/posts' } }),
    ],
  ])('lets an island form %s after saving, and still guards later unloads', async (_, response) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response),
    );
    mountGuard({ changed: true }).update();
    const data = { title: 'Draft' };
    const controller = createFormController({
      defaults: { title: '' },
      data: { read: () => data, write: () => {} },
    });
    await submitIslandForm(controller, '/posts', 'POST');
    expect(browserAsks()).toBe(false);
    expect(browserAsks()).toBe(true);
  });
});
