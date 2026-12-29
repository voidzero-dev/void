import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { ConfigEnv, Plugin, UserConfig, ViteDevServer } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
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

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetModules();
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) {
      delete process.env[key];
    }
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** An app with a typed config and the given files, as `void.config.ts` sets `target`. */
async function createApp(
  target: string,
  files: Record<string, string> = {},
  dependencies: Record<string, string> = {},
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-workerd-wiring-'));
  roots.push(root);
  const write = async (path: string, content: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  };
  await write('package.json', JSON.stringify({ name: 'wiring-app', type: 'module', dependencies }));
  await write(
    'void.config.ts',
    `export default { target: '${target}', worker: { compatibility_date: '2026-03-24' } };\n`,
  );
  await write('routes/api/health.ts', "export const GET = () => ({ status: 'ok' });\n");
  // After the files above, which `files` can replace.
  await Promise.all(Object.entries(files).map(([path, content]) => write(path, content)));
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
function runGuard(
  plugins: Array<Plugin>,
  resolved: ReturnType<typeof resolvedConfig> = resolvedConfig(process.cwd()),
): void {
  const plugin = plugins.find(({ name }) => name === 'void:workerd-target-guard');
  getHookHandler<(config: unknown) => void>(
    plugin?.configResolved as ((config: unknown) => void) | undefined,
  )(resolved);
}

/**
 * Starts the build of the environment `name` as Vite does: the guard reads the root of the Vite
 * config and the build options of the environment, where `output` is
 * `build.rolldownOptions.output`.
 */
function startBuild(
  plugins: Array<Plugin>,
  name: string,
  root: string,
  build: { outDir: string; output?: unknown },
): void {
  const plugin = plugins.find((candidate) => candidate.name === 'void:workerd-target-guard');
  const buildStart = getHookHandler(plugin?.buildStart);
  const config = {
    root,
    build: { outDir: build.outDir, rolldownOptions: { output: build.output } },
  };
  void buildStart.call(
    { environment: { name, config } } as unknown as ThisParameterType<typeof buildStart>,
    {} as Parameters<typeof buildStart>[0],
  );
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
    const plugins = await loadPlugins(await createApp('workerd'));
    const names = plugins.map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining(WORKERD_PLUGINS));
    const options = cloudflareOptions(plugins);
    expect(options.preview).toBe(false);
    expect(options.onDevConfig).toBeTypeOf('function');
    expect(options.onOutputDirectories).toBeTypeOf('function');
  });

  it('leaves the Cloudflare target as it was', async () => {
    const plugins = await loadPlugins(await createApp('cloudflare'));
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
    const root = await createApp('workerd', {}, { vinext: '^0.0.5', react: '^19.0.0' });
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

  // Void generates no Worker entry for such an app, and gives it few of its plugins.
  it('refuses an app that keeps its own Worker entrypoint, in a build and in dev', async () => {
    const root = await createApp('workerd', {
      'void.config.ts':
        "export default { target: 'workerd', cloudflare: { main: 'src/worker.ts' } };\n",
      'src/worker.ts': "export default { fetch: () => new Response('mine') };\n",
    });
    await rm(join(root, 'routes'), { recursive: true });
    const plugins = await loadPlugins(root);
    const reason = `worker: a Worker entrypoint of your own (cloudflare.main) requires target: "cloudflare". It is not available with target: 'workerd'.`;
    expect(() => runGuard(plugins)).toThrow(reason);
    expect(devWarnings(plugins).join('\n')).toContain(`• ${reason}`);
    expect(plugins.map(({ name }) => name)).toContain('void:workerd-preview');
    expect(cloudflareOptions(plugins).preview).toBe(false);
  });

  it('refuses an app with named Worker exports', async () => {
    const root = await createApp('workerd', {
      'worker.exports.ts': 'export class Greeting {}\n',
    });
    const plugins = await loadPlugins(root);
    const reason = `worker: named Worker exports (worker.exports.ts) require target: "cloudflare". They are not available with target: 'workerd'.`;
    expect(() => runGuard(plugins)).toThrow(reason);
    expect(devWarnings(plugins).join('\n')).toContain(`• ${reason}`);
  });

  // Nothing connects two apps on workerd, and the build adds no Worker config field for them.
  it('refuses an app that calls another app and takes its calls, in a build and in dev', async () => {
    const root = await createApp('workerd', {
      'void.config.ts':
        "export default { target: 'workerd', apps: { inbox: { project: 'inbox-prod' } }, callers: { dashboard: 'dashboard-prod' } };\n",
    });
    const plugins = await loadPlugins(root);
    const reason = `apps: calls between apps (apps and callers) require target: "cloudflare". They are not available with target: 'workerd'.`;
    expect(() => runGuard(plugins)).toThrow(reason);
    expect(devWarnings(plugins).join('\n')).toContain(`• ${reason}`);
  });

  it('accepts apps and callers without a project, which do nothing on Cloudflare either', async () => {
    const root = await createApp('workerd', {
      'void.config.ts':
        "export default { target: 'workerd', apps: { inbox: { project: undefined } }, callers: { dashboard: undefined } };\n",
    });
    const plugins = await loadPlugins(root);
    expect(() => runGuard(plugins)).not.toThrow();
    expect(devWarnings(plugins)).toEqual([]);
  });

  it("warns in dev with the build's reasons, from the app and its dev Worker config", async () => {
    const root = await createApp('workerd', {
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
      const plugins = await loadPlugins(await createApp('workerd', files));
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
        const root = await createApp('workerd', files);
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

    /** The error for the directory that the option `setting` below `build` names. */
    const refusal = (environment: string, directory: string, setting = 'outDir') =>
      `output: The output directory of the "${environment}" environment ("${directory}") overlaps the workerd build or its persistent data directory. Set another directory as build.${setting} or environments.${environment}.build.${setting} in the Vite config.`;
    const message = refusal('void_worker', '.void/workerd/worker');

    it('fails a build before anything is written', async () => {
      const root = await createApp('workerd');
      const plugins = await withOutputDirectories(root, BUILD, {
        void_worker: '.void/workerd/worker',
        client: 'dist/client',
      });
      // The guard runs when the config is resolved: no environment has been built by then.
      expect(() => runGuard(plugins, resolvedConfig(root))).toThrow(new Error(message));
    });

    it('builds an app whose output directories are apart from .void/workerd/', async () => {
      const root = await createApp('workerd');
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
      const root = await createApp('workerd');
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
        refusal(environment, directory, 'rolldownOptions.output.dir');

      it('fails a build before anything is written', async () => {
        const root = await createApp('workerd');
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

      it('leaves an environment that the Cloudflare build does not build until its build starts', async () => {
        const root = await createApp('workerd');
        const plugins = await withOutputDirectories(root, BUILD, directories);
        // No build of a Void app builds `ssr`, unless the app does.
        expect(() =>
          runGuard(plugins, resolvedConfig(root, { ssr: { dir: '.void/workerd' } })),
        ).not.toThrow();
        expect(() =>
          startBuild(plugins, 'ssr', root, { outDir: 'dist', output: { dir: '.void/workerd' } }),
        ).toThrow(new Error(rolldownMessage('ssr', '.void/workerd')));
      });

      it('warns in dev that the build will fail', async () => {
        const root = await createApp('workerd');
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

    // Vite builds an environment that the Cloudflare build does not know only when the app or
    // one of its plugins does (`builder.buildApp`), and writes it to its own `build.outDir`. No
    // config tells whether that happens, so the guard checks when the build of it starts.
    describe('of an environment that the app builds itself', () => {
      const directories = { void_worker: 'dist/ssr', client: 'dist/client' };

      it('fails the build of the environment when it starts, before Vite empties anything', async () => {
        const root = await createApp('workerd');
        const plugins = await withOutputDirectories(root, BUILD, directories);
        // The config that Vite resolved names the directory, and the guard lets it pass.
        expect(() => runGuard(plugins, resolvedConfig(root))).not.toThrow();
        expect(() =>
          startBuild(plugins, 'extra', root, { outDir: '.void/workerd/.cloudflare' }),
        ).toThrow(new Error(refusal('extra', '.void/workerd/.cloudflare')));
        expect(() =>
          startBuild(plugins, 'extra', root, {
            outDir: 'dist/extra',
            output: [{ format: 'es' }, { dir: join(root, '.void/workerd/worker') }],
          }),
        ).toThrow(
          new Error(refusal('extra', '.void/workerd/worker', 'rolldownOptions.output.dir')),
        );
        // A directory that holds the output: Vite would empty all of it.
        expect(() => startBuild(plugins, 'extra', root, { outDir: '.void' })).toThrow(
          new Error(refusal('extra', '.void')),
        );
      });

      it('starts the build of an environment that Vite writes elsewhere', async () => {
        const root = await createApp('workerd');
        const plugins = await withOutputDirectories(root, BUILD, directories);
        for (const [name, build] of [
          ['extra', { outDir: 'dist/extra' }],
          ['extra', { outDir: '.void/workerd', output: { dir: 'dist/extra' } }],
          // Where the Cloudflare plugin has Vite write the environments that it builds.
          ['client', { outDir: '.cloudflare/output/v1/workers/default/assets' }],
          ['void_worker', { outDir: '.cloudflare/output/v1/workers/default/bundle' }],
        ] as const) {
          expect(() => startBuild(plugins, name, root, build), JSON.stringify(build)).not.toThrow();
        }
      });
    });
  });

  it('prints nothing in dev for an app with a cron job, a queue and a Workflow', async () => {
    const root = await createApp('workerd', {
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
    const plugins = await loadPlugins(await createApp('workerd'));
    runConfigHook(plugins, 'void:env', SERVE);
    // What the app's own Cloudflare config declares.
    reportDevConfig(plugins, { secrets: { required: ['TOKEN', 'token'] } });

    const printed = devWarnings(plugins);
    expect(printed).toHaveLength(1);
    expect(printed[0]).toContain(
      `• env: target: 'workerd' cannot tell the server values TOKEN, token apart. workerd reads each of them from the environment variable TOKEN.`,
    );
    // The field itself is one that a build converts.
    expect(printed[0]).not.toContain('Worker config field');
  });

  it('prints nothing in dev for an app whose config requires a secret', async () => {
    const plugins = await loadPlugins(await createApp('workerd'));
    runConfigHook(plugins, 'void:env', SERVE);
    reportDevConfig(plugins, { secrets: { required: ['API_TOKEN'] } });
    expect(devWarnings(plugins)).toEqual([]);
  });

  it('prints nothing in dev for an app that the build accepts', async () => {
    const plugins = await loadPlugins(await createApp('workerd'));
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
      const root = await createApp(target, {
        '.void/preview-deploy-config.json': JSON.stringify({ configPath: '../../dist/ssr' }),
        '.env': 'VOID_WIRING_PREVIEW_VALUE=from-dotenv\n',
      });
      const plugins = await loadPlugins(root);
      runConfigHook(plugins, 'void:remove-implicit-cloudflare-deploy-pointer', PREVIEW);
      runConfigHook(plugins, 'void:env', PREVIEW);
      expect(await pathExists(join(root, '.wrangler/deploy/config.json'))).toBe(cloudflarePreview);
      expect(process.env.VOID_WIRING_PREVIEW_VALUE).toBe(
        cloudflarePreview ? 'from-dotenv' : undefined,
      );
    },
  );
});
