import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { ConfigEnv, Plugin, UserConfig, ViteDevServer } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { mergeCloudflareConfig } from '../../src/plugin-cloudflare-config.ts';
import { getHookHandler } from '../helpers/vite-hooks.ts';

vi.mock('../../src/plugin-cloudflare.ts', () => import('../helpers/cloudflare-vite-plugin.ts'));

/** The options that `voidPlugin()` passed to the Cloudflare plugin. */
type CloudflareOptions = {
  config: (resolved: Record<string, unknown>) => Record<string, unknown>;
  preview?: boolean;
  onDevConfig?: (config: Record<string, unknown>, declared: ReadonlySet<string>) => void;
};

const SERVE: ConfigEnv = { command: 'serve', mode: 'development', isPreview: false };
const PREVIEW: ConfigEnv = { command: 'serve', mode: 'production', isPreview: true };

const WORKERD_PLUGINS = [
  'void:workerd-target-guard',
  'void:workerd-target-dev-warning',
  'void:workerd-output',
  'void:workerd-preview',
];

const roots: Array<string> = [];
const savedEnv = { ...process.env };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetModules();
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) {
      delete process.env[key];
    }
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/** An app with a typed config and the given files, as `void.config.ts` sets `target`. */
function createApp(
  target: string,
  files: Record<string, string> = {},
  dependencies: Record<string, string> = {},
): string {
  const root = mkdtempSync(join(tmpdir(), 'void-workerd-wiring-'));
  roots.push(root);
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  write('package.json', JSON.stringify({ name: 'wiring-app', type: 'module', dependencies }));
  write(
    'void.config.ts',
    `export default { target: '${target}', worker: { compatibility_date: '2026-03-24' } };\n`,
  );
  write('routes/api/health.ts', "export const GET = () => ({ status: 'ok' });\n");
  for (const [path, content] of Object.entries(files)) {
    write(path, content);
  }
  return root;
}

async function loadPlugins(root: string): Promise<Array<Plugin>> {
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  const { voidPlugin } = await import('../../src/index.ts');
  return voidPlugin();
}

function cloudflareOptions(plugins: Array<Plugin>): CloudflareOptions {
  const plugin = plugins.find((candidate) => candidate.name === 'mock:cloudflare') as
    | (Omit<Plugin, 'api'> & { api: { pluginConfig: CloudflareOptions } })
    | undefined;
  if (!plugin) {
    throw new Error('Expected the mocked Cloudflare plugin.');
  }
  return plugin.api.pluginConfig;
}

function runConfigHook(plugins: Array<Plugin>, name: string, environment: ConfigEnv): void {
  const plugin = plugins.find((candidate) => candidate.name === name);
  const config = getHookHandler<(config: UserConfig, environment: ConfigEnv) => void>(
    plugin?.config,
  );
  config({}, environment);
}

/** What the dev warning prints once a stand-in dev server listens. */
function devWarnings(plugins: Array<Plugin>): Array<string> {
  const plugin = plugins.find((candidate) => candidate.name === 'void:workerd-target-dev-warning');
  vi.useFakeTimers();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const httpServer = new EventEmitter();
  const configureServer = getHookHandler(plugin?.configureServer);
  void configureServer.call(
    {} as ThisParameterType<typeof configureServer>,
    {
      config: { plugins: [] },
      httpServer,
    } as unknown as ViteDevServer,
  );
  httpServer.emit('listening');
  vi.runAllTimers();
  return log.mock.calls.map((args) => stripVTControlCharacters(args.join(' ')));
}

describe('voidPlugin() with target "workerd"', () => {
  it('serves preview with workerd instead of the Cloudflare plugin, and warns in dev', async () => {
    const plugins = await loadPlugins(createApp('workerd'));
    const names = plugins.map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining(WORKERD_PLUGINS));
    const options = cloudflareOptions(plugins);
    expect(options.preview).toBe(false);
    expect(options.onDevConfig).toBeTypeOf('function');
  });

  it('leaves the Cloudflare target as it was', async () => {
    const plugins = await loadPlugins(createApp('cloudflare'));
    const names = plugins.map(({ name }) => name);
    for (const name of WORKERD_PLUGINS) {
      expect(names).not.toContain(name);
    }
    const options = cloudflareOptions(plugins);
    expect(options.preview).toBe(true);
    expect(options.onDevConfig).toBeUndefined();
  });

  it('gives a framework app the dev warning and the workerd preview', async () => {
    const root = createApp('workerd', {}, { vinext: '^0.0.5', react: '^19.0.0' });
    const plugins = await loadPlugins(root);
    const names = plugins.map(({ name }) => name);
    expect(names).toEqual(
      expect.arrayContaining([
        'void:workerd-target-guard',
        'void:workerd-target-dev-warning',
        'void:workerd-preview',
      ]),
    );
    expect(cloudflareOptions(plugins).preview).toBe(false);
    expect(devWarnings(plugins).join('\n')).toContain(
      `framework: framework adapter mode (vinext-pages) requires target: "cloudflare".`,
    );
  });

  it("warns in dev with the build's reasons, from the app and its dev Worker config", async () => {
    const root = createApp('workerd', {
      'routes/api/notes.ts':
        "import { db } from 'void/db';\n\nexport const GET = () => db.run('select 1');\n",
      'routes/api/card.ts':
        "import { renderImage } from 'void/image';\n\nexport const GET = () => renderImage('<p>Hello</p>', { width: 600, height: 315 });\n",
    });
    const plugins = await loadPlugins(root);
    runConfigHook(plugins, 'void:env', SERVE);
    // What the Cloudflare plugin does with the callback in dev.
    const options = cloudflareOptions(plugins);
    const declared = {};
    options.onDevConfig?.(
      mergeCloudflareConfig(options.config(declared), declared),
      new Set(Object.keys(declared)),
    );

    const printed = devWarnings(plugins);
    expect(printed).toHaveLength(1);
    expect(printed[0]).toContain(`A build for target: 'workerd' will fail:`);
    expect(printed[0]).toContain(
      `• db: void/db requires target: "cloudflare". It is not available with target: 'workerd'.`,
    );
    // The Browser Run binding that Void adds for void/image is a field that workerd is not
    // given. The D1 binding that Void adds for void/db is not a reason of its own.
    expect(printed[0]).toContain(
      `• workerd: the Worker config field "browser" requires target: "cloudflare". It is not available with target: 'workerd'.`,
    );
    expect(printed[0]).not.toContain('d1_databases');
  });

  it('prints nothing in dev for an app with a cron job, a queue and a Workflow', async () => {
    const root = createApp('workerd', {
      'crons/heartbeat.ts':
        "import { defineScheduled } from 'void';\n\nexport const cron = '* * * * *';\n\nexport default defineScheduled(async () => {});\n",
      'queues/jobs.ts':
        "import { defineQueue } from 'void';\n\nexport const maxBatchTimeout = 1;\nexport const maxRetries = 2;\n\nexport default defineQueue<{ id: string }>(async () => {});\n",
      'workflows/greet.ts':
        "import { defineWorkflow } from 'void/workflows';\n\nexport default defineWorkflow({ async run() {} });\n",
    });
    const plugins = await loadPlugins(root);
    runConfigHook(plugins, 'void:env', SERVE);
    const options = cloudflareOptions(plugins);
    const devConfig = mergeCloudflareConfig(options.config({}), {});
    options.onDevConfig?.(devConfig, new Set());

    // The fields that a build writes for the three, with the keys that workerd reads.
    expect(devConfig).toMatchObject({
      triggers: { crons: ['* * * * *'] },
      queues: {
        producers: [{ queue: 'jobs', binding: 'QUEUE_JOBS' }],
        consumers: [{ queue: 'jobs', max_batch_timeout: 1, max_retries: 2 }],
      },
      workflows: [
        { name: 'wiring-app_greet', binding: 'WORKFLOW_GREET', class_name: 'GreetWorkflow' },
      ],
    });
    expect(devWarnings(plugins)).toEqual([]);
  });

  it('warns in dev about required secrets that workerd could not tell apart', async () => {
    const plugins = await loadPlugins(createApp('workerd'));
    runConfigHook(plugins, 'void:env', SERVE);
    const options = cloudflareOptions(plugins);
    // What the app's own Cloudflare config declares.
    const declared = { secrets: { required: ['TOKEN', 'token'] } };
    options.onDevConfig?.(
      mergeCloudflareConfig(options.config(declared), declared),
      new Set(Object.keys(declared)),
    );

    const printed = devWarnings(plugins);
    expect(printed).toHaveLength(1);
    expect(printed[0]).toContain(
      `• env: target: 'workerd' cannot tell the server values TOKEN, token apart. workerd reads each of them from the environment variable WORKERD_SECRET_TOKEN.`,
    );
    // The field itself is one that a build converts.
    expect(printed[0]).not.toContain('Worker config field');
  });

  it('prints nothing in dev for an app whose config requires a secret', async () => {
    const plugins = await loadPlugins(createApp('workerd'));
    runConfigHook(plugins, 'void:env', SERVE);
    const options = cloudflareOptions(plugins);
    const declared = { secrets: { required: ['API_TOKEN'] } };
    options.onDevConfig?.(
      mergeCloudflareConfig(options.config(declared), declared),
      new Set(Object.keys(declared)),
    );
    expect(devWarnings(plugins)).toEqual([]);
  });

  it('prints nothing in dev for an app that the build accepts', async () => {
    const plugins = await loadPlugins(createApp('workerd'));
    runConfigHook(plugins, 'void:env', SERVE);
    const options = cloudflareOptions(plugins);
    options.onDevConfig?.(mergeCloudflareConfig(options.config({}), {}), new Set());
    expect(devWarnings(plugins)).toEqual([]);
  });

  it.each([
    ['workerd', false],
    ['cloudflare', true],
  ])(
    'with target %s, a preview restores the Cloudflare deploy pointer and .env values: %s',
    async (target, cloudflarePreview) => {
      const root = createApp(target, {
        '.void/preview-deploy-config.json': JSON.stringify({ configPath: '../../dist/ssr' }),
        '.env': 'VOID_WIRING_PREVIEW_VALUE=from-dotenv\n',
      });
      const plugins = await loadPlugins(root);
      runConfigHook(plugins, 'void:remove-implicit-cloudflare-deploy-pointer', PREVIEW);
      runConfigHook(plugins, 'void:env', PREVIEW);
      expect(existsSync(join(root, '.wrangler/deploy/config.json'))).toBe(cloudflarePreview);
      expect(process.env.VOID_WIRING_PREVIEW_VALUE).toBe(
        cloudflarePreview ? 'from-dotenv' : undefined,
      );
    },
  );
});
