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
        outgoing: { person: { email: 'person@example.test', name: null, sub: null } },
      });
      const own = await callApp('dashboard', '/live');
      expect(own.status).toBe(400);
      const relay = new LiveRelay(
        { app: 'dashboard', path: '/live', topic: 'presence' },
        { onEvent: (event) => relayed.push(event), onMissed: () => {} },
        { recovering: false },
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
