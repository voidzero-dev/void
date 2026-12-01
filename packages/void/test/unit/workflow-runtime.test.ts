import { WorkflowEntrypoint } from 'cloudflare:workers';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import { expect, it, vi } from 'vite-plus/test';
import { z } from 'zod';
import { getRuntimeEnv, withRuntimeEnv } from '../../src/runtime/env/runtime.ts';
import { createWorkflowEntrypoint } from '../../src/runtime/workflows/entry.ts';
import {
  defineWorkflow,
  defineWorkflowEntrypoint,
  WorkflowParamsError,
} from '../../src/runtime/workflows/index.ts';

vi.mock('cloudflare:workers', () => ({
  WorkflowEntrypoint: class {
    constructor(
      protected ctx: unknown,
      protected env: unknown,
    ) {}
  },
}));

it('validates the full batch before starting instances through either binding form', async () => {
  const target = { create: vi.fn(), createBatch: vi.fn(), get: vi.fn(), deleteBatch: vi.fn() };
  const job = defineWorkflow({
    name: 'welcome',
    params: z.object({ id: z.string().trim() }),
    async run() {},
  });
  await expect(job.create({ params: { id: '1' } })).rejects.toThrow('not bound');
  expect(() => job.__bind('JOB', 'other')).toThrow('statically discoverable');
  job.__bind('JOB', 'welcome');
  expect(() => job.__bind('OTHER', 'welcome')).toThrow('already bound');
  await withRuntimeEnv({ JOB: target }, async () => {
    await job.create({ params: { id: ' 1 ' } });
    await job.get('1');
    await job.createBatch(target, [{ id: 'start', params: { id: ' 2 ' } }]);
    // @ts-expect-error JavaScript callers can supply an invalid payload.
    const rejected = job.createBatch([{ params: { id: 'ok' } }, { params: { id: 42 } }]);
    await expect(rejected).rejects.toBeInstanceOf(WorkflowParamsError);
    await expect(rejected).rejects.toMatchObject({
      issues: [{ path: 'id', message: expect.any(String) }],
    });
  });
  expect(target.create).toHaveBeenCalledWith({ params: { id: '1' } });
  expect(target.get).toHaveBeenCalledWith('1');
  expect(target.createBatch.mock.calls).toEqual([
    [{ instances: [{ id: 'start', params: { id: '2' } }] }],
  ]);
});

it('restores the environment for deferred step, retry and rollback callbacks', async () => {
  const seen: Array<unknown> = [];
  const delay = () => {
    seen.push(getRuntimeEnv().VALUE);
    return 1;
  };
  const callback = async () => {
    seen.push(getRuntimeEnv().VALUE);
  };
  const job = defineWorkflow({
    async run(_event, step, { env }) {
      expect(Object.keys(env)).toEqual(['VALUE']);
      await step.do('work', { retries: { limit: 1, delay } }, callback, {
        rollback: callback,
        rollbackConfig: { retries: { limit: 1, delay } },
      });
    },
  });
  type RetryConfig = { retries: { delay: typeof delay } };
  const run =
    vi.fn<
      (
        _name: string,
        config: RetryConfig,
        step: typeof callback,
        options: { rollback: typeof callback; rollbackConfig: RetryConfig },
      ) => void
    >();
  const Worker = createWorkflowEntrypoint(job.class, {});
  await new Worker({} as ExecutionContext, { VALUE: 'workflow', __VOID_KEY: 1 }).run(
    {} as WorkflowEvent<unknown>,
    { do: run } as unknown as WorkflowStep,
  );
  // The engine invokes each RPC callback after the registering run's scope has ended.
  const [, config, step, options] = run.mock.calls[0];
  for (const invoke of [
    step,
    config.retries.delay,
    options.rollback,
    options.rollbackConfig.retries.delay,
  ]) {
    await invoke();
  }
  expect(seen).toEqual(['workflow', 'workflow', 'workflow', 'workflow']);
});

it('keeps the registered native class and rejects an invalid definition', () => {
  class Job extends WorkflowEntrypoint {}
  expect(defineWorkflowEntrypoint({ class: Job }).class).toBe(Job);
  expect(() => defineWorkflow({ name: '---', async run() {} })).toThrow('name must contain');
  // @ts-expect-error JavaScript callers can supply an ordinary class.
  expect(() => defineWorkflowEntrypoint({ class: class {} })).toThrow(
    'extending WorkflowEntrypoint',
  );
});
