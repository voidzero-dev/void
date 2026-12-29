// @vitest-environment happy-dom

import { expect, it, vi } from 'vite-plus/test';
import type { LinkPrefetchValue, VoidRouter } from 'void/pages-client';
import { createApp, h, nextTick, ref } from 'vue';
import { Link } from '../../src/runtime/link.ts';

it('replaces queued mount work when a relative link or its route changes', async () => {
  const cancelInitial = vi.fn();
  const cancelNewHref = vi.fn();
  const cancelNewRoute = vi.fn();
  const schedule = vi
    .fn()
    .mockReturnValueOnce(cancelInitial)
    .mockReturnValueOnce(cancelNewHref)
    .mockReturnValueOnce(cancelNewRoute);
  const route = ref('/products');
  const router: VoidRouter = {
    _hoverDelay: 75,
    _schedulePrefetch: schedule,
    get url() {
      return new URL(route.value, window.location.origin);
    },
    get path() {
      return route.value;
    },
    query: new URLSearchParams(),
    params: {},
    page: null,
    isPrefetched: () => false,
    visit: vi.fn(),
    refresh: vi.fn(),
    prefetch: vi.fn(),
    flush: vi.fn(),
    flushAll: vi.fn(),
  };
  const href = ref('?page=1');
  const prefetch = ref<LinkPrefetchValue>('mount');
  const app = createApp(() =>
    h(Link, { href: href.value, prefetch: prefetch.value }, () => 'Product'),
  );
  app.provide('__void_router', router);
  const container = document.createElement('div');
  app.mount(container);
  try {
    expect(schedule).toHaveBeenCalledExactlyOnceWith(
      '/products?page=1',
      {},
      'background',
      undefined,
    );
    href.value = '?page=2';
    await nextTick();
    expect(cancelInitial).toHaveBeenCalledOnce();
    expect(schedule).toHaveBeenLastCalledWith('/products?page=2', {}, 'background', undefined);

    route.value = '/reports';
    await nextTick();
    expect(cancelNewHref).toHaveBeenCalledOnce();
    expect(schedule).toHaveBeenLastCalledWith('/reports?page=2', {}, 'background', undefined);

    prefetch.value = false;
    await nextTick();
    expect(cancelNewRoute).toHaveBeenCalledOnce();
    expect(schedule).toHaveBeenCalledTimes(3);
  } finally {
    app.unmount();
  }
});
