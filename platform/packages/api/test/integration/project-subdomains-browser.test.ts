import { chromium } from 'playwright';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import {
  bundleFixture,
  dispatchSource,
  startRuntime,
} from '../../../dispatch/test/runtime/bundle.ts';
import type { LocalRuntime } from '../../../dispatch/test/runtime/bundle.ts';

// This tests dispatch, but lives here because only the API integration job installs a browser.

/** Dispatch on `localhost`, whose names every browser resolves to this machine. */
const dispatchFixture = `
  import dispatch from ${JSON.stringify(dispatchSource('index.ts'))};

  const route = JSON.stringify({
    workerName: 'user-app', projectId: 'app', type: 'void', version: 'release', subdomains: true,
  });
  export default {
    fetch: (request, env, ctx) => dispatch.fetch(request, {
      BASE_HOSTNAME: 'localhost',
      DISPATCH_TIMEOUT_MS: '200',
      ROUTING: { get: async (key) => (key === 'previews' ? route : null) },
      STATIC_ASSETS_R2: { get: async () => null },
      DISPATCH: { get: () => env.APP },
      ANALYTICS: { writeDataPoint() {} },
    }, ctx),
  };
`;

/** Every page has a policy without requests of its own. \`/act\` counts the ones that got through. */
const appWorker = `
  let acts = 0;
  export default {
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === '/act') { acts += 1; return new Response('done'); }
      if (pathname === '/acts') return new Response(String(acts));
      if (pathname === '/unknown') throw new Error('app failed');
      if (pathname === '/slow') await new Promise((resolve) => setTimeout(resolve, 2_000));
      if (pathname === '/no-policy') return new Response('an answer the app forgot');
      return new Response('<h1>preview</h1>', { headers: {
        'Content-Type': 'text/html',
        'Content-Security-Policy': "default-src 'none'; frame-src 'self'",
      } });
    },
  };
`;

let runtime: LocalRuntime;
let browser: Browser;
let origin: string;

beforeAll(async () => {
  const worker = { modules: true, compatibilityDate: '2026-02-12' };
  runtime = await startRuntime({
    workers: [
      {
        ...worker,
        name: 'dispatch',
        script: await bundleFixture(dispatchFixture),
        serviceBindings: { APP: 'app' },
      },
      { ...worker, name: 'app', script: appWorker },
    ],
  });
  origin = `http://x7k2.previews.localhost:${(await runtime.ready).port}`;
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await runtime?.dispose();
});

/** From a page with a strict policy, frame `path` and send a request from inside that frame. */
async function actFromFrame(path: string): Promise<number> {
  const acts = async () =>
    Number(await (await runtime.dispatchFetch('https://x7k2.previews.localhost/acts')).text());
  const before = await acts();
  const page = await browser.newPage();
  try {
    await page.goto(origin);
    // The page itself can't: its own policy allows no request.
    await page.evaluate(`fetch('/act').catch(() => {})`);
    expect(await acts()).toBe(before);
    // A frame with another origin can't be reached into, so the call throws.
    await page.evaluate(`(async () => {
      const frame = document.createElement('iframe');
      frame.src = ${JSON.stringify(path)};
      const loaded = new Promise((resolve) => frame.addEventListener('load', resolve));
      document.body.append(frame);
      await loaded;
      try {
        await frame.contentWindow.fetch('/act');
      } catch {}
    })()`);
  } finally {
    await page.close();
  }
  return (await acts()) - before;
}

describe('a page on a project subdomain that frames an answer of the router', () => {
  it('could act from an answer without a policy', async () => {
    expect(await actFromFrame('/no-policy')).toBe(1);
  });

  it.each([
    ['a reserved path', '/__void/x'],
    ['an unknown path where the app fails', '/unknown'],
    ['an app that never answers', '/slow'],
  ])("can't act from %s", async (_name, path) => {
    expect(await actFromFrame(path)).toBe(0);
  });
});
