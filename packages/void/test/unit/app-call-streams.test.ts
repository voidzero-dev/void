import type { DeliveredAppCall } from '@void/edge/app-call';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { appCallEntry, deliverInProcessAppCall } from '../../src/runtime/app-call/entry.ts';
import { noteVerifiedAccessPerson, readAppCallScope } from '../../src/runtime/app-call/state.ts';
import { DEV_ACCESS_EMAIL } from '../../src/runtime/auth/dispatch-access.ts';
import { withRuntimeEnv } from '../../src/runtime/env/runtime.ts';
import { serveNodeRequest } from '../../src/runtime/routing/index.ts';
import { createWorkerFetch } from '../../src/runtime/routing/worker.ts';

const incoming: DeliveredAppCall = { target: 'inbox', app: 'dashboard', depth: 2, person: null };
const appCall = () => deliverInProcessAppCall(new Request('https://inbox.test/'), incoming);
const visit = () => new Request('https://inbox.test/');
const person = { email: 'person@example.test', name: null, sub: null };

type Handler = (request: Request) => Response;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

/** Every entry that handles app calls: a Worker's, in dev and built, and a Node target's. */
const entries: Array<[string, (request: Request, handler: Handler) => Promise<Response>]> = [
  ...[undefined, 'token'].map((devAuth): (typeof entries)[number] => [
    devAuth ? 'the dev Worker' : 'a built Worker',
    (request, handler) =>
      createWorkerFetch({
        app: { fetch: handler },
        assets: async (_request, _env, response) => response,
        withRawEnv: (_env, fn) => fn(),
        withRuntimeEnv,
        filterBindings: (env) => env,
        devAuth,
        appCalls: appCallEntry,
        internalRoute: async () => new Response(null, { status: 404 }),
        collectPrerenderPaths: async () => [],
      })(request, {}, ctx),
  ]),
  [
    'a Node target',
    (request, handler) =>
      serveNodeRequest({ fetch: handler }, request, {}, undefined, appCallEntry),
  ],
];

const encoder = new TextEncoder();

/** A stream that reads the call's state each time its reader wants more. */
function reportScope(pulls = 3): Response {
  return new Response(
    new ReadableStream(
      {
        pull(controller) {
          const scope = readAppCallScope();
          controller.enqueue(
            encoder.encode(`${scope?.incoming?.depth ?? (scope?.outgoing ? 'person' : 'none')} `),
          );
          if (--pulls === 0) {
            controller.close();
          }
        },
      },
      { highWaterMark: 0 },
    ),
  );
}

afterEach(() => {
  delete (globalThis as { [DEV_ACCESS_EMAIL]?: string })[DEV_ACCESS_EMAIL];
});

describe.each(entries)('a streamed response from %s', (_name, serve) => {
  it('keeps the app call it answers', async () => {
    const response = await serve(appCall(), () => reportScope());
    expect(await response.text()).toBe('2 2 2 ');
  });

  it('keeps the verified person whose request it answers', async () => {
    const response = await serve(visit(), () => {
      noteVerifiedAccessPerson(person);
      return reportScope();
    });
    expect(await response.text()).toBe('person person person ');
  });

  it('keeps VOID_DEV_ACCESS_EMAIL', async () => {
    (globalThis as { [DEV_ACCESS_EMAIL]?: string })[DEV_ACCESS_EMAIL] = person.email;
    const response = await serve(visit(), () => reportScope());
    expect(await response.text()).toBe('person person person ');
  });

  it("returns the app's own response to any other visitor", async () => {
    const own = reportScope();
    expect(await serve(visit(), () => own)).toBe(own);
  });

  it('ends with a byte stream that closes without another part', async () => {
    const parts = ['a', 'b'];
    const response = await serve(
      appCall(),
      () =>
        new Response(
          new ReadableStream({
            type: 'bytes',
            pull(controller) {
              const part = parts.shift();
              if (part) {
                controller.enqueue(encoder.encode(part));
              } else {
                controller.close();
              }
            },
          }),
        ),
    );
    expect(await response.text()).toBe('ab');
  });

  it('reads only what its reader asks for, and passes a cancel and its reason on', async () => {
    let pulls = 0;
    let reason: unknown;
    const response = await serve(
      appCall(),
      () =>
        new Response(
          new ReadableStream(
            {
              pull(controller) {
                pulls++;
                controller.enqueue(new Uint8Array(1));
              },
              cancel(why) {
                reason = why;
              },
            },
            { highWaterMark: 0 },
          ),
        ),
    );
    const reader = response.body!.getReader();
    await reader.read();
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(pulls).toBe(1);
    await reader.cancel('left');
    expect(reason).toBe('left');
  });

  it("passes on the stream's error", async () => {
    const response = await serve(
      appCall(),
      () =>
        new Response(
          new ReadableStream({
            pull() {
              throw new Error('broken');
            },
          }),
        ),
    );
    await expect(response.text()).rejects.toThrow('broken');
  });

  it('keeps the status, headers and an empty body', async () => {
    const empty = new Response(null, { status: 204, headers: { 'x-kept': 'yes' } });
    expect(await serve(appCall(), () => empty)).toBe(empty);
    const response = await serve(
      appCall(),
      () =>
        new Response('body', { status: 418, statusText: 'Teapot', headers: { 'x-kept': 'yes' } }),
    );
    expect([response.status, response.statusText, response.headers.get('x-kept')]).toEqual([
      418,
      'Teapot',
      'yes',
    ]);
    expect(await response.text()).toBe('body');
  });
});
