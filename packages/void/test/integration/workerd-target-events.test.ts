/**
 * Cron jobs, queues and Workflows of a `target: "workerd"` build. No request starts their work:
 * workerd runs a cron job on the minute, delivers a message to the consumer of its queue, and
 * wakes a Workflow that sleeps.
 *
 * The app's own files (`crons/`, `queues/` and `workflows/` of playground/workerd-app) show that
 * the three work. The files added here record the server env values at each of these three entry
 * points of the Worker, and print a line when they ran, so that a test can wait for work that
 * workerd does on its own without sending a request. A request would load the server env values
 * on its way, for everything that runs after it.
 *
 * workerd marks all three as experimental. After a workerd update, this file shows whether
 * they still run, and whether a cron time that passes while workerd is stopped still runs once
 * at the next start, as the guide says.
 */
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { createIsolatedPlayground, killChild } from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground, StartedServer } from '../../../../test/integration-helpers.ts';
import {
  build,
  eventually,
  json,
  readJson,
  startWorkerd,
  startWorkerdWithoutRequest,
  stopWorkerd,
  write,
} from '../helpers/workerd-server.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

/** The server env value that workerd gets in its environment. */
const TOKEN = 'standalone-token';

const MINUTE = 60_000;

const FILES: Record<string, string> = {
  'env.ts': `import { defineEnv, string } from 'void/env';

export default defineEnv({ API_TOKEN: string() });
`,
  'crons/probe.ts': `import { defineScheduled } from 'void';
import { env } from 'void/env';
import { kv } from 'void/kv';

export const cron = '* * * * *';

export default defineScheduled(async (controller, bindings) => {
  await kv.put(\`probe:cron:\${controller.scheduledTime}\`, {
    cron: controller.cron,
    ranAt: Date.now(),
    binding: String(bindings.API_TOKEN),
    validated: env.API_TOKEN,
  });
  console.log('probe cron ran');
});
`,
  // Asks for a second delivery, so a message waits for it while workerd is stopped.
  'queues/probe.ts': `import { defineQueue } from 'void';
import { env } from 'void/env';
import { kv } from 'void/kv';

export const maxBatchTimeout = 1;

export default defineQueue<{ id: string; retryAfter: number }>(async (batch, bindings) => {
  for (const message of batch.messages) {
    const { id, retryAfter } = message.body;
    await kv.put(\`probe:queue:\${id}:\${message.attempts}\`, {
      queue: batch.queue,
      binding: String(bindings.API_TOKEN),
      validated: env.API_TOKEN,
    });
    if (message.attempts === 1) {
      message.retry({ delaySeconds: retryAfter });
    } else {
      message.ack();
    }
    console.log(\`probe queue ran \${id} \${message.attempts}\`);
  }
});
`,
  'workflows/probe.ts': `import { number, object, string } from 'valibot';
import { env } from 'void/env';
import { kv } from 'void/kv';
import { defineWorkflow } from 'void/workflows';

export default defineWorkflow({
  params: object({ id: string(), seconds: number() }),
  async run(event, step, { env: bindings }) {
    await step.sleep('wait', event.payload.seconds * 1000);
    await step.do('record', async () => {
      await kv.put(\`probe:workflow:\${event.payload.id}\`, {
        name: event.workflowName,
        binding: String(bindings.API_TOKEN),
        validated: env.API_TOKEN,
      });
      console.log(\`probe workflow ran \${event.payload.id}\`);
    });
  },
});
`,
  'routes/api/probe.ts': `import { defineHandler } from 'void';
import { kv } from 'void/kv';
import { queues } from 'void/queues';
import Probe from '../../workflows/probe.ts';

export const POST = defineHandler(async (c) => {
  const id = c.req.query('id') ?? '';
  const seconds = Number(c.req.query('seconds'));
  await queues.probe.send({ id, retryAfter: seconds });
  await Probe.create({ params: { id, seconds } });
  return { id };
});

export const GET = defineHandler(async () => {
  const listed = await kv.list({ prefix: 'probe:' });
  const entries: Record<string, unknown> = {};
  for (const key of listed.keys) {
    entries[key.name] = await kv.get(key.name);
  }
  return entries;
});
`,
};

/** The first full minute after `time`: when workerd next runs a job with the cron `* * * * *`. */
function nextMinute(time: number): number {
  return (Math.floor(time / MINUTE) + 1) * MINUTE;
}

type CronRun = { time: number; ranAt: number; record: Record<string, unknown> };

/** The runs of the added cron job among `records`, by the time for which each ran. */
function cronRuns(records: Record<string, Record<string, unknown>>): Array<CronRun> {
  const prefix = 'probe:cron:';
  return Object.entries(records)
    .filter(([key]) => key.startsWith(prefix))
    .map(([key, record]) => ({
      time: Number(key.slice(prefix.length)),
      ranAt: Number(record.ranAt),
      record,
    }))
    .sort((a, b) => a.time - b.time);
}

describe('target workerd with cron jobs, queues and Workflows', () => {
  let playground: IsolatedPlayground;

  beforeAll(async () => {
    playground = await createIsolatedPlayground(ROOT, 'playground/workerd-app');
    await Promise.all(
      Object.entries(FILES).map(([path, content]) => write(playground.root, path, content)),
    );
    const built = await build(playground.root);
    expect(built.status, built.output).toBe(0);
  });

  afterAll(async () => {
    await playground?.cleanup();
  });

  it('gives workerd the cron triggers, the queues and the Workflows, each Workflow under the name of its binding', async () => {
    const config = await readJson(join(playground.root, '.void/workerd/wrangler.json'));
    // The two cron jobs share one expression.
    expect(config.triggers).toEqual({ crons: ['* * * * *'] });
    expect(config.queues).toEqual({
      producers: [
        { queue: 'jobs', binding: 'QUEUE_JOBS' },
        { queue: 'probe', binding: 'QUEUE_PROBE' },
      ],
      consumers: [
        { queue: 'jobs', max_batch_timeout: 1 },
        { queue: 'probe', max_batch_timeout: 1 },
      ],
    });
    const workflows = [
      { binding: 'WORKFLOW_GREET', class_name: 'GreetWorkflow' },
      { binding: 'WORKFLOW_PROBE', class_name: 'ProbeWorkflow' },
    ];
    // workerd keeps the instances of a Workflow under its name.
    expect(config.workflows).toEqual(
      workflows.map((workflow) => ({ name: workflow.binding, ...workflow })),
    );

    // The regular build output keeps the names of a deployment to Cloudflare, which start with
    // the name of the Worker.
    const built = await readJson(join(playground.root, 'dist/ssr/wrangler.json'));
    expect(built.triggers).toEqual(config.triggers);
    expect(built.queues).toEqual(config.queues);
    expect(built.workflows).toEqual([
      { name: `${String(built.name)}_greet`, ...workflows[0] },
      { name: `${String(built.name)}_probe`, ...workflows[1] },
    ]);
  });

  // Run on Linux and macOS only: Windows has no SIGTERM, which is how workerd is asked to stop.
  describe.skipIf(process.platform === 'win32')('served by standalone workerd', () => {
    /** The server env value, in the environment of every workerd that the tests start. */
    const env = { WORKERD_SECRET_API_TOKEN: TOKEN };
    const started: Array<StartedServer['child']> = [];
    /** Serves the requests of the tests, with its data where workerd keeps it by default. */
    let main: StartedServer;
    /** Gets no request before its first cron job ran. */
    let untouched: StartedServer;
    /** Where the workerd that is stopped while a cron time passes keeps its data. */
    let stoppedData: string;
    let stoppedAt: number;

    /** Starts workerd and waits until it listens, without a request to it. */
    async function startWithoutRequest(dataDir?: string): Promise<StartedServer> {
      const server = await startWorkerdWithoutRequest(playground.root, { env, dataDir });
      started.push(server.child);
      return server;
    }

    /** Waits until the Worker printed `line`, without a request to workerd. */
    async function printed(server: StartedServer, line: string, ms = 20_000): Promise<void> {
      const deadline = Date.now() + ms;
      while (!server.output().includes(line) && Date.now() < deadline) {
        expect(server.child.exitCode, server.output()).toBeNull();
        await delay(50);
      }
      expect(server.output()).toContain(line);
    }

    /** What the added files recorded, by the key of each record. */
    async function records(
      server: StartedServer,
    ): Promise<Record<string, Record<string, unknown>>> {
      const response = await fetch(`${server.base}/api/probe`);
      expect(response.status, await response.clone().text()).toBe(200);
      return response.json<Record<string, Record<string, unknown>>>();
    }

    const values = { binding: TOKEN, validated: TOKEN };

    beforeAll(async () => {
      // First, the two that wait for a cron time: the other tests run in that time.
      untouched = await startWithoutRequest(join(playground.root, '.void/untouched-data'));
      // workerd has planned its next cron job by the time it listens.
      stoppedData = join(playground.root, '.void/stopped-data');
      expect(await stopWorkerd((await startWithoutRequest(stoppedData)).child)).toBe(0);
      stoppedAt = Date.now();
      // With the command of the docs, which waits until workerd answers a request.
      main = await startWorkerd(playground.root, { env });
      started.push(main.child);
    });

    afterAll(async () => {
      // Also after a failed test, so no workerd outlives the run.
      await Promise.all(started.map((child) => killChild(child)));
    });

    it('delivers a job to the consumer of its queue, and again when the consumer asks for a retry', async () => {
      const job = async (id: string) =>
        (await fetch(`${main.base}/api/jobs/${id}`)).json<{ done: boolean }>();
      expect(await job('first')).toEqual({ id: 'first', done: false });
      for (const path of ['/api/jobs/first', '/api/jobs/again?retryAfter=1']) {
        const queued = await fetch(`${main.base}${path}`, { method: 'POST' });
        expect(await queued.json()).toMatchObject({ queued: true });
      }
      expect(
        await eventually(
          () => job('first'),
          ({ done }) => done,
        ),
      ).toEqual({
        id: 'first',
        done: true,
        attempts: 1,
        processedAt: expect.any(Number),
      });
      // The consumer asked for a retry of this job at its first delivery.
      expect(
        await eventually(
          () => job('again'),
          ({ done }) => done,
        ),
      ).toMatchObject({
        id: 'again',
        done: true,
        attempts: 2,
      });
    });

    it('runs a Workflow through its sleep to its end', async () => {
      const createdAt = Date.now();
      const created = await fetch(`${main.base}/api/greetings`, {
        method: 'POST',
        ...json({ name: 'Ada', seconds: 1 }),
      });
      const { id } = await created.json<{ id: string }>();
      const greeting = async () =>
        (await fetch(`${main.base}/api/greetings/${id}`)).json<{
          status: string;
          output: { greeting: string; finishedAt: number } | null;
        }>();
      // Not complete yet: the instance sleeps for a second after its first step.
      expect(await greeting()).toMatchObject({ id, output: null });
      const finished = await eventually(greeting, ({ status }) => status === 'complete');
      expect(finished).toEqual({
        id,
        status: 'complete',
        output: { greeting: 'Hello, Ada!', finishedAt: expect.any(Number) },
      });
      expect(finished.output!.finishedAt - createdAt).toBeGreaterThanOrEqual(1000);

      const unknown = await fetch(`${main.base}/api/greetings/no-such-instance`);
      expect(unknown.status).toBe(404);
      expect(await unknown.json()).toEqual({ id: 'no-such-instance', found: false });
    });

    it('goes on with a message and a Workflow that waited while workerd was stopped, with the server values, before any request', async () => {
      // Long enough for workerd to stop and start again before either is due.
      const seconds = 5;
      const sent = await fetch(`${main.base}/api/probe?id=kept&seconds=${seconds}`, {
        method: 'POST',
      });
      expect(await sent.json()).toEqual({ id: 'kept' });
      // The consumer has asked for a second delivery. It and the Workflow now wait.
      await printed(main, 'probe queue ran kept 1');
      expect(await stopWorkerd(main.child)).toBe(0);

      // Started without a request: one would load the server values on its way to the app.
      main = await startWithoutRequest();
      await printed(main, 'probe queue ran kept 2');
      await printed(main, 'probe workflow ran kept');

      const recorded = await records(main);
      expect(recorded['probe:queue:kept:2']).toEqual({ queue: 'probe', ...values });
      // A Workflow sees the name under which workerd keeps its instances.
      expect(recorded['probe:workflow:kept']).toEqual({ name: 'WORKFLOW_PROBE', ...values });
    });

    it('runs the cron jobs on the minute, with the server values, before any request', async () => {
      // The next full minute, unless one began while the other tests ran.
      await printed(untouched, 'probe cron ran', nextMinute(Date.now()) - Date.now() + 20_000);

      const [first] = cronRuns(await records(untouched));
      expect(first.record).toMatchObject({ cron: '* * * * *', ...values });
      expect(first.time % MINUTE).toBe(0);
      // Shortly after the minute began.
      expect(first.ranAt - first.time).toBeGreaterThanOrEqual(0);
      expect(first.ranAt - first.time).toBeLessThan(10_000);

      // The app's own job ran with it, and counted its run.
      const counted = await eventually(
        async () =>
          (await fetch(`${untouched.base}/api/counter/heartbeat`)).json<{ count: number }>(),
        ({ count }) => count > 0,
      );
      expect(counted.count).toBeGreaterThanOrEqual(1);
    });

    it('runs a cron job once at the start for a time that passed while workerd was stopped', async () => {
      // This workerd planned its job and stopped before the time of the job.
      await delay(Math.max(0, nextMinute(stoppedAt) + 1000 - Date.now()));

      const restartedAt = Date.now();
      const restarted = await startWithoutRequest(stoppedData);
      await printed(restarted, 'probe cron ran');

      const afterRestart = cronRuns(await records(restarted)).filter(
        ({ ranAt }) => ranAt >= restartedAt,
      );
      // One run, for a time before the start, although workerd was not running then.
      expect(afterRestart).toHaveLength(1);
      expect(afterRestart[0].record).toMatchObject({ cron: '* * * * *', ...values });
      expect(afterRestart[0].time % MINUTE).toBe(0);
      expect(afterRestart[0].time).toBeLessThan(restartedAt);
    });
  });
});
