/**
 * `callApp()` and `getCaller()` through `void/testing`'s `createTestEnv` (record 0105): stand-in
 * apps for the apps this app calls, and `run(fn, { caller })` for a call from another app.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VoidHeader } from '@void/edge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { AppCallError, callApp } from '../../src/runtime/app-call/apps.ts';
import { getAccessIdentity, getCaller } from '../../src/runtime/handler/index.ts';
import { createTestEnv } from '../../src/testing/index.ts';
import type { TestAppHandler, TestEnv } from '../../src/testing/index.ts';

let root: string;
const envs: Array<TestEnv> = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'void-testing-app-calls-'));
  await writeFile(join(root, 'package.json'), '{ "name": "dashboard", "type": "module" }');
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all(envs.splice(0).map((env) => env.dispose()));
  await rm(root, { recursive: true, force: true });
});

async function start(apps: Record<string, TestAppHandler>): Promise<TestEnv> {
  const env = await createTestEnv({ root, apps });
  envs.push(env);
  return env;
}

/** A stand-in that records each request it gets and answers with `respond`. */
function recording(respond: (request: Request) => Response | Promise<Response>) {
  const requests: Array<Request> = [];
  const handler: TestAppHandler = (request) => {
    requests.push(request);
    return respond(request);
  };
  return { handler, requests };
}

/** Calls `promise` and returns the `AppCallError` it rejects with. */
async function appCallError(promise: Promise<unknown>): Promise<AppCallError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AppCallError);
  return error as AppCallError;
}

const PERSON = { email: 'person@example.test', name: 'Person Example', sub: 'sub-1' };

describe('callApp() with a stand-in app', () => {
  it('sends the stand-in the request and returns its response unchanged', async () => {
    const inbox = recording(async (request) =>
      Response.json({ got: await request.json() }, { headers: { 'x-inbox': 'yes' } }),
    );
    const env = await start({ inbox: inbox.handler });
    const response = await env.run(() =>
      callApp('inbox', '/api/notifications?unread=1', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 7 }),
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('x-inbox')).toBe('yes');
    expect(await response.json()).toEqual({ got: { id: 7 } });
    const [request] = inbox.requests;
    expect(request?.method).toBe('POST');
    expect(new URL(request?.url ?? '').pathname + new URL(request?.url ?? '').search).toBe(
      '/api/notifications?unread=1',
    );
  });

  it('preserves a one-shot header iterator when checking for an upgrade', async () => {
    const inbox = recording(() => new Response('ok'));
    const env = await start({ inbox: inbox.handler });
    const headers = new Headers({ 'content-type': 'application/json', 'x-request-id': 'abc' });
    await env.run(() =>
      callApp('inbox', '/api/items', {
        method: 'POST',
        // Fetch accepts iterables, though the DOM type only lists arrays.
        headers: headers.entries() as unknown as HeadersInit,
        body: '{}',
      }),
    );
    expect(inbox.requests[0]?.headers.get('x-request-id')).toBe('abc');
    expect(inbox.requests[0]?.headers.get('content-type')).toBe('application/json');
  });

  it('returns a 404 from the stand-in as a response, not an error', async () => {
    const env = await start({ inbox: () => new Response('no such route', { status: 404 }) });
    const response = await env.run(() => callApp('inbox', '/api/missing'));
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('no such route');
  });

  it('accepts a Request as input', async () => {
    const inbox = recording(() => new Response('ok'));
    const env = await start({ inbox: inbox.handler });
    await env.run(() =>
      callApp('inbox', new Request('https://ignored.example/api/items', { method: 'DELETE' })),
    );
    expect(inbox.requests[0]?.method).toBe('DELETE');
    expect(new URL(inbox.requests[0]?.url ?? '').pathname).toBe('/api/items');
  });

  it('throws refused for a response with Void-App-Error: refused', async () => {
    const env = await start({
      inbox: () =>
        Response.json(
          { error: 'refused' },
          { status: 403, headers: { [VoidHeader.AppError.name]: 'refused' } },
        ),
    });
    const error = await appCallError(env.run(() => callApp('inbox', '/api/notifications')));
    expect(error.code).toBe('refused');
  });

  it('throws not_configured for an app with no stand-in, without a network call', async () => {
    const network = vi.spyOn(globalThis, 'fetch');
    const env = await start({ inbox: () => new Response('ok') });
    const error = await appCallError(env.run(() => callApp('archive', '/api/items')));
    expect(error.code).toBe('not_configured');
    expect(network).not.toHaveBeenCalled();
  });

  it("times out when the stand-in's headers take over 5 seconds without a signal", async () => {
    // The stand-in runs in this process, so fake timers drive the default headers timeout.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // A Worker service binding rejects when the call's signal aborts, whatever the callee does.
    const env = await start({ inbox: () => new Promise<Response>(() => {}) });
    let settled = false;
    const call = appCallError(env.run(() => callApp('inbox', '/api/hangs'))).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await call).code).toBe('timeout');
  });

  it('finishes a timed-out upgrade before the stand-in answers and closes a late socket', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let answer!: (response: Response) => void;
    const opening = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    const env = await start({ inbox: () => opening });
    const socket = { accept: vi.fn(), close: vi.fn() };
    let settled = false;
    const call = appCallError(
      env.run(() => callApp('inbox', '/feed', { headers: { Upgrade: 'websocket' } })),
    ).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(5000);
    const settledBeforeAnswer = settled;
    answer(Object.assign(new Response(), { webSocket: socket }));
    expect((await call).code).toBe('timeout');
    await vi.advanceTimersByTimeAsync(0);
    expect(settledBeforeAnswer).toBe(true);
    expect(socket.accept).toHaveBeenCalledOnce();
    expect(socket.close).toHaveBeenCalledWith(1001, 'The caller gave up');
  });

  it("uses the caller's signal instead of the default timeout", async () => {
    const requested = vi.spyOn(AbortSignal, 'timeout');
    const inbox = recording(
      (request) =>
        new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason));
        }),
    );
    const env = await start({ inbox: inbox.handler });
    const controller = new AbortController();
    const call = env.run(() => callApp('inbox', '/api/slow', { signal: controller.signal }));
    await vi.waitFor(() => expect(inbox.requests).toHaveLength(1));
    controller.abort();
    // An abort that isn't a timeout is the caller's own, so it isn't an AppCallError.
    await expect(call).rejects.toMatchObject({ name: 'AbortError' });
    expect(requested).not.toHaveBeenCalled();

    const short = await appCallError(
      env.run(() => callApp('inbox', '/api/slow', { signal: AbortSignal.timeout(10) })),
    );
    expect(short.code).toBe('timeout');
    expect(requested).toHaveBeenCalledTimes(1);
    expect(requested).toHaveBeenCalledWith(10);
  });

  it("aborts on a Request input's own signal when init has one too", async () => {
    const inbox = recording(() => new Promise<Response>(() => {}));
    const env = await start({ inbox: inbox.handler });
    const call = (own: AbortSignal, signal: AbortSignal) =>
      env.run(() =>
        callApp('inbox', new Request('https://ignored.example/api/slow', { signal: own }), {
          signal,
        }),
      );
    const timedOut = AbortSignal.abort(new DOMException('Too late.', 'TimeoutError'));
    const open = new AbortController().signal;

    // Already over on either side: the inbox never sees the call.
    expect((await appCallError(call(timedOut, open))).code).toBe('timeout');
    expect((await appCallError(call(open, timedOut))).code).toBe('timeout');
    await expect(call(AbortSignal.abort(), open)).rejects.toMatchObject({ name: 'AbortError' });
    expect(inbox.requests).toHaveLength(0);

    // Over while the inbox works on it.
    const controller = new AbortController();
    const running = call(controller.signal, open);
    await vi.waitFor(() => expect(inbox.requests).toHaveLength(1));
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: 'AbortError' });
    expect((await appCallError(call(AbortSignal.timeout(10), open))).code).toBe('timeout');
  });

  it('sends depth 0 and no person from a run without a caller, dropping forged headers', async () => {
    const inbox = recording(() => new Response('ok'));
    const env = await start({ inbox: inbox.handler });
    await env.run(() =>
      callApp('inbox', '/api/notifications', {
        headers: {
          [VoidHeader.CallerEmail.name]: 'forged@example.test',
          [VoidHeader.CallerApp.name]: 'forged',
          [VoidHeader.CallerDepth.name]: '9',
          [VoidHeader.PersonAuth.name]: 'forged.grant',
        },
      }),
    );
    const headers = inbox.requests[0]?.headers;
    expect(headers?.get(VoidHeader.CallerDepth.name)).toBe('0');
    expect(headers?.get(VoidHeader.CallerEmail.name)).toBeNull();
    expect(headers?.get(VoidHeader.CallerApp.name)).toBeNull();
    expect(headers?.get(VoidHeader.PersonAuth.name)).toBeNull();
  });
});

describe('run(fn, { caller })', () => {
  it('makes getCaller() and getAccessIdentity() return the caller and person', async () => {
    const env = await start({});
    const seen = await env.run(
      () => ({
        caller: getCaller(),
        person: getAccessIdentity(new Request('https://inbox.test/')),
      }),
      { caller: { app: 'dashboard', person: PERSON } },
    );
    expect(seen).toEqual({ caller: { app: 'dashboard' }, person: PERSON });
  });

  it('gives a call as the app alone a null person', async () => {
    const env = await start({});
    const seen = await env.run(
      () => ({
        caller: getCaller(),
        person: getAccessIdentity(new Request('https://inbox.test/')),
      }),
      { caller: { app: 'dashboard' } },
    );
    expect(seen).toEqual({ caller: { app: 'dashboard' }, person: null });
  });

  it('returns null from both without a caller', async () => {
    const env = await start({});
    const seen = await env.run(() => ({
      caller: getCaller(),
      person: getAccessIdentity(new Request('https://inbox.test/')),
    }));
    expect(seen).toEqual({ caller: null, person: null });
  });

  it("sends this app's calls with no person and the incoming depth", async () => {
    const inbox = recording(() => new Response('ok'));
    const env = await start({ inbox: inbox.handler });
    await env.run(() => callApp('inbox', '/api/notifications'), {
      caller: { app: 'dashboard', person: PERSON },
    });
    const headers = inbox.requests[0]?.headers;
    expect(headers?.get(VoidHeader.CallerDepth.name)).toBe('1');
    expect(headers?.get(VoidHeader.CallerEmail.name)).toBeNull();
    expect(headers?.get(VoidHeader.CallerSub.name)).toBeNull();
    expect(headers?.get(VoidHeader.CallerName.name)).toBeNull();
    expect(headers?.get(VoidHeader.PersonAuth.name)).toBeNull();
  });
});
