import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { generateWrapper } from '../../src/cli/wrapper.ts';
import { compileRouteTable } from '../../src/router/compile.ts';
import { loadOutsideRequest } from '../../src/runtime/env/runtime.ts';

const roots: Array<string> = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
  vi.restoreAllMocks();
});
const jobs = [
  { name: 'first', filePath: 'first.mjs', crons: ['* * * * *', '* * * * *'] },
  { name: 'second', filePath: 'second.mjs', crons: ['* * * * *'] },
  { name: 'other', filePath: 'other.mjs', crons: ['0 1 * * *'] },
];
type JobEnv = { calls: Array<string>; fail: boolean };
type Scheduled = (
  controller: { cron: string },
  env: JobEnv,
  ctx: Record<string, never>,
) => Promise<void>;
type LoadJob = (
  path: string,
) => Promise<{ default: (controller: unknown, env: JobEnv) => Promise<void> }>;

function compileNativeScheduled(jobsDir: string, load: LoadJob): Scheduled {
  const code = compileRouteTable(
    {
      routes: [],
      middleware: [],
      jobs,
      queues: [],
      pages: { pages: [], layouts: [], namedLayouts: [] },
    },
    '/routes',
    '/middleware',
    jobsDir,
    '/queues',
    null,
    {
      runtimeEnvPath: '/env',
      projectRoot: '/project',
      homeDir: '/home',
      reactRefresh: false,
      auth: null,
    },
  );
  const source = code.slice(
    code.indexOf('const job0Crons'),
    code.indexOf('const __scheduledHandler'),
  );
  // oxlint-disable-next-line typescript/no-unsafe-call -- Execute the generated fixture with its test bindings.
  return new Function(
    'load',
    '__loadOutsideRequest',
    source.replace('export async function', 'async function').replaceAll('import(', 'load(') +
      '\nreturn scheduled;',
  )(load, loadOutsideRequest) as Scheduled;
}

it('authenticates framework cron HTTP requests while leaving native events usable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'void-cron-auth-'));
  roots.push(root);
  await mkdir(join(root, 'crons'));
  await writeFile(
    join(root, 'index.mjs'),
    'export default { fetch() { return new Response("app"); } };',
  );
  await writeFile(
    join(root, 'crons/job.mjs'),
    'export default (_controller, env) => { env.calls.push("ran"); };',
  );
  await generateWrapper(root, 'index.mjs', root, {
    queues: [],
    crons: [{ name: 'job', filePath: 'job.mjs', crons: ['* * * * *'] }],
  });
  const { default: worker } = (await import(pathToFileURL(join(root, 'index.mjs')).href)) as {
    default: {
      fetch(
        request: Request,
        env: { calls: Array<string>; CRON_SECRET?: string; __VOID_PROXY_TOKEN?: string },
        context: Record<string, never>,
      ): Promise<Response>;
      scheduled(
        controller: { cron: string; scheduledTime: number },
        env: { calls: Array<string> },
        context: Record<string, never>,
      ): Promise<void>;
    };
  };
  const request = (token?: string) =>
    new Request('https://public.example/__void/scheduled', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { 'x-void-internal': token } : {}),
      },
      body: JSON.stringify({ cron: '* * * * *', scheduledTime: 1 }),
    });
  const calls: Array<string> = [];
  for (const [bindings, token] of [
    [{}, undefined],
    [{}, 'attacker'],
    [{ CRON_SECRET: '' }, undefined],
    [{ CRON_SECRET: 'secret' }, undefined],
    [{ CRON_SECRET: 'secret' }, 'wrong'],
    [{ __VOID_PROXY_TOKEN: 'proxy', CRON_SECRET: 'secret' }, 'secret'],
  ] as const) {
    expect((await worker.fetch(request(token), { ...bindings, calls }, {})).status).toBe(401);
  }
  expect(calls).toEqual([]);
  await worker.scheduled({ cron: '* * * * *', scheduledTime: 1 }, { calls }, {});
  expect(calls).toEqual(['ran']);
  for (const [bindings, token] of [
    [{ CRON_SECRET: 'secret' }, 'secret'],
    [{ __VOID_PROXY_TOKEN: 'proxy' }, 'proxy'],
  ] as const) {
    expect((await worker.fetch(request(token), { ...bindings, calls }, {})).status).toBe(200);
  }
  expect(calls).toHaveLength(3);
});

it.each(['native', 'framework'])(
  '%s executes every matching job once and waits for siblings after failure',
  async (kind) => {
    let scheduled: Scheduled;
    if (kind === 'native') {
      scheduled = compileNativeScheduled('/project/crons', async (path) => ({
        default: async (_controller: unknown, env: JobEnv) => {
          const name = path.split('/').pop()!.replace('.mjs', '');
          if (name === 'second') {
            await new Promise((resolve) => {
              setTimeout(resolve, 2);
            });
          }
          env.calls.push(name);
          if (name === 'first' && env.fail) {
            throw new Error('first failed');
          }
        },
      }));
    } else {
      const root = await mkdtemp(join(tmpdir(), 'void-cron-fanout-'));
      roots.push(root);
      await mkdir(join(root, 'crons'));
      await writeFile(
        join(root, 'index.mjs'),
        'export default { fetch() { return new Response("app"); } };',
      );
      await Promise.all(
        jobs.map(async (job) => {
          await writeFile(
            join(root, 'crons', job.filePath),
            `export default async function(_controller, env) {
        if (${JSON.stringify(job.name)} === 'second') await new Promise(resolve => setTimeout(resolve, 2));
        env.calls.push(${JSON.stringify(job.name)});
        if (${JSON.stringify(job.name)} === 'first' && env.fail) throw new Error('first failed');
      }`,
          );
        }),
      );
      await generateWrapper(root, 'index.mjs', root, { queues: [], crons: jobs });
      scheduled = (await import(pathToFileURL(join(root, 'index.mjs')).href)).default.scheduled;
    }
    const env: JobEnv = { calls: [], fail: false };
    await scheduled({ cron: '* * * * *' }, env, {});
    expect(env.calls.sort()).toEqual(['first', 'second']);
    env.calls = [];
    env.fail = true;
    await expect(scheduled({ cron: '* * * * *' }, env, {})).rejects.toThrow();
    expect(env.calls.sort()).toEqual(['first', 'second']);
    env.calls = [];
    await scheduled({ cron: '0 2 * * *' }, env, {});
    expect(env.calls).toEqual([]);
  },
);

it.each([
  ['crons', '/project/crons'],
  ['src/crons', '/project/src/crons'],
])('logs each failed job under %s with its cron and original error', async (dir, jobsDir) => {
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  const failure = new TypeError('first failed');
  const scheduled = compileNativeScheduled(jobsDir, async (path) => ({
    default: async (_controller: unknown, env: JobEnv) => {
      if (!env.fail) {
        return;
      }
      if (path.endsWith('/first.mjs')) {
        await new Promise((resolve) => {
          setTimeout(resolve, 2);
        });
        throw failure;
      }
      if (path.endsWith('/second.mjs')) {
        // oxlint-disable-next-line typescript/only-throw-error -- Exercise dispatch with a non-Error rejection.
        throw 'second failed';
      }
    },
  }));
  const env: JobEnv = { calls: [], fail: false };
  await scheduled({ cron: '* * * * *' }, env, {});
  expect(errorLog).not.toHaveBeenCalled();

  env.fail = true;
  const rejection = await scheduled({ cron: '* * * * *' }, env, {}).catch(
    (error: unknown) => error,
  );
  expect(rejection).toBeInstanceOf(AggregateError);
  const { errors, message } = rejection as AggregateError;
  expect(message).toBe(`Scheduled jobs failed: ${dir}/first.mjs, ${dir}/second.mjs`);
  expect(errors).toHaveLength(2);
  expect(errors[0]).toBe(failure);
  expect(errors[1]).toBe('second failed');
  expect(errorLog.mock.calls).toHaveLength(2);
  expect(errorLog.mock.calls[0][0]).toBe(
    `[void] Scheduled job ${dir}/second.mjs failed for cron "* * * * *":`,
  );
  expect(errorLog.mock.calls[0][1]).toBe('second failed');
  expect(errorLog.mock.calls[1][0]).toBe(
    `[void] Scheduled job ${dir}/first.mjs failed for cron "* * * * *":`,
  );
  expect(errorLog.mock.calls[1][1]).toBe(failure);
});

it('names a job whose module fails to load and waits for the other jobs', async () => {
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  const failure = new SyntaxError('module failed to load');
  const scheduled = compileNativeScheduled('/project/crons', async (path) => {
    if (path.endsWith('/first.mjs')) {
      throw failure;
    }
    return {
      default: async (_controller: unknown, env: JobEnv) => {
        await new Promise((resolve) => {
          setTimeout(resolve, 2);
        });
        env.calls.push(path.split('/').pop()!.replace('.mjs', ''));
      },
    };
  });
  const env: JobEnv = { calls: [], fail: false };

  const rejection = await scheduled({ cron: '* * * * *' }, env, {}).catch(
    (error: unknown) => error,
  );
  expect(env.calls).toEqual(['second']);
  expect(rejection).toBeInstanceOf(AggregateError);
  const { errors, message } = rejection as AggregateError;
  expect(message).toBe('Scheduled jobs failed: crons/first.mjs');
  expect(errors).toHaveLength(1);
  expect(errors[0]).toBe(failure);
  expect(errorLog.mock.calls).toHaveLength(1);
  expect(errorLog.mock.calls[0][0]).toBe(
    '[void] Scheduled job crons/first.mjs failed for cron "* * * * *":',
  );
  expect(errorLog.mock.calls[0][1]).toBe(failure);
});

it('native fails a job without a callable default export and still runs the others', async () => {
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  const scheduled = compileNativeScheduled('/project/crons', async (path) => {
    if (path.endsWith('/first.mjs')) {
      return {} as Awaited<ReturnType<LoadJob>>;
    }
    return {
      default: async (_controller: unknown, env: JobEnv) => {
        env.calls.push(path.split('/').pop()!.replace('.mjs', ''));
      },
    };
  });
  const env: JobEnv = { calls: [], fail: false };

  const rejection = await scheduled({ cron: '* * * * *' }, env, {}).catch(
    (error: unknown) => error,
  );
  expect(env.calls).toEqual(['second']);
  expect(rejection).toBeInstanceOf(AggregateError);
  const { errors, message } = rejection as AggregateError;
  expect(message).toBe('Scheduled jobs failed: crons/first.mjs');
  expect(String(errors[0])).toBe(
    'Error: Cron handler at crons/first.mjs requires a callable default export',
  );
  expect(errorLog.mock.calls).toHaveLength(1);
  expect(errorLog.mock.calls[0][0]).toBe(
    '[void] Scheduled job crons/first.mjs failed for cron "* * * * *":',
  );
});

// A missing default export already fails the framework build, so only a non-callable one reaches dispatch.
it('framework fails a job without a callable default export and still runs the others', async () => {
  const root = await mkdtemp(join(tmpdir(), 'void-cron-callable-'));
  roots.push(root);
  await mkdir(join(root, 'crons'));
  await writeFile(
    join(root, 'index.mjs'),
    'export default { fetch() { return new Response("app"); } };',
  );
  await writeFile(join(root, 'crons/first.mjs'), 'export default {};');
  await writeFile(
    join(root, 'crons/second.mjs'),
    'export default (_controller, env) => { env.calls.push("second"); };',
  );
  await generateWrapper(root, 'index.mjs', root, { queues: [], crons: jobs.slice(0, 2) });
  const scheduled: Scheduled = (await import(pathToFileURL(join(root, 'index.mjs')).href)).default
    .scheduled;
  const env: JobEnv = { calls: [], fail: false };

  const rejection = await scheduled({ cron: '* * * * *' }, env, {}).catch(
    (error: unknown) => error,
  );
  expect(env.calls).toEqual(['second']);
  expect(rejection).toBeInstanceOf(AggregateError);
  expect(String((rejection as AggregateError).errors[0])).toBe(
    'Error: Cron handler at crons/first.mjs requires a callable default export',
  );
});
