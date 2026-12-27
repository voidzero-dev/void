import { afterAll, beforeAll, expect, it } from 'vite-plus/test';
import { bundleFixture, dispatchSource, startRuntime } from './bundle.ts';
import type { LocalRuntime } from './bundle.ts';

/** A custom domain reaches the router under its own name, whichever Workers route sent it. */
const dispatchFixture = `
  import dispatch from ${JSON.stringify(dispatchSource('index.ts'))};

  export default {
    fetch(request, env, ctx) {
      return dispatch.fetch(request, {
        BASE_HOSTNAME: 'example.app',
        ROUTING: env.ROUTING,
        STATIC_ASSETS: env.ROUTING,
        ISR_CACHE: env.ROUTING,
        DISPATCH: { get: () => env.APP },
        ANALYTICS: { writeDataPoint() {} },
      }, ctx);
    },
  };
`;

const appWorker = `
  export default {
    fetch(request) {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response(new URL(request.url).host);
      }
      const { 0: client, 1: server } = new WebSocketPair();
      server.accept();
      server.addEventListener('message', ({ data }) => server.send('echo ' + data));
      return new Response(null, { status: 101, webSocket: client });
    },
  };
`;

type Socket = {
  accept(): void;
  send(data: string): void;
  close(): void;
  addEventListener(type: 'message', listener: (event: { data: string }) => void): void;
};
type Fetch = (
  url: string,
  init?: { headers?: Record<string, string>; redirect?: 'manual' },
) => Promise<Response & { webSocket: Socket | null }>;

let runtime: LocalRuntime & {
  getKVNamespace(
    name: string,
    worker: string,
  ): Promise<{ put(key: string, value: string): Promise<void> }>;
};
const visit: Fetch = async (url, init) => runtime.dispatchFetch(url, init);

beforeAll(async () => {
  const worker = { modules: true, compatibilityDate: '2026-02-12' };
  runtime = (await startRuntime({
    workers: [
      {
        ...worker,
        name: 'dispatch',
        script: await bundleFixture(dispatchFixture),
        serviceBindings: { APP: 'app' },
        kvNamespaces: ['ROUTING'],
      },
      { ...worker, name: 'app', script: appWorker },
    ],
  })) as typeof runtime;
  const routing = await runtime.getKVNamespace('ROUTING', 'dispatch');
  const app = { workerName: 'user-app', projectId: 'app', type: 'void', ssr: true };
  await routing.put('domain:wiki.corp.test', JSON.stringify(app));
  await routing.put(
    'domain:private.corp.test',
    JSON.stringify({
      ...app,
      zeroTrust: {
        teamDomain: 'https://team.cloudflareaccess.com',
        audiences: [{ hostname: 'private.corp.test', audience: 'aud' }],
      },
    }),
  );
}, 60_000);

afterAll(async () => {
  await runtime?.dispose();
});

it('opens a WebSocket on a custom domain', async () => {
  const response = await visit('https://wiki.corp.test/live', {
    headers: { Upgrade: 'websocket' },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  const answer = new Promise<string>((resolve) => {
    socket.addEventListener('message', ({ data }) => resolve(data));
  });
  socket.accept();
  socket.send('hello');
  expect(await answer).toBe('echo hello');
  socket.close();
});

it('never reaches the app of a protected project without a sign-in', async () => {
  const kinds: Array<Record<string, string>> = [{}, { Upgrade: 'websocket' }];
  for (const headers of kinds) {
    const response = await visit('https://private.corp.test/', { headers, redirect: 'manual' });
    expect(response.status).toBe(403);
    expect(response.webSocket).toBeNull();
  }
});

it('answers 404 for a domain whose route exists before or after the domain is active', async () => {
  const response = await visit('https://gone.corp.test/');
  expect(response.status).toBe(404);
});
