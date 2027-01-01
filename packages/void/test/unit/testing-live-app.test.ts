/**
 * `testLiveApp()` with `createTestEnv({ apps })` (record 0105): a stand-in for another app's
 * `void/live` stream that the live client and the relay subscribe to through `callApp()`.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { VoidHeader } from '@void/edge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { callApp } from '../../src/runtime/app-call/apps.ts';
import { recordAppCallScope } from '../../src/runtime/app-call/state.ts';
import { connectLiveStream } from '../../src/runtime/live/client.ts';
import type { LiveSubscriptionStatus } from '../../src/runtime/live/client.ts';
import { fetchEventSource } from '../../src/runtime/live/fetch-event-source.ts';
import type { LiveClientEvent } from '../../src/runtime/live/index.ts';
import { LiveRelay } from '../../src/runtime/live/server-relay.ts';
import { createTestEnv, testLiveApp } from '../../src/testing/index.ts';
import type { TestEnv } from '../../src/testing/index.ts';

let root: string;
const envs: Array<TestEnv> = [];
const cleanups: Array<() => void> = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'void-testing-live-app-'));
  await writeFile(join(root, 'package.json'), '{ "name": "inbox", "type": "module" }');
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  await Promise.all(envs.splice(0).map((env) => env.dispose()));
  await rm(root, { recursive: true, force: true });
});

async function until(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await delay(10);
  }
}

describe('testLiveApp() in createTestEnv', () => {
  it('serves the live client through callApp() and sends publish() to it', async () => {
    const dashboard = testLiveApp();
    const env = await createTestEnv({ root, apps: { dashboard } });
    envs.push(env);
    const events: Array<LiveClientEvent> = [];
    const statuses: Array<LiveSubscriptionStatus> = [];
    await env.run(async () => {
      const call = (url: string, init: RequestInit) => {
        const { pathname, search } = new URL(url);
        return callApp('dashboard', `${pathname}${search}`, init);
      };
      const client = connectLiveStream(new URL('https://dashboard.test/live'), {
        eventSource: fetchEventSource(call),
        fetch: (input, init) => call(String(input), init ?? {}),
        releaseHiddenAfter: false,
      });
      cleanups.push(() => client.close());
      await client.subscribe({
        id: 'presence',
        topic: 'presence',
        onEvent: (event) => events.push(event),
        onStatus: (status) => statuses.push(status),
      });
    });
    expect(dashboard.publish('presence', { online: 3 }, { type: 'count' })).toBe(1);
    expect(dashboard.publish('elsewhere', { online: 0 })).toBe(0);
    await until(() => events.length === 1, 'the event');
    expect(events[0]).toMatchObject({
      subscriptionId: 'presence',
      topic: 'presence',
      type: 'count',
      data: { online: 3 },
    });
    expect(statuses).toEqual([{ state: 'connecting' }, { state: 'live', missed: false }]);
  });

  it("reaches the relay, which subscribes as the app alone inside a person's request", async () => {
    const standIn = testLiveApp();
    const headers: Array<Headers> = [];
    const dashboard = Object.assign(
      (request: Request) => {
        headers.push(request.headers);
        return standIn(request);
      },
      { publish: standIn.publish },
    );
    const env = await createTestEnv({ root, apps: { dashboard } });
    envs.push(env);
    const relayed: Array<LiveClientEvent> = [];
    await env.run(async () => {
      // This request carries a person, as a tab's subscribe does.
      recordAppCallScope({
        incoming: null,
        outgoing: {
          person: { email: 'person@example.test', name: null, sub: null },
          endsAt: Date.now() + 60_000,
        },
      });
      const own = await callApp('dashboard', '/live');
      expect(own.status).toBe(400);
      const relay = new LiveRelay(
        { app: 'dashboard', path: '/live', topic: 'presence' },
        { onEvent: (event) => relayed.push(event), onMissed: () => {}, onRefused: () => {} },
      );
      cleanups.push(() => relay.close());
    });
    await until(() => standIn.publish('presence', { warmup: true }) === 1, 'the relay');
    expect(standIn.publish('presence', { online: 4 })).toBe(1);
    await until(
      () => relayed.some((event) => event.data !== null && 'online' in (event.data as object)),
      'the relayed event',
    );
    // callApp() carried the person; the relay's stream and subscribe didn't.
    const [ownCall, ...relayCalls] = headers;
    expect(ownCall?.get(VoidHeader.CallerEmail.name)).toBe('person@example.test');
    expect(relayCalls.length).toBeGreaterThanOrEqual(2);
    for (const sent of relayCalls) {
      expect(sent.get(VoidHeader.CallerEmail.name)).toBeNull();
      expect(sent.get(VoidHeader.PersonAuth.name)).toBeNull();
    }
  });

  describe('a relay whose upstream fails', () => {
    /** A stand-in for the dashboard that answers every call with this `Void-App-Error` code. */
    const failing = (code: 'refused' | 'unavailable') => () =>
      new Response(null, {
        status: code === 'refused' ? 403 : 503,
        headers: { [VoidHeader.AppError.name]: code },
      });

    /** A relay whose every call `answer` answers. */
    async function failingRelay(answer: (request: Request) => Response | Promise<Response>) {
      const calls: Array<string> = [];
      const dashboard = Object.assign(
        (request: Request) => {
          calls.push(`${request.method} ${new URL(request.url).pathname}`);
          return answer(request);
        },
        { publish: () => 0 },
      );
      const env = await createTestEnv({ root, apps: { dashboard } });
      envs.push(env);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      cleanups.push(() => vi.useRealTimers());
      let relay!: LiveRelay;
      await env.run(() => {
        relay = new LiveRelay(
          { app: 'dashboard', path: '/live', topic: 'presence' },
          { onEvent: () => {}, onMissed: () => {}, onRefused: () => {} },
        );
      });
      cleanups.push(() => relay.close());
      // Fake timers fire from the call that advances them, so that call runs where the relay's
      // timers would, inside the request scope that reaches the stand-in.
      const advance = (ms: number) => env.run(() => vi.advanceTimersByTimeAsync(ms));
      await advance(0);
      return { calls, relay, advance };
    }

    it('stops at a refusal instead of backing off forever', async () => {
      const { calls, relay, advance } = await failingRelay(failing('refused'));
      expect(calls).toEqual(['GET /live']);
      // Past every backoff step, up to the 30-second cap, many times over.
      await advance(10 * 60_000);
      expect(calls).toEqual(['GET /live']);
      expect(relay.refused).toBe(true);
    });

    it('backs off while the other app is unavailable, and stops once closed', async () => {
      const { calls, relay, advance } = await failingRelay(failing('unavailable'));
      await advance(5 * 60_000);
      expect(calls.length).toBeGreaterThan(3);
      expect(relay.refused).toBe(false);
      relay.close();
      const before = calls.length;
      await advance(10 * 60_000);
      expect(calls.length).toBe(before);
    });

    // callApp() returns a redirect, so the relay sees it as any other failed answer.
    it.each(['GET', 'POST'])('backs off when a %s is answered with a redirect', async (method) => {
      const standIn = testLiveApp();
      const { calls, relay, advance } = await failingRelay((request) =>
        request.method === method
          ? Response.redirect('https://login.test/', 302)
          : standIn(request),
      );
      await advance(5 * 60_000);
      expect(calls.filter((call) => call.startsWith(method)).length).toBeGreaterThan(3);
      // It waits a random time of up to 30 seconds between tries, and a try is one or two calls.
      expect(calls.length).toBeLessThan(120);
      expect(relay.refused).toBe(false);
    });
  });

  it('takes a subscription through raw callApp() requests, as the guide shows', async () => {
    const dashboard = testLiveApp();
    const env = await createTestEnv({ root, apps: { dashboard } });
    envs.push(env);
    await env.run(async () => {
      const connectionId = 'test-connection-1';
      await callApp('dashboard', `/live?connectionId=${connectionId}`);
      await callApp('dashboard', '/live', {
        method: 'POST',
        body: JSON.stringify({
          connectionId,
          operations: [{ kind: 'subscribe', id: 'presence', topic: 'presence' }],
        }),
      });
    });
    expect(dashboard.publish('presence', { online: 3 })).toBe(1);
  });

  it('tells the live client in createTestEnv what was published at or after since', async () => {
    const dashboard = testLiveApp();
    const env = await createTestEnv({ root, apps: { dashboard } });
    envs.push(env);
    const since = Date.now();
    dashboard.publish('presence', { online: 3 });
    const missed = async (topic: string) => {
      const statuses: Array<LiveSubscriptionStatus> = [];
      await env.run(async () => {
        const call = (url: string, init: RequestInit) => {
          const { pathname, search } = new URL(url);
          return callApp('dashboard', `${pathname}${search}`, init);
        };
        const client = connectLiveStream(new URL('https://dashboard.test/live'), {
          eventSource: fetchEventSource(call),
          fetch: (input, init) => call(String(input), init ?? {}),
        });
        cleanups.push(() => client.close());
        await client.subscribe({
          id: topic,
          topic,
          since,
          onStatus: (status) => statuses.push(status),
        });
      });
      return statuses.at(-1);
    };
    expect(await missed('presence')).toEqual({ state: 'live', missed: true });
    expect(await missed('quiet')).toEqual({ state: 'live', missed: false });
  });

  it('reports missed to a subscriber that resumes after the topic published', async () => {
    const dashboard = testLiveApp();
    const response = await dashboard(new Request('https://dashboard.test/live?connectionId=one'));
    const reader = response.body!.getReader();
    cleanups.push(() => void reader.cancel());
    const control = async (operations: Array<Record<string, unknown>>) =>
      await (
        await dashboard(
          new Request('https://dashboard.test/live', {
            method: 'POST',
            body: JSON.stringify({ connectionId: 'one', operations }),
          }),
        )
      ).json<{ results: Array<{ cursor?: string; missed?: boolean }> }>();
    const [first] = (await control([{ kind: 'subscribe', id: 'a', topic: 'presence' }])).results;
    expect(
      (await control([{ kind: 'subscribe', id: 'a', topic: 'presence', resume: first?.cursor }]))
        .results[0],
    ).toMatchObject({ missed: false });
    dashboard.publish('presence', {});
    expect(
      (await control([{ kind: 'subscribe', id: 'a', topic: 'presence', resume: first?.cursor }]))
        .results[0],
    ).toMatchObject({ missed: true });
  });
});
