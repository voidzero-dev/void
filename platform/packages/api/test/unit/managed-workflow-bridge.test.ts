import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { afterAll, beforeAll, expect, it } from 'vite-plus/test';
import { managedWorkflowBridgeSource } from '../../src/managed-workflow-bridge.ts';

let runtime: Miniflare;

beforeAll(() => {
  runtime = new Miniflare(
    convertV4MiniflareOptions({
      compatibilityDate: '2026-11-01',
      modules: [
        {
          type: 'ESModule',
          path: 'app.mjs',
          contents: `import { VoidManagedWorkflow } from './bridge.mjs';
export default {
  async fetch(request, env, ctx) {
    const mode = new URL(request.url).pathname.slice(1);
    const calls = [];
    const startedAt = Date.now() - 86_400_000;
    const target = { workerName: 'deployed-app', className: 'Job', limits: { cpuMs: 15 } };
    const control = {
      async admit() {
        calls.push('admit');
        if (mode === 'offline') throw new Error('database unavailable');
        if (mode === 'denied') return { denied: 'Workflow project is suspended.' };
        return mode === 'queued' ? null : target;
      },
      async release() { calls.push('release'); return []; },
    };
    const bindings = {
      CONTROL: control,
      APPS: { get(name, _, { limits }) {
        calls.push([name, limits]);
        return { async runVoidWorkflow(className) {
          calls.push(className);
          if (mode === 'failed') throw new Error('application error');
          return 'done';
        } };
      } },
    };
    const step = { sleepUntil: async (name, until) => {
      // Completed sleeps would return immediately on replay. The next poll
      // must have a fresh deadline, with only one admission call in this wake.
      if (until <= Date.now()) throw new Error('replayed a past deadline');
      if (!name.endsWith(String(until))) throw new Error('reused sleep name');
      throw new Error('hibernating');
    } };
    const bridge = new VoidManagedWorkflow(ctx, bindings);
    const result = await bridge.run({ instanceId: 'instance', timestamp: new Date(startedAt) }, step)
      .catch(error => error.message);
    return Response.json({ calls, result });
  },
};`,
        },
        { type: 'ESModule', path: 'bridge.mjs', contents: managedWorkflowBridgeSource },
      ],
    }),
  );
});

afterAll(async () => {
  await runtime?.dispose();
});

it.each(['queued', 'offline'])(
  'hibernates after one fresh admission check when %s',
  async (mode) => {
    const response = await runtime.dispatchFetch('http://localhost/' + mode);
    expect(await response.json()).toEqual({ calls: ['admit'], result: 'hibernating' });
  },
);

it.each([
  ['denied', ['admit'], 'Workflow project is suspended.'],
  ['failed', ['admit', ['deployed-app', { cpuMs: 15 }], 'Job'], 'application error'],
  ['ready', ['admit', ['deployed-app', { cpuMs: 15 }], 'Job', 'release'], 'done'],
] as const)('dispatches and releases according to the %s outcome', async (mode, calls, result) => {
  const response = await runtime.dispatchFetch('http://localhost/' + mode);
  expect(await response.json()).toEqual({ calls, result });
});
