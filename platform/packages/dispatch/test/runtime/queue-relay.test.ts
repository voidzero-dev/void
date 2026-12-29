import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { bundleFixture, dispatchSource, startRuntime } from './bundle.ts';
import type { LocalRuntime } from './bundle.ts';

/** Relays one batch to the app over a service binding and reports what happened to it. */
const relayFixture = `
  import dispatch from ${JSON.stringify(dispatchSource('index.ts'))};

  export default {
    async fetch(request, env) {
      const outcome = { ackAll: 0, retryAll: 0 };
      await dispatch.queue({
        queue: 'user-app-emails',
        messages: [{ id: 'm1', timestamp: new Date(0), body: 'hello', attempts: 1 }],
        ackAll: () => { outcome.ackAll++; },
        retryAll: () => { outcome.retryAll++; },
      }, {
        ROUTING: {
          get: async (key) => key === 'queue:user-app-emails'
            ? JSON.stringify({ workerName: 'user-app', queueName: 'emails', proxyToken: 'token' })
            : null,
        },
        DISPATCH: { get: () => env.APP },
      });
      return Response.json(outcome);
    },
  };
`;

/** A Worker built before Void answered platform calls ahead of the app's sign-in middleware. */
const signInApp = `
  export default {
    fetch(request) {
      return new URL(request.url).pathname === '/login'
        ? new Response('<h1>Sign in</h1>', { headers: { 'content-type': 'text/html' } })
        : new Response(null, { status: 303, headers: { Location: '/login' } });
    },
  };
`;

let runtime: LocalRuntime;

beforeAll(async () => {
  const worker = { modules: true, compatibilityDate: '2026-02-12' };
  runtime = await startRuntime({
    workers: [
      {
        ...worker,
        name: 'dispatch',
        script: await bundleFixture(relayFixture),
        serviceBindings: { APP: 'app' },
      },
      { ...worker, name: 'app', script: signInApp },
    ],
  });
});

afterAll(async () => {
  await runtime?.dispose();
});

describe('the queue relay to an already deployed Worker', () => {
  it('retries a batch that the app answers with a redirect', async () => {
    const response = await runtime.dispatchFetch('https://relay.test/');

    expect(await response.json()).toEqual({ ackAll: 0, retryAll: 1 });
  });
});
