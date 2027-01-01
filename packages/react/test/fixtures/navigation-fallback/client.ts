import React from 'react';
import type { NavigationState, VoidRouter } from 'void/pages-client';
import { startReactPages } from '../../../src/runtime/pages-client.ts';
import { useConfirmLeave } from '../../../src/runtime/use-confirm-leave.ts';
import { useNavigation } from '../../../src/runtime/use-navigation.ts';
import { useRouter } from '../../../src/runtime/use-router.ts';

declare global {
  interface Window {
    __navigationSnapshots: Array<
      Pick<NavigationState, 'state' | 'method'> & { location: string | null }
    >;
    __navigateInAction(destination: string, method: string): void;
    __finishAction?: () => void;
    __tryVisit: VoidRouter['visit'];
    __refresh: VoidRouter['refresh'];
    __refreshed?: Promise<void>;
    __visit(destination: string, options?: { shallow: boolean }): void;
    // The signal each page's prefetch received, and the one each page read from its router.
    __prefetchSignals: Record<string, AbortSignal>;
    __renderSignals: Record<string, AbortSignal | undefined>;
    __leavingSignal?: AbortSignal;
    __slowPageRendering?: boolean;
    __resolveSlowPage?: () => void;
  }
}

window.__navigationSnapshots = [];
window.__prefetchSignals = {};
window.__renderSignals = {};

let router: VoidRouter;
let nextLayoutInstance = 0;

const scrollReady = new Promise<void>((resolve) => {
  (window as Window & { __resolveScrollPage?: () => void }).__resolveScrollPage = resolve;
});

function ScrollPage() {
  React.use(scrollReady);
  return React.createElement(
    'main',
    null,
    React.createElement('h1', null, 'Delayed scroll page'),
    Array.from({ length: 80 }, (_, row) =>
      React.createElement(
        'section',
        { key: row, 'data-row': row, style: { height: 120 } },
        React.createElement('a', { href: '/' }, `Leave row ${row}`),
      ),
    ),
  );
}

function useRecordNavigation() {
  const navigation = useNavigation();
  React.useLayoutEffect(() => {
    window.__navigationSnapshots.push({
      state: navigation.state,
      location: navigation.location?.href ?? null,
      method: navigation.method,
    });
  }, [navigation]);
}

function ShellLayout({ children }: { children: React.ReactNode }) {
  const [instance] = React.useState(() => ++nextLayoutInstance);
  useRecordNavigation();
  return React.createElement('div', { 'data-layout-instance': instance }, children);
}

function Home() {
  const navigation = useNavigation();
  if (navigation.state === 'loading' && location.search.includes('throwOnLoad')) {
    throw new Error('Failed to render loading state');
  }
  return React.createElement(
    'main',
    null,
    React.createElement('h1', null, 'Home'),
    React.createElement(
      'button',
      { onClick: () => void router.visit('/dashboard').catch(() => {}) },
      'Dashboard',
    ),
  );
}

function Dashboard() {
  return React.createElement(
    'main',
    null,
    React.createElement('h1', null, 'Dashboard loaded'),
    React.createElement(
      'button',
      { onClick: () => void router.visit('/').catch(() => {}) },
      'Home',
    ),
  );
}

function recordPrefetch({ url, signal }: { url: URL; signal: AbortSignal }) {
  window.__prefetchSignals[url.pathname] = signal;
}

// Reads its router's prefetch signal while it renders, and again from a click.
function SignalPage() {
  const pageRouter = useRouter();
  React.useState(() => {
    window.__renderSignals['/signal'] = pageRouter.prefetchSignal;
  });
  return React.createElement(
    'main',
    null,
    React.createElement('h1', null, 'Signal page'),
    React.createElement(
      'button',
      {
        onClick: () => {
          window.__leavingSignal = pageRouter.prefetchSignal;
        },
      },
      'Read signal',
    ),
  );
}

// Holds a draft in component state and posts it to an action on the same page.
function DraftPage({ saveOnMount }: { saveOnMount?: boolean }) {
  const pageRouter = useRouter();
  React.useLayoutEffect(() => {
    if (saveOnMount) {
      void pageRouter.visit('/draft', { method: 'POST', data: {} }).catch(() => {});
    }
  }, [pageRouter, saveOnMount]);
  const [draft, setDraft] = React.useState('');
  const leaving = useConfirmLeave(location.hash === '#guard' && draft !== '');
  if (draft === 'Render failure') {
    throw new Error('Draft failed');
  }
  return React.createElement(
    'main',
    null,
    React.createElement('h1', null, 'Draft page'),
    React.createElement('output', null, pageRouter.path),
    React.createElement('input', {
      'aria-label': 'Draft',
      value: draft,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => setDraft(event.target.value),
    }),
    React.createElement(
      'button',
      {
        onClick: () =>
          void router.visit('/draft', { method: 'POST', data: { draft } }).catch(() => {}),
      },
      'Save',
    ),
    leaving.asking && React.createElement('button', { onClick: leaving.stay }, 'Keep editing'),
  );
}

const slowPageReady = new Promise<void>((resolve) => {
  window.__resolveSlowPage = resolve;
});

// Suspends until the test releases it, so the transition to it stays pending.
function SlowPage() {
  const pageRouter = useRouter();
  React.useState(() => {
    window.__slowPageRendering = true;
  });
  React.use(slowPageReady);
  React.useState(() => {
    window.__renderSignals['/slow'] = pageRouter.prefetchSignal;
  });
  const [initialPath] = React.useState(() => pageRouter.path);
  return React.createElement(
    'main',
    null,
    React.createElement('h1', null, 'Slow page'),
    React.createElement('output', null, initialPath),
  );
}

function NavigationFallback() {
  useRecordNavigation();
  React.useLayoutEffect(() => {
    const state = window as Window & { __navigationFallbackMounts?: number };
    state.__navigationFallbackMounts = (state.__navigationFallbackMounts ?? 0) + 1;
  }, []);
  return React.createElement('main', null, React.createElement('h1', null, 'Loading dashboard'));
}

void startReactPages({
  components: {
    layout: async () => ({ default: ShellLayout }),
    home: async () => ({ default: Home }),
    dashboard: async () => ({ default: Dashboard }),
    scroll: async () => ({ default: ScrollPage }),
    signal: async () => ({ default: SignalPage, prefetch: recordPrefetch }),
    slow: async () => ({ default: SlowPage, prefetch: recordPrefetch }),
    draft: async () => ({ default: DraftPage }),
  },
  layoutTree: { home: ['layout'], dashboard: ['layout'] },
  routeMeta: {},
  matchRoute: (url) => {
    const path = new URL(url, location.origin).pathname;
    const pages = new Map([
      ['/dashboard', 'dashboard'],
      ['/scroll.html', 'scroll'],
      ['/signal', 'signal'],
      ['/slow', 'slow'],
      ['/draft', 'draft'],
    ]);
    return pages.get(path) ?? 'home';
  },
  staticPageData: false,
  staticPageDataFastPath: false,
  viewTransitions: false,
  prefetchHoverDelay: 75,
  prefetchDefaultCacheFor: { stale: 0, expires: 5 * 60_000 },
  cacheVisitedPageData: true,
  navigationFallback: location.search.includes('fallback=off') ? undefined : NavigationFallback,
}).then((client) => {
  router = client.router;
  window.__tryVisit = (url, options) => router.visit(url, options);
  window.__refresh = (options) => router.refresh(options);
  window.__visit = (destination, options) =>
    void router.visit(destination, options).catch(() => {});
  window.__navigateInAction = (destination, method) => {
    React.startTransition(async () => {
      // This fixture exercises the data-ready reveal. Hold its frame until the shell arrives,
      // so network latency cannot select the separate network-bound fallback path.
      const frames: Array<FrameRequestCallback> = [];
      const requestFrame = window.requestAnimationFrame;
      let navigation: ReturnType<VoidRouter['visit']>;
      try {
        window.requestAnimationFrame = (callback) => {
          frames.push(callback);
          return 0;
        };
        navigation = router.visit(destination, { method, _resolveOnShell: true });
      } finally {
        window.requestAnimationFrame = requestFrame;
      }
      await navigation;
      for (const callback of frames) {
        requestFrame.call(window, callback);
      }
      await new Promise<void>((resolve) => {
        window.__finishAction = resolve;
      });
    });
  };
});
