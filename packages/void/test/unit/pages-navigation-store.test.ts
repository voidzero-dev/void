import { describe, expect, it, vi } from 'vite-plus/test';
import { idleNavigationState } from '../../src/pages/client.ts';
import type { NavigationState } from '../../src/pages/client.ts';
import {
  createNavigationStore,
  createStaticNavigationStore,
} from '../../src/pages/navigation-store.ts';

const loading = (path: string): NavigationState => ({
  state: 'loading',
  location: new URL(path, 'https://void.example'),
  method: 'GET',
});

describe('createNavigationStore', () => {
  it('notifies only the paths a visit starts or stops loading', () => {
    const store = createNavigationStore(idleNavigationState());
    const all = vi.fn();
    const first = vi.fn();
    const second = vi.fn();
    const other = vi.fn();
    store.subscribe(all);
    store.subscribePending('/posts/1', first);
    store.subscribePending('/posts/2', second);
    store.subscribePending('/about', other);

    store.set(loading('/posts/1'));
    expect([all.mock.calls.length, first.mock.calls.length, second.mock.calls.length]).toEqual([
      1, 1, 0,
    ]);

    store.set(loading('/posts/2?page=2'));
    expect([all.mock.calls.length, first.mock.calls.length, second.mock.calls.length]).toEqual([
      2, 2, 1,
    ]);

    store.set(idleNavigationState());
    expect([all.mock.calls.length, first.mock.calls.length, second.mock.calls.length]).toEqual([
      3, 2, 2,
    ]);
    expect(other).not.toHaveBeenCalled();
  });

  it('notifies a path once when a visit to it changes its query', () => {
    const store = createNavigationStore(loading('/posts?page=1'));
    const listener = vi.fn();
    store.subscribePending('/posts', listener);

    store.set(loading('/posts?page=2'));

    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().location?.search).toBe('?page=2');
  });

  it('skips listeners when the navigation is unchanged and after they unsubscribe', () => {
    const navigation = loading('/posts/1');
    const store = createNavigationStore(navigation);
    const listener = vi.fn();
    const pendingListener = vi.fn();
    store.subscribe(listener);
    const unsubscribePending = store.subscribePending('/posts/1', pendingListener);

    store.set(navigation);
    unsubscribePending();
    store.set(idleNavigationState());

    expect(listener).toHaveBeenCalledTimes(1);
    expect(pendingListener).not.toHaveBeenCalled();
  });

  it('reads idle as the server snapshot during a visit', () => {
    const idle = idleNavigationState();
    const store = createNavigationStore(idle);
    expect(store.getServerSnapshot()).toBe(idle);

    store.set(loading('/posts/1'));

    expect(store.getServerSnapshot()).toEqual(idleNavigationState());
  });
});

describe('createStaticNavigationStore', () => {
  it('reads its navigation on the server and the client and never notifies', () => {
    const navigation = loading('/posts/1');
    const store = createStaticNavigationStore(navigation);
    const listener = vi.fn();
    store.subscribe(listener)();
    store.subscribePending('/posts/1', listener)();

    expect(store.getSnapshot()).toBe(navigation);
    expect(store.getServerSnapshot()).toBe(navigation);
    expect(listener).not.toHaveBeenCalled();
  });
});
