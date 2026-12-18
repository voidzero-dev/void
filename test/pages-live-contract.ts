import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Browser } from 'playwright';
import { expect, it } from 'vite-plus/test';
import { collectBrowserDiagnostics } from './browser-helpers.ts';
import type { PagesFramework } from './pages-client-contract.ts';

const OPEN_TOPIC = 'live-status:open';
const PRIVATE_TOPIC = 'live-status:private';
// A loaded dev server can take a few seconds to compile the stream routes on first use.
const POLL = { timeout: 15_000 };

// Its own stream ID: the React playground already defines one, and a repeated ID throws.
const LIVE_STATUS_SERVER = {
  'src/live-status.ts': `import { defineLiveStream } from 'void/live';

export const live = defineLiveStream({
  id: 'live-status',
  allowAnonymousControl: true,
  onSubscribe(ctx) {
    if (ctx.topic !== '${OPEN_TOPIC}') {
      return new Response('Forbidden', { status: 403 });
    }
  },
});
`,
  'routes/api/live-status.ts': `import { defineHandler } from 'void';
import { live } from '../../src/live-status.ts';

export const GET = defineHandler((c) => live.connect(c));
export const POST = defineHandler((c) => live.control(c));
`,
  'routes/api/live-status/publish.ts': `import { defineHandler } from 'void';
import { live } from '../../../src/live-status.ts';

export const POST = defineHandler(async (c) => {
  const { title } = await c.req.json<{ title: string }>();
  await live.publish('${OPEN_TOPIC}', { title });
  return c.json({ ok: true });
});
`,
  // One connection per tab, opened by the first page that subscribes.
  'src/live-client.ts': `import { connectLiveStream } from 'void/live/client';
import type { LiveClient, LiveSubscriptionStatus } from 'void/live/client';

let client: LiveClient | undefined;
const statuses: Record<string, Array<string>> = {};
// The test reads every status a topic reported, since one can pass faster than a render.
(globalThis as { __liveStatuses?: typeof statuses }).__liveStatuses = statuses;

export function liveStream(): LiveClient {
  // The shortest backoff, so a reconnect passes through 'retrying' in about a millisecond.
  client ??= connectLiveStream('/api/live-status', { retryDelay: 0 });
  // The test reads the connection id to take the connection over.
  (globalThis as { __liveClient?: LiveClient }).__liveClient = client;
  return client;
}

export function logStatus(
  topic: string,
  onStatus: (status: LiveSubscriptionStatus) => void,
): (status: LiveSubscriptionStatus) => void {
  return (status) => {
    (statuses[topic] ??= []).push(status.state);
    onStatus(status);
  };
}
`,
};

// Each page subscribes to two topics through the same component: one that onSubscribe allows
// and one it refuses. The component renders the status from onStatus and the title from onEvent.
const LIVE_STATUS_PAGES: Record<PagesFramework, Record<string, string>> = {
  react: {
    'pages/live-status.tsx': `import { useEffect, useState } from 'react';
import type { LiveSubscriptionStatus } from 'void/live/client';
import { liveStream, logStatus } from '../src/live-client.ts';

function LiveTitle({ topic }: { topic: string }) {
  const [title, setTitle] = useState('Waiting');
  const [status, setStatus] = useState<LiveSubscriptionStatus>({ state: 'connecting' });

  useEffect(() => {
    const controller = new AbortController();
    liveStream()
      .subscribe<{ title: string }>({
        id: topic,
        topic,
        signal: controller.signal,
        onEvent: (event) => setTitle(event.data.title),
        onStatus: logStatus(topic, setStatus),
      })
      .catch(() => {});
    return () => controller.abort();
  }, [topic]);

  return (
    <section data-topic={topic}>
      <span className="status">{status.state}</span>
      <span className="code">{status.state === 'refused' ? status.error.code : ''}</span>
      <h2 className="title">{title}</h2>
    </section>
  );
}

export default function Page() {
  return (
    <>
      <LiveTitle topic="${OPEN_TOPIC}" />
      <LiveTitle topic="${PRIVATE_TOPIC}" />
    </>
  );
}
`,
  },
  vue: {
    'src/use-live-title.ts': `import { onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import type { LiveSubscriptionStatus } from 'void/live/client';
import { liveStream, logStatus } from './live-client.ts';

export function useLiveTitle(topic: string) {
  const title = ref('Waiting');
  const status = shallowRef<LiveSubscriptionStatus>({ state: 'connecting' });
  let controller: AbortController | undefined;

  onMounted(() => {
    controller = new AbortController();
    liveStream()
      .subscribe<{ title: string }>({
        id: topic,
        topic,
        signal: controller.signal,
        onEvent: (event) => {
          title.value = event.data.title;
        },
        onStatus: logStatus(topic, (next) => {
          status.value = next;
        }),
      })
      .catch(() => {});
  });
  onBeforeUnmount(() => controller?.abort());

  return { title, status };
}
`,
    'pages/_LiveTitle.vue': `<script setup lang="ts">
import { useLiveTitle } from '../src/use-live-title.ts';

const props = defineProps<{ topic: string }>();
const { title, status } = useLiveTitle(props.topic);
</script>
<template>
  <section :data-topic="topic">
    <span class="status">{{ status.state }}</span>
    <span class="code">{{ status.state === 'refused' ? status.error.code : '' }}</span>
    <h2 class="title">{{ title }}</h2>
  </section>
</template>
`,
    'pages/live-status.vue': `<script setup lang="ts">
import LiveTitle from './_LiveTitle.vue';
</script>
<template>
  <LiveTitle topic="${OPEN_TOPIC}" />
  <LiveTitle topic="${PRIVATE_TOPIC}" />
</template>
`,
  },
  svelte: {
    'pages/_LiveTitle.svelte': `<script lang="ts">
  import type { LiveSubscriptionStatus } from 'void/live/client';
  import { liveStream, logStatus } from '../src/live-client.ts';

  let { topic }: { topic: string } = $props();
  let title = $state('Waiting');
  let status = $state<LiveSubscriptionStatus>({ state: 'connecting' });

  $effect(() => {
    const controller = new AbortController();
    liveStream()
      .subscribe<{ title: string }>({
        id: topic,
        topic,
        signal: controller.signal,
        onEvent: (event) => (title = event.data.title),
        onStatus: logStatus(topic, (next) => (status = next)),
      })
      .catch(() => {});
    return () => controller.abort();
  });
</script>
<section data-topic={topic}>
  <span class="status">{status.state}</span>
  <span class="code">{status.state === 'refused' ? status.error.code : ''}</span>
  <h2 class="title">{title}</h2>
</section>
`,
    'pages/live-status.svelte': `<script lang="ts">
  import LiveTitle from './_LiveTitle.svelte';
</script>
<LiveTitle topic="${OPEN_TOPIC}" />
<LiveTitle topic="${PRIVATE_TOPIC}" />
`,
  },
  solid: {
    'pages/live-status.tsx': `import { createEffect, createSignal, onCleanup } from 'solid-js';
import type { LiveSubscriptionStatus } from 'void/live/client';
import { liveStream, logStatus } from '../src/live-client.ts';

function LiveTitle(props: { topic: string }) {
  const [title, setTitle] = createSignal('Waiting');
  const [status, setStatus] = createSignal<LiveSubscriptionStatus>({ state: 'connecting' });

  createEffect(() => {
    const controller = new AbortController();
    liveStream()
      .subscribe<{ title: string }>({
        id: props.topic,
        topic: props.topic,
        signal: controller.signal,
        onEvent: (event) => setTitle(event.data.title),
        onStatus: logStatus(props.topic, setStatus),
      })
      .catch(() => {});
    onCleanup(() => controller.abort());
  });
  const code = () => {
    const current = status();
    return current.state === 'refused' ? current.error.code : '';
  };

  return (
    <section data-topic={props.topic}>
      <span class="status">{status().state}</span>
      <span class="code">{code()}</span>
      <h2 class="title">{title()}</h2>
    </section>
  );
}

export default function Page() {
  return (
    <>
      <LiveTitle topic="${OPEN_TOPIC}" />
      <LiveTitle topic="${PRIVATE_TOPIC}" />
    </>
  );
}
`,
  },
};

/**
 * Write the `live-status` stream, its routes and the `/live-status` page that
 * {@link registerSharedLiveStatusDevTest} opens. Write it before the dev server starts so the
 * app's `void/live` import provisions the live binding.
 */
export async function writeLiveStatusFixture(
  root: string,
  framework: PagesFramework,
): Promise<void> {
  await Promise.all(
    Object.entries({
      ...LIVE_STATUS_SERVER,
      ...LIVE_STATUS_PAGES[framework],
    }).map(async ([file, source]) => {
      const path = join(root, file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, source);
    }),
  );
}

/** Check that a page renders `void/live/client` subscription status and events in dev. */
export function registerSharedLiveStatusDevTest({
  getBase,
  getBrowser,
}: {
  getBase: () => string;
  getBrowser: () => Browser;
}): void {
  it('dev: live subscriptions report status and deliver events to the page', async () => {
    const base = getBase();
    const context = await getBrowser().newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const diagnostics = collectBrowserDiagnostics(page);
    const errors: Array<string> = [];
    const documents: Array<string> = [];
    page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error') {
        errors.push(`console.error: ${message.text()}`);
      }
    });
    page.on('request', (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        documents.push(request.url());
      }
    });
    const open = page.locator(`[data-topic="${OPEN_TOPIC}"]`);
    const refused = page.locator(`[data-topic="${PRIVATE_TOPIC}"]`);
    // Every status the open topic reported. After a drop, 'retrying' can last a millisecond, too
    // briefly for polling the page to see it.
    const reported = () =>
      page.evaluate(
        (topic) =>
          (globalThis as { __liveStatuses?: Record<string, Array<string>> }).__liveStatuses?.[
            topic
          ] ?? [],
        OPEN_TOPIC,
      );

    try {
      await page.goto(`${base}/live-status`);
      await page.waitForSelector('#app[data-hydrated="true"]');
      await expect.poll(() => open.locator('.status').textContent(), POLL).toBe('live');
      await expect.poll(() => refused.locator('.status').textContent(), POLL).toBe('refused');
      expect(await refused.locator('.code').textContent()).toBe('FORBIDDEN');
      expect(await open.locator('.title').textContent()).toBe('Waiting');

      const response = await fetch(`${base}/api/live-status/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Published' }),
      });
      expect(response.status).toBe(200);
      await expect.poll(() => open.locator('.title').textContent(), POLL).toBe('Published');
      expect(await refused.locator('.title').textContent()).toBe('Waiting');
      expect(await open.locator('.status').textContent()).toBe('live');

      // Connecting with the page's connection id ends the page's stream on the server. The
      // client reconnects with backoff and restores the subscription.
      const connectionId = await page.evaluate(
        () =>
          (globalThis as { __liveClient?: { connectionId: string } }).__liveClient?.connectionId,
      );
      const beforeTakeover = (await reported()).length;
      const takeover = new AbortController();
      const taken = await fetch(`${base}/api/live-status?connectionId=${connectionId}`, {
        signal: takeover.signal,
      });
      expect(taken.status).toBe(200);
      await expect
        .poll(async () => (await reported()).slice(beforeTakeover), POLL)
        .toContain('retrying');
      takeover.abort();
      await expect.poll(() => open.locator('.status').textContent(), POLL).toBe('live');
      await fetch(`${base}/api/live-status/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'After reconnect' }),
      });
      await expect.poll(() => open.locator('.title').textContent(), POLL).toBe('After reconnect');

      // A subscribe the old connection answers after it dropped doesn't count: the replacement
      // connection subscribes again. Hold one subscribe's answer while the connection drops.
      let releaseAnswer!: () => void;
      const answerReleased = new Promise<void>((resolve) => {
        releaseAnswer = resolve;
      });
      let answerHeld!: () => void;
      const held = new Promise<void>((resolve) => {
        answerHeld = resolve;
      });
      let holding = true;
      await page.route(`${base}/api/live-status`, async (route) => {
        if (!holding || route.request().method() !== 'POST') {
          await route.continue();
          return;
        }
        holding = false;
        const answer = await route.fetch();
        answerHeld();
        await answerReleased;
        await route.fulfill({ response: answer });
      });
      await page.evaluate((topic) => {
        const scope = globalThis as {
          __liveClient?: {
            subscribe(options: {
              id: string;
              topic: string;
              onEvent: (event: { data: { title: string } }) => void;
            }): Promise<unknown>;
          };
          __lateTitles?: Array<string>;
        };
        const titles: Array<string> = [];
        scope.__lateTitles = titles;
        void scope.__liveClient?.subscribe({
          id: 'late-answer',
          topic,
          onEvent: (event) => titles.push(event.data.title),
        });
      }, OPEN_TOPIC);
      await held;
      const beforeSecondTakeover = (await reported()).length;
      const secondTakeover = new AbortController();
      const takenAgain = await fetch(`${base}/api/live-status?connectionId=${connectionId}`, {
        signal: secondTakeover.signal,
      });
      expect(takenAgain.status).toBe(200);
      // The client saw the drop before the old connection answers.
      await expect
        .poll(async () => (await reported()).slice(beforeSecondTakeover), POLL)
        .toContain('retrying');
      releaseAnswer();
      secondTakeover.abort();
      await expect.poll(() => open.locator('.status').textContent(), POLL).toBe('live');
      await fetch(`${base}/api/live-status/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'After late answer' }),
      });
      await expect
        .poll(
          () =>
            page.evaluate(
              () => (globalThis as { __lateTitles?: Array<string> }).__lateTitles ?? [],
            ),
          POLL,
        )
        .toContain('After late answer');

      // A dependency optimized on first use of void/live/client would reload the page.
      expect(documents).toEqual([`${base}/live-status`]);
      expect(errors).toEqual([]);
    } catch (error) {
      console.error(diagnostics());
      throw error;
    } finally {
      await context.close();
    }
    // Two reconnects with backoff, each polled for up to 15 seconds.
  }, 60_000);
}
