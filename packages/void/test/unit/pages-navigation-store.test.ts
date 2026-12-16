import { describe, expect, it, vi } from 'vite-plus/test';
import { idleNavigationState } from '../../src/pages/client.ts';
import type { NavigationState } from '../../src/pages/client.ts';
import { createNavigationStore } from '../../src/pages/navigation-store.ts';

const loading = (path: string): NavigationState => ({
  state: 'loading',
  location: new URL(path, 'https://void.example'),
  method: 'GET',
});

describe('createNavigationStore', () => {
  it('notifies only the paths a visit starts or stops loading', () => {
    const store = createNavigationStore(idleNavigationState());
    const first = vi.fn();
    const second = vi.fn();
    const other = vi.fn();
    store.subscribePending('/posts/1', first);
    store.subscribePending('/posts/2', second);
    store.subscribePending('/about', other);

    store.set(loading('/posts/1'));
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1, 0]);

    store.set(loading('/posts/2?page=2'));
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([2, 1]);

    store.set(idleNavigationState());
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([2, 2]);
    expect(other).not.toHaveBeenCalled();
  });

  it('skips listeners when the navigation is unchanged and after they unsubscribe', () => {
    const navigation = loading('/posts/1');
    const store = createNavigationStore(navigation);
    const pendingListener = vi.fn();
    const unsubscribePending = store.subscribePending('/posts/1', pendingListener);

    store.set(navigation);
    expect(pendingListener).not.toHaveBeenCalled();
    unsubscribePending();
    store.set(idleNavigationState());

    expect(pendingListener).not.toHaveBeenCalled();
  });
});
