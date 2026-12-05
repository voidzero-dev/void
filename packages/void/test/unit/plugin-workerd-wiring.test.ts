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

/**
 * What the plugins read of the config that Vite resolved for an app at `root`: `outputs` are the
 * output options of the build of each environment (`build.rolldownOptions.output`).
 */
function resolvedConfig(root: string, outputs: Record<string, unknown> = {}) {
  return {
    root,
    plugins: [],
    environments: Object.fromEntries(
      ['client', 'void_worker', 'ssr'].map((name) => [
        name,
        { build: { outDir: `dist/${name}`, rolldownOptions: { output: outputs[name] } } },
      ]),
    ),
  };
}

/** Runs the guard of a build as Vite does once it resolved the config. */
function runGuard(plugins: Array<Plugin>, resolved: ReturnType<typeof resolvedConfig>): void {
  const plugin = plugins.find(({ name }) => name === 'void:workerd-target-guard');
  getHookHandler<(config: unknown) => void>(
    plugin?.configResolved as ((config: unknown) => void) | undefined,
  )(resolved);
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

/** What the dev warning prints once a stand-in dev server with the config `resolved` listens. */
function devWarnings(
  plugins: Array<Plugin>,
  resolved: ReturnType<typeof resolvedConfig> = resolvedConfig(process.cwd()),
): Array<string> {
  const plugin = plugins.find((candidate) => candidate.name === 'void:workerd-target-dev-warning');
  vi.useFakeTimers();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const httpServer = new EventEmitter();
  const configureServer = getHookHandler(plugin?.configureServer);
  void configureServer.call(
    {} as ThisParameterType<typeof configureServer>,
    { config: resolved, httpServer } as unknown as ViteDevServer,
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
        return () => runGuard(plugins, resolvedConfig(root));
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

    // Void adds the `STORAGE` bucket and the `KV` namespace for the files that use them, with
    // the identifiers `default` and `local`. A build fails when a binding of the app's own
    // config shares one of them: workerd would give each binding data of its own.
    describe('and a binding of the app for the bucket and the namespace that Void adds', () => {
      const files =
        "import { storage } from 'void/storage';\n\nexport const GET = () => storage.list();\n";
      const cache = "import { kv } from 'void/kv';\n\nexport const GET = () => kv.list();\n";
      const declared = {
        r2_buckets: [{ binding: 'ARCHIVE', bucket_name: 'default' }],
        kv_namespaces: [{ binding: 'CACHE', id: 'local' }],
      };
      const shared = [
        `• storage: target: 'workerd' cannot give the bindings "STORAGE" and "ARCHIVE" the one R2 bucket that they share ("default").`,
        `• kv: target: 'workerd' cannot give the bindings "KV" and "CACHE" the one KV namespace that they share ("local").`,
      ];

      it('warns in dev when only a build reads the files, whose bindings the dev server lacks', async () => {
        const printed = await devWarningsOf(
          { 'routes/api/files.prod.ts': files, 'routes/api/cache.prod.ts': cache },
          declared,
        );
        expect(printed).toHaveLength(1);
        for (const problem of shared) {
          expect(printed[0]).toContain(problem);
        }
      });

      it('prints nothing in dev when only the dev server reads the files', async () => {
        expect(
          await devWarningsOf(
            { 'routes/api/files.dev.ts': files, 'routes/api/cache.dev.ts': cache },
            declared,
          ),
        ).toEqual([]);
      });

      it('warns in dev when both read the files', async () => {
        const printed = await devWarningsOf(
          { 'routes/api/files.ts': files, 'routes/api/cache.ts': cache },
          declared,
        );
        expect(printed).toHaveLength(1);
        for (const problem of shared) {
          expect(printed[0]).toContain(problem);
        }
      });

      it('prints nothing in dev when the app binds the two under the names that Void uses', async () => {
        expect(
          await devWarningsOf(
            { 'routes/api/files.prod.ts': files, 'routes/api/cache.prod.ts': cache },
            {
              r2_buckets: [{ binding: 'STORAGE', bucket_name: 'default' }],
              kv_namespaces: [{ binding: 'KV', id: 'local' }],
            },
          ),
        ).toEqual([]);
      });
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
      expect(() => runGuard(plugins, resolvedConfig(root))).toThrow(new Error(message));
    });

    it('builds an app whose output directories are apart from .void/workerd/', async () => {
      const root = createApp('workerd');
      const plugins = await withOutputDirectories(root, BUILD, {
        void_worker: 'dist/ssr',
        client: 'build/client',
      });
      expect(() =>
        runGuard(
          plugins,
          resolvedConfig(root, { client: { dir: 'build/assets' }, void_worker: [{ dir: 'out' }] }),
        ),
      ).not.toThrow();
    });

    it('warns in dev that the build will fail', async () => {
      const root = createApp('workerd');
      const plugins = await withOutputDirectories(root, SERVE, {
        void_worker: '.void/workerd/worker',
        client: 'dist/client',
      });
      reportDevConfig(plugins);
      const printed = devWarnings(plugins, resolvedConfig(root));
      expect(printed).toHaveLength(1);
      expect(printed[0]).toContain(`• ${message}`);
    });

    // Vite writes the build of an environment to the `dir` of its output options in place of
    // `build.outDir`, and empties that directory first.
    describe('named by build.rolldownOptions.output.dir', () => {
      const directories = { void_worker: 'dist/ssr', client: 'dist/client' };
      const rolldownMessage = (environment: string, directory: string) =>
        `output: target: 'workerd' keeps its build and the data of the app in .void/workerd/. The output directory of the "${environment}" environment ("${directory}") must neither hold that directory nor lie in it. Set another directory as build.rolldownOptions.output.dir or environments.${environment}.build.rolldownOptions.output.dir in the Vite config.`;

      it('fails a build before anything is written', async () => {
        const root = createApp('workerd');
        const plugins = await withOutputDirectories(root, BUILD, directories);
        expect(() =>
          runGuard(plugins, resolvedConfig(root, { client: { dir: '.void/workerd' } })),
        ).toThrow(new Error(rolldownMessage('client', '.void/workerd')));
        expect(() =>
          runGuard(
            plugins,
            resolvedConfig(root, {
              void_worker: [{ dir: 'out' }, { dir: join(root, '.void/workerd/worker') }],
            }),
          ),
        ).toThrow(new Error(rolldownMessage('void_worker', '.void/workerd/worker')));
      });

      it('leaves an environment that a build of a Void app does not build', async () => {
        const root = createApp('workerd');
        const plugins = await withOutputDirectories(root, BUILD, directories);
        expect(() =>
          runGuard(plugins, resolvedConfig(root, { ssr: { dir: '.void/workerd' } })),
        ).not.toThrow();
      });

      it('warns in dev that the build will fail', async () => {
        const root = createApp('workerd');
        const plugins = await withOutputDirectories(root, SERVE, directories);
        reportDevConfig(plugins);
        const printed = devWarnings(
          plugins,
          resolvedConfig(root, { client: { dir: '.void/workerd' } }),
        );
        expect(printed).toHaveLength(1);
        expect(printed[0]).toContain(`• ${rolldownMessage('client', '.void/workerd')}`);
      });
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
