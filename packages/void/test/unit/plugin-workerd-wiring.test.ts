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
  onDevConfig?: (config: Record<string, unknown>, declared: Record<string, unknown>) => void;
  onOutputDirectories?: (directories: ReadonlyMap<string, string>) => void;
};

const SERVE: ConfigEnv = { command: 'serve', mode: 'development', isPreview: false };
const BUILD: ConfigEnv = { command: 'build', mode: 'production' };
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

/** Runs the guard of a build as Vite does once it resolved the config. */
function runGuard(plugins: Array<Plugin>): void {
  const plugin = plugins.find(({ name }) => name === 'void:workerd-target-guard');
  getHookHandler<(config: unknown) => void>(
    plugin?.configResolved as ((config: unknown) => void) | undefined,
  )({});
}

/**
 * What the Cloudflare plugin does with the callback in dev: it reports the Worker config of the
 * dev server, and a copy of the app's own config `declared` from before Void changed it.
 */
function reportDevConfig(
  plugins: Array<Plugin>,
  declared: Record<string, unknown> = {},
): Record<string, unknown> {
  const options = cloudflareOptions(plugins);
  const own = structuredClone(declared);
  const devConfig = mergeCloudflareConfig(options.config(declared), declared);
  options.onDevConfig?.(devConfig, own);
  return devConfig;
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
    { config: { plugins: [] }, httpServer } as unknown as ViteDevServer,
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
    expect(options.onOutputDirectories).toBeTypeOf('function');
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
    expect(options.onOutputDirectories).toBeUndefined();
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
    reportDevConfig(plugins);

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

  // The dev server reads the routes of the dev environment, and a build those of production.
  describe('with routes for one environment only', () => {
    const mail =
      "import { sendEmail } from 'void/email';\n\nexport const POST = () => sendEmail({ to: 'a@example.com', subject: 's', text: 't' });\n";
    const card =
      "import { renderImage } from 'void/image';\n\nexport const GET = () => renderImage('<p>Hello</p>', { width: 600, height: 315 });\n";

    /**
     * The dev warning of an app with `files`, after the dev server took its Worker config.
     * `declared` is the app's own Cloudflare config.
     */
    async function devWarningsOf(
      files: Record<string, string>,
      declared: Record<string, unknown> = {},
    ): Promise<Array<string>> {
      const plugins = await loadPlugins(createApp('workerd', files));
      runConfigHook(plugins, 'void:env', SERVE);
      reportDevConfig(plugins, declared);
      return devWarnings(plugins);
    }

    it('prints nothing in dev for what only the dev server reads, which a build leaves out', async () => {
      expect(
        await devWarningsOf({ 'routes/api/mail.dev.ts': mail, 'routes/api/card.dev.ts': card }),
      ).toEqual([]);
    });

    it('warns in dev about what only a build reads', async () => {
      const printed = await devWarningsOf({
        'routes/api/mail.prod.ts': mail,
        'routes/api/card.prod.ts': card,
      });
      expect(printed).toHaveLength(1);
      expect(printed[0]).toContain(
        `• email: void/email requires target: "cloudflare". It is not available with target: 'workerd'.`,
      );
      // The dev server has no Browser Run binding here: no file that it reads asks for one.
      expect(printed[0]).toContain(
        `• workerd: the Worker config field "browser" requires target: "cloudflare". It is not available with target: 'workerd'.`,
      );
    });

    it('fails a build for what a build reads, and not for what only the dev server reads', async () => {
      const guard = async (files: Record<string, string>) => {
        const root = createApp('workerd', files);
        const plugins = await loadPlugins(root);
        runConfigHook(plugins, 'void:env', BUILD);
        return () => runGuard(plugins);
      };
      expect(await guard({ 'routes/api/mail.dev.ts': mail })).not.toThrow();
      expect(await guard({ 'routes/api/mail.prod.ts': mail })).toThrow(
        `email: void/email requires target: "cloudflare". It is not available with target: 'workerd'.`,
      );
    });

    it('warns in dev about a send binding of the app that the dev server takes out for its own files', async () => {
      // The binding that Void reserves, as `void deploy` writes it. The dev server removes it
      // while a file that it reads uses void/email, and a build keeps it.
      const sendEmail = { send_email: [{ name: 'SEND_EMAIL' }] };
      const printed = await devWarningsOf({ 'routes/api/mail.dev.ts': mail }, sendEmail);
      expect(printed).toHaveLength(1);
      expect(printed[0]).toContain(
        `• workerd: the Worker config field "send_email" requires target: "cloudflare". It is not available with target: 'workerd'.`,
      );
      // No file of a build uses void/email.
      expect(printed[0]).not.toContain('email: void/email');
    });
  });

  describe('with an output directory that the build of the target would overwrite', () => {
    /** The plugins of an app, after the Cloudflare plugin reported where a build writes. */
    async function withOutputDirectories(
      root: string,
      environment: ConfigEnv,
      directories: Record<string, string>,
    ): Promise<Array<Plugin>> {
      const plugins = await loadPlugins(root);
      runConfigHook(plugins, 'void:env', environment);
      cloudflareOptions(plugins).onOutputDirectories?.(
        new Map(Object.entries(directories).map(([name, path]) => [name, join(root, path)])),
      );
      return plugins;
    }

    const message = `output: target: 'workerd' keeps its build and the data of the app in .void/workerd/. The output directory of the "void_worker" environment (".void/workerd/worker") must neither hold that directory nor lie in it. Set another directory as build.outDir or environments.void_worker.build.outDir in the Vite config.`;

    it('fails a build before anything is written', async () => {
      const root = createApp('workerd');
      const plugins = await withOutputDirectories(root, BUILD, {
        void_worker: '.void/workerd/worker',
        client: 'dist/client',
      });
      // The guard runs when the config is resolved: no environment has been built by then.
      expect(() => runGuard(plugins)).toThrow(new Error(message));
    });

    it('builds an app whose output directories are apart from .void/workerd/', async () => {
      const root = createApp('workerd');
      const plugins = await withOutputDirectories(root, BUILD, {
        void_worker: 'dist/ssr',
        client: 'build/client',
      });
      expect(() => runGuard(plugins)).not.toThrow();
    });

    it('warns in dev that the build will fail', async () => {
      const root = createApp('workerd');
      const plugins = await withOutputDirectories(root, SERVE, {
        void_worker: '.void/workerd/worker',
        client: 'dist/client',
      });
      reportDevConfig(plugins);
      const printed = devWarnings(plugins);
      expect(printed).toHaveLength(1);
      expect(printed[0]).toContain(`• ${message}`);
    });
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
    const devConfig = reportDevConfig(plugins);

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
    // What the app's own Cloudflare config declares.
    reportDevConfig(plugins, { secrets: { required: ['TOKEN', 'token'] } });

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
    reportDevConfig(plugins, { secrets: { required: ['API_TOKEN'] } });
    expect(devWarnings(plugins)).toEqual([]);
  });

  it('prints nothing in dev for an app that the build accepts', async () => {
    const plugins = await loadPlugins(createApp('workerd'));
    runConfigHook(plugins, 'void:env', SERVE);
    reportDevConfig(plugins);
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
