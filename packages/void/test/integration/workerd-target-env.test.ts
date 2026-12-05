import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import spawn from 'cross-spawn';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground, StartedServer } from '../../../../test/integration-helpers.ts';
import { startWorkerdWithoutRequest } from '../helpers/workerd-server.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

/** A value of the local `.env` file, which no build output may contain. */
const DOTENV_TOKEN = 'dotenv-token-5f3a9c';

const FILES: Record<string, string> = {
  'env.ts': `import { defineEnv, number, string } from 'void/env';

export default defineEnv({
  API_TOKEN: string(),
  LOG_LEVEL: string().default('info'),
  REGION: string().optional(),
  MAX_ITEMS: number().default(10),
});
`,
  // What a route reads through void/env, and from the bindings that Hono passes on.
  'routes/api/env.ts': `import { defineHandler } from 'void';
import { env } from 'void/env';

export const GET = defineHandler((c) => ({
  validated: {
    API_TOKEN: env.API_TOKEN,
    LOG_LEVEL: env.LOG_LEVEL,
    REGION: env.REGION ?? null,
    MAX_ITEMS: env.MAX_ITEMS,
  },
  bindings: {
    API_TOKEN: c.env.API_TOKEN,
    typeOfToken: typeof c.env.API_TOKEN,
    REGION: c.env.REGION ?? null,
    hasRegion: 'REGION' in c.env,
    hasLogLevel: 'LOG_LEVEL' in c.env,
  },
}));
`,
  // A Durable Object that reads the values when it is created, in a method and in an alarm.
  'durable-objects/counter.ts': `import { defineDurableState } from 'void/durable';
import { env } from 'void/env';

type Seen = { binding: string; validated: string; at: number };

export const Counter = defineDurableState({
  initialState: (bindings) => ({
    count: 0,
    createdWith: typeof bindings.API_TOKEN,
    alarm: null as Seen | null,
  }),
  methods: {
    increment(context, amount: number) {
      context.state.count += amount;
      return context.state.count;
    },
    read(context) {
      return context.state.count;
    },
    seen(context) {
      return {
        binding: String(context.env.API_TOKEN),
        validated: env.API_TOKEN,
        level: env.LOG_LEVEL,
        createdWith: context.state.createdWith,
        alarm: context.state.alarm,
      };
    },
    async ring(context, delayMs: number) {
      context.state.alarm = null;
      await context.setAlarm(Date.now() + delayMs);
      return true;
    },
  },
  alarm(context) {
    context.state.alarm = {
      binding: String(context.env.API_TOKEN),
      validated: env.API_TOKEN,
      at: Date.now(),
    };
  },
});

export default Counter;
`,
  'routes/api/seen/[name].ts': `import { defineHandler } from 'void';
import { Counter } from '../../../durable-objects/counter.ts';

export const GET = defineHandler((c) => Counter.get(c.req.param('name')).seen());

export const POST = defineHandler(async (c) => ({
  ringing: await Counter.get(c.req.param('name')).ring(Number(c.req.query('delay'))),
}));
`,
};

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function build(root: string): { status: number | null; output: string } {
  const result = spawn.sync('vp', ['build'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

describe('target workerd with server values in env.ts', () => {
  let playground: IsolatedPlayground;
  let output: string;
  let buildLog: string;
  let running: StartedServer['child'] | undefined;

  async function stop(): Promise<void> {
    if (running) {
      const child = running;
      running = undefined;
      await killChild(child);
    }
  }

  const values = async (base: string) => {
    const response = await fetch(`${base}/api/env`);
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json<{
      validated: Record<string, unknown>;
      bindings: Record<string, unknown>;
    }>();
  };

  beforeAll(() => {
    playground = createIsolatedPlayground(ROOT, 'playground/workerd-app');
    output = join(playground.root, '.void/workerd');
    for (const [path, content] of Object.entries(FILES)) {
      write(playground.root, path, content);
    }
    write(playground.root, '.env', `API_TOKEN=${DOTENV_TOKEN}\nREGION=tokyo\n`);
    const built = build(playground.root);
    expect(built.status, built.output).toBe(0);
    buildLog = built.output;
  });

  afterEach(stop);

  afterAll(async () => {
    // Also after a failed test, so no server outlives the run.
    await stop();
    playground?.cleanup();
  });

  it('binds every server value for workerd, and writes no value', () => {
    const binding = (key: string) => ({ binding: key, store_id: 'local', secret_name: key });
    const config = readJson(join(output, 'wrangler.json'));
    // The required value first, then the others in the order of env.ts.
    expect(config.secrets_store_secrets).toEqual(
      ['API_TOKEN', 'LOG_LEVEL', 'REGION', 'MAX_ITEMS'].map(binding),
    );
    expect(config).not.toHaveProperty('secrets');
    expect(config).not.toHaveProperty('vars');

    // The regular build output stays what a Cloudflare deployment reads.
    const built = readJson(join(playground.root, 'dist/ssr/wrangler.json'));
    expect(built.secrets).toEqual({ required: ['API_TOKEN'] });
    expect(built).not.toHaveProperty('secrets_store_secrets');

    for (const path of [
      join(output, 'wrangler.json'),
      join(output, 'worker/index.js'),
      join(playground.root, 'dist/ssr/wrangler.json'),
      join(playground.root, 'dist/ssr/index.js'),
    ]) {
      expect(readFileSync(path, 'utf8'), path).not.toContain(DOTENV_TOKEN);
    }
  });

  it('names the variables that workerd reads in the build log', () => {
    expect(buildLog).toContain(
      'workerd reads the server values of the app from its environment: WORKERD_SECRET_API_TOKEN (required), WORKERD_SECRET_LOG_LEVEL, WORKERD_SECRET_REGION, WORKERD_SECRET_MAX_ITEMS',
    );
  });

  // Run on Linux and macOS only, as the other tests that serve the build with workerd itself.
  describe.skipIf(process.platform === 'win32')('served by standalone workerd', () => {
    let workerd: { default: string };

    /** `workerd serve` on the build, listening as `socket` says, with `variables` set. */
    function spawnWorkerd(socket: ReadonlyArray<string>, variables: Record<string, string>) {
      running = spawnTestServer(
        workerd.default,
        ['serve', '--experimental', ...socket, '.void/workerd/'],
        { cwd: playground.root, env: { ...process.env, ...variables } },
      );
      return running;
    }

    /** The command of the docs, with `variables` in its environment. */
    function start(variables: Record<string, string>): Promise<StartedServer> {
      return startServer(
        (port) => spawnWorkerd(['--socket-addr', `http=127.0.0.1:${port}`], variables),
        20_000,
      );
    }

    beforeAll(() => {
      const playgroundRequire = createRequire(join(playground.root, 'package.json'));
      workerd = playgroundRequire('workerd') as typeof workerd;
    });

    it('gives the app the values of its environment, as text, and not those of .env', async () => {
      const server = await start({
        WORKERD_SECRET_API_TOKEN: 'standalone-token',
        WORKERD_SECRET_MAX_ITEMS: '25',
      });
      expect(await values(server.base)).toEqual({
        // A value that is not set keeps its default, or stays absent.
        validated: {
          API_TOKEN: 'standalone-token',
          LOG_LEVEL: 'info',
          REGION: null,
          MAX_ITEMS: 25,
        },
        bindings: {
          API_TOKEN: 'standalone-token',
          typeOfToken: 'string',
          REGION: null,
          hasRegion: false,
          hasLogLevel: false,
        },
      });
      const ready = await fetch(`${server.base}/__void/ready`);
      expect(ready.status).toBe(200);
      expect(await ready.json()).toEqual({ ready: true });

      // A Durable Object reads the same values, also where it computes its first state.
      const seen = await fetch(`${server.base}/api/seen/first`);
      expect(await seen.json()).toEqual({
        binding: 'standalone-token',
        validated: 'standalone-token',
        level: 'info',
        createdWith: 'string',
        alarm: null,
      });
      // workerd names the variable of each value that is not set. The docs repeat this line.
      expect(server.output()).toContain(
        'secrets_store_secrets: WORKERD_SECRET_REGION is not set; "REGION" is not found',
      );
      expect(server.output()).not.toContain('WORKERD_SECRET_API_TOKEN is not set');
    });

    it('gives the values to a Durable Object that runs before any request', async () => {
      const variables = { WORKERD_SECRET_API_TOKEN: 'standalone-token' };
      const first = await start(variables);
      const created = await fetch(`${first.base}/api/seen/alarm`);
      expect(await created.json()).toMatchObject({ alarm: null });
      // Long enough for workerd to stop and start again before the alarm.
      const alarmDelay = 2000;
      const ring = await fetch(`${first.base}/api/seen/alarm?delay=${alarmDelay}`, {
        method: 'POST',
      });
      expect(await ring.json()).toEqual({ ringing: true });
      const rangAt = Date.now();
      await stop();

      // Started without a request: one would load the values on its way to the Durable Object.
      const restartedAt = Date.now();
      const restarted = await startWorkerdWithoutRequest((socket) =>
        spawnWorkerd(socket, variables),
      );
      await delay(Math.max(0, rangAt + alarmDelay + 1000 - Date.now()));

      const firstRequestAt = Date.now();
      const response = await fetch(`${restarted.base}/api/seen/alarm`);
      const seen = await response.json<{
        alarm: { binding: string; validated: string; at: number } | null;
      }>();
      expect(seen.alarm).toMatchObject({
        binding: 'standalone-token',
        validated: 'standalone-token',
      });
      // The alarm ran in the restarted workerd, ahead of the first request to it.
      expect(seen.alarm!.at).toBeGreaterThanOrEqual(restartedAt);
      expect(seen.alarm!.at).toBeLessThan(firstRequestAt);
    });

    it('answers 500 while a required value is not set, and says which', async () => {
      const server = await start({ WORKERD_SECRET_LOG_LEVEL: 'debug' });
      for (const path of ['/api/env', '/__void/ready', '/hello.txt']) {
        const response = await fetch(`${server.base}${path}`);
        expect(response.status, path).toBe(500);
        await response.text();
      }
      // At startup from workerd, then from the app for each request.
      expect(server.output()).toContain(
        'secrets_store_secrets: WORKERD_SECRET_API_TOKEN is not set; "API_TOKEN" is not found',
      );
      expect(server.output()).toContain('API_TOKEN is required but missing');
      expect(server.output()).not.toContain('WORKERD_SECRET_LOG_LEVEL is not set');
    });
  });

  describe('served by vp preview and vp dev', () => {
    /** What the shell sets on top of the `.env` file: it wins for REGION. */
    const shell = { REGION: 'osaka' };
    const local = {
      validated: { API_TOKEN: DOTENV_TOKEN, LOG_LEVEL: 'info', REGION: 'osaka', MAX_ITEMS: 10 },
      bindings: {
        API_TOKEN: DOTENV_TOKEN,
        typeOfToken: 'string',
        REGION: 'osaka',
        hasRegion: true,
        hasLogLevel: false,
      },
    };

    async function serve(
      script: 'dev' | 'preview',
      variables: Record<string, string>,
    ): Promise<StartedServer> {
      const server = await startServer(
        (port) => {
          running = spawnFixtureServer(playground.root, script, port, variables);
          return running;
        },
        script === 'dev' ? 60_000 : 30_000,
      );
      return server;
    }

    it('previews with the values of .env and the shell, under the names workerd reads', async () => {
      const server = await serve('preview', shell);
      expect(await values(server.base)).toEqual(local);
    });

    it('lets a variable that is set for workerd itself win in a preview', async () => {
      const server = await serve('preview', {
        ...shell,
        API_TOKEN: 'shell-token',
        WORKERD_SECRET_API_TOKEN: 'workerd-token',
        WORKERD_SECRET_MAX_ITEMS: '7',
      });
      expect((await values(server.base)).validated).toEqual({
        API_TOKEN: 'workerd-token',
        LOG_LEVEL: 'info',
        REGION: 'osaka',
        MAX_ITEMS: 7,
      });
    });

    it('serves the same values in dev, and expects no failed build', async () => {
      const server = await serve('dev', shell);
      expect(await values(server.base)).toEqual(local);
      // The warning would come shortly after Vite prints its URL.
      await delay(1000);
      expect(server.output()).not.toContain(`A build for target: 'workerd' will fail`);
    });

    it('warns in a preview about a required value that is set nowhere, and starts', async () => {
      rmSync(join(playground.root, '.env'));
      try {
        const server = await serve('preview', shell);
        const response = await fetch(`${server.base}/api/env`);
        expect(response.status).toBe(500);
        await response.text();
        expect(server.output()).toContain('Env validation issues:');
        expect(server.output()).toContain(
          'API_TOKEN is required but missing — add it to .env or set it in your shell',
        );
        // An optional value without a value is no issue.
        expect(server.output()).not.toContain('LOG_LEVEL is required');
      } finally {
        write(playground.root, '.env', `API_TOKEN=${DOTENV_TOKEN}\nREGION=tokyo\n`);
      }
    });
  });
});

describe('target workerd with server values that workerd cannot tell apart', () => {
  it('fails the build and names the variable that the values share', () => {
    const playground = createIsolatedPlayground(ROOT, 'playground/workerd-app');
    try {
      write(
        playground.root,
        'env.ts',
        "import { defineEnv, string } from 'void/env';\n\nexport default defineEnv({\n  API_KEY: string(),\n  api_key: string().optional(),\n});\n",
      );
      const built = build(playground.root);
      expect(built.status, built.output).not.toBe(0);
      expect(built.output).toContain(
        `env: target: 'workerd' cannot tell the server values API_KEY, api_key apart. workerd reads each of them from the environment variable WORKERD_SECRET_API_KEY.`,
      );
    } finally {
      playground.cleanup();
    }
  });
});

describe('target workerd with a secret that only the Worker config requires', () => {
  let playground: IsolatedPlayground;
  let buildLog: string;

  beforeAll(() => {
    playground = createIsolatedPlayground(ROOT, 'playground/workerd-app');
    // No env.ts, so no schema validates the env: the Worker config alone names the secret.
    write(
      playground.root,
      'void.config.ts',
      "import { defineConfig } from 'void/config';\n\nexport default defineConfig({\n  target: 'workerd',\n  worker: { compatibility_date: '2026-03-24' },\n  cloudflare: { secrets: { required: ['SIGNING_KEY'] } },\n});\n",
    );
    write(
      playground.root,
      'routes/api/key.ts',
      "import { defineHandler } from 'void';\n\nexport const GET = defineHandler((c) => {\n  const bindings: Record<string, unknown> = c.env;\n  return { key: bindings.SIGNING_KEY ?? null, typeOfKey: typeof bindings.SIGNING_KEY };\n});\n",
    );
    const built = build(playground.root);
    expect(built.status, built.output).toBe(0);
    buildLog = built.output;
  });

  afterAll(() => {
    playground?.cleanup();
  });

  it('binds the secret for workerd, and marks it as required in the build log', () => {
    const config = readJson(join(playground.root, '.void/workerd/wrangler.json'));
    expect(config.secrets_store_secrets).toEqual([
      { binding: 'SIGNING_KEY', store_id: 'local', secret_name: 'SIGNING_KEY' },
    ]);
    expect(buildLog).toContain(
      'workerd reads the server values of the app from its environment: WORKERD_SECRET_SIGNING_KEY (required)',
    );
  });

  // Run on Linux and macOS only, as the other tests that serve the build with workerd itself.
  describe.skipIf(process.platform === 'win32')('served by standalone workerd', () => {
    let running: StartedServer['child'] | undefined;

    async function start(variables: Record<string, string>): Promise<StartedServer> {
      const { default: binary } = createRequire(join(playground.root, 'package.json'))(
        'workerd',
      ) as { default: string };
      return startServer((port) => {
        running = spawnTestServer(
          binary,
          ['serve', '--experimental', '--socket-addr', `http=127.0.0.1:${port}`, '.void/workerd/'],
          { cwd: playground.root, env: { ...process.env, ...variables } },
        );
        return running;
      }, 20_000);
    }

    afterEach(async () => {
      if (running) {
        const child = running;
        running = undefined;
        await killChild(child);
      }
    });

    it('answers 500 while the secret is not set, the readiness check included, and says which', async () => {
      const server = await start({});
      // Cloudflare deploys no Worker without a secret that its config requires. Nothing stops
      // workerd, so the app must not run: its handlers would read `undefined`.
      for (const path of ['/__void/ready', '/api/key', '/hello.txt', '/__void/ready']) {
        const response = await fetch(`${server.base}${path}`);
        expect(response.status, path).toBe(500);
        await response.text();
      }
      expect(server.output()).toContain(
        'secrets_store_secrets: WORKERD_SECRET_SIGNING_KEY is not set; "SIGNING_KEY" is not found',
      );
      expect(server.output()).toContain('SIGNING_KEY is required but missing');
    });

    it('serves the app once the secret is set, and gives it the value as text', async () => {
      const server = await start({ WORKERD_SECRET_SIGNING_KEY: 'k-1' });
      const ready = await fetch(`${server.base}/__void/ready`);
      expect(ready.status).toBe(200);
      expect(await ready.json()).toEqual({ ready: true });
      const key = await fetch(`${server.base}/api/key`);
      expect(await key.json()).toEqual({ key: 'k-1', typeOfKey: 'string' });
    });
  });
});
