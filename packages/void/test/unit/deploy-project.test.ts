import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toSlash } from 'pathslash';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { resolveDistDir, resolveWorkerDirName } from '../../src/cli/build-output-dir.ts';
import type { PlatformClient, ProjectResponse } from '../../src/cli/client.ts';
import {
  ensurePreviouslyDeployedLiveBindingConfig,
  generateDeployWrapperIfNeeded,
  resolveDeployLiveBindingConfig,
  resolveDeployWorkerMain,
  resolveDeployWranglerCompat,
  resolveFullDeployBuildCommand,
  resolveStaticDeployPreset,
  resolveStaticBuildCommand,
  toManifestSchedulesAndQueues,
} from '../../src/cli/deploy-helpers.ts';
import {
  formatProjectCommand,
  resolveProjectCommand,
  FRAMEWORK_PRESETS,
} from '../../src/cli/preset.ts';
import {
  getRequestedProjectSlug,
  inferDefaultSlug,
  resolveProjectBySlug,
} from '../../src/cli/resolve-project.ts';

const tempDirs: Array<string> = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('getRequestedProjectSlug', () => {
  afterEach(() => {
    delete process.env.VOID_PROJECT;
  });

  it('prefers CLI project slug over env var', () => {
    process.env.VOID_PROJECT = 'from-env';
    expect(getRequestedProjectSlug({ projectSlug: 'from-cli' })).toBe('from-cli');
  });

  it('uses env var when CLI slug is missing', () => {
    process.env.VOID_PROJECT = 'from-env';
    expect(getRequestedProjectSlug()).toBe('from-env');
  });

  it('returns null when no override exists', () => {
    expect(getRequestedProjectSlug()).toBeNull();
  });
});

describe('resolveProjectBySlug', () => {
  it('returns project config for a matching slug', () => {
    const config = resolveProjectBySlug(
      [
        {
          id: 'proj_1',
          user_id: 'user_1',
          slug: 'my-app',
          type: 'worker',
          created_at: '2026-02-15T00:00:00.000Z',
          custom_domain: null,
          role: 'owner',
        },
      ],
      'my-app',
    );

    expect(config).toEqual({
      projectId: 'proj_1',
      slug: 'my-app',
    });
  });

  it('returns null when slug does not match any project', () => {
    const projects = [
      { id: 'proj_1', slug: 'app-one' },
      { id: 'proj_2', slug: 'app-two' },
    ] as Array<ProjectResponse>;
    expect(resolveProjectBySlug(projects, 'missing')).toBeNull();
  });
});

describe('inferDefaultSlug', () => {
  it('derives slug from a scoped package name', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@acme/my-app' }));

    expect(inferDefaultSlug(root)).toBe('my-app');
  });

  it('uses fallback values when package name is missing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    await writeFile(join(root, 'package.json'), JSON.stringify({}));

    expect(inferDefaultSlug(root)).toBe('my-app');
  });
});

describe('resolveDistDir', () => {
  it('returns dist/ for non-framework deploys', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    await mkdir(join(root, 'dist'), { recursive: true });

    expect(resolveDistDir(root)).toBe(toSlash(join(root, 'dist')));
  });

  it('returns dist/ for tanstack-start preset', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    await mkdir(join(root, 'dist'), { recursive: true });

    expect(resolveDistDir(root, FRAMEWORK_PRESETS['tanstack-start'])).toBe(
      toSlash(join(root, 'dist')),
    );
  });

  it('returns build/ for react-router preset', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    await mkdir(join(root, 'build'), { recursive: true });

    expect(resolveDistDir(root, FRAMEWORK_PRESETS['react-router'])).toBe(
      toSlash(join(root, 'build')),
    );
  });

  it('throws with framework-specific message when build dir missing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);

    expect(() => resolveDistDir(root, FRAMEWORK_PRESETS['react-router'])).toThrow(
      "deploy: Build output directory 'build' not found",
    );
  });

  it('uses the resolved build command in framework error messages', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);

    expect(() => resolveDistDir(root, FRAMEWORK_PRESETS.sveltekit, 'vp build')).toThrow(
      "Run 'vp build' first.",
    );
  });
});

describe('resolveDeployWranglerCompat', () => {
  it('does not pin compatibility_date for non-Cloudflare targets', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);

    expect(resolveDeployWranglerCompat(root, { target: 'node' }, join(root, 'dist', 'ssr'))).toBe(
      undefined,
    );
    expect(await pathExists(join(root, 'void.json'))).toBe(false);
  });

  it('upgrades auth deploy manifests to nodejs_compat even when root wrangler flags win', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    await writeFile(
      join(root, 'wrangler.jsonc'),
      JSON.stringify({
        compatibility_date: '2026-04-01',
        compatibility_flags: ['custom_flag', 'nodejs_als'],
      }),
    );
    const buildDir = join(root, 'dist', 'ssr');
    await mkdir(buildDir, { recursive: true });
    await writeFile(
      join(buildDir, 'wrangler.json'),
      JSON.stringify({
        compatibility_date: '2026-04-01',
        compatibility_flags: ['nodejs_compat'],
      }),
    );

    expect(
      resolveDeployWranglerCompat(root, { auth: { providers: ['email'] } }, buildDir, {
        authEnabled: true,
      }),
    ).toEqual({
      compatibilityDate: '2026-04-01',
      compatibilityFlags: ['custom_flag', 'nodejs_compat'],
    });
  });
});

describe('resolveDeployWorkerMain', () => {
  it('uses the build output wrangler main for non-framework Void deploys', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    const buildDir = join(root, 'dist', 'ssr');
    await mkdir(buildDir, { recursive: true });
    await writeFile(
      join(buildDir, 'wrangler.json'),
      JSON.stringify({
        main: 'index.mjs',
      }),
    );

    expect(resolveDeployWorkerMain({}, buildDir)).toBe('index.mjs');
  });

  it('does not set a Workers main module for non-Cloudflare deploy targets', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    const buildDir = join(root, 'dist', 'ssr');
    await mkdir(buildDir, { recursive: true });
    await writeFile(
      join(buildDir, 'wrangler.json'),
      JSON.stringify({
        main: 'index.mjs',
      }),
    );

    expect(resolveDeployWorkerMain({ target: 'node' }, buildDir)).toBeUndefined();
  });
});

describe('ensurePreviouslyDeployedLiveBindingConfig', () => {
  it('restores the active deployment live binding into wrangler config', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    const client = {
      async listDeployments() {
        return {
          activeDeploymentId: 'dpl_live',
          deployments: [
            {
              id: 'dpl_live',
              status: 'live',
              source: null,
              commit: null,
              manifest: JSON.stringify({
                version: 3,
                bindings: {},
                live: {
                  bindingName: 'VOID_LIVE_a1b2c3d4',
                  className: 'VoidLiveStreamDurableObject_a1b2c3d4',
                  storage: 'sqlite',
                  classes: ['VoidLiveStreamDurableObject_a1b2c3d4'],
                },
              }),
              error_message: null,
              retained: true,
              applied_migrations: null,
              created_at: '2026-05-12T00:00:00.000Z',
              deployed_at: '2026-05-12T00:00:00.000Z',
            },
          ],
        };
      },
    } as unknown as PlatformClient;

    await expect(ensurePreviouslyDeployedLiveBindingConfig(root, client, 'proj_1')).resolves.toBe(
      true,
    );

    const wrangler = JSON.parse(await readFile(join(root, 'wrangler.jsonc'), 'utf8'));
    expect(wrangler.durable_objects.bindings).toContainEqual({
      name: 'VOID_LIVE_a1b2c3d4',
      class_name: 'VoidLiveStreamDurableObject_a1b2c3d4',
    });
    expect(wrangler.migrations).toContainEqual({
      tag: 'live-v1',
      new_sqlite_classes: ['VoidLiveStreamDurableObject_a1b2c3d4'],
    });
  });
});

describe('resolveDeployLiveBindingConfig', () => {
  const noLiveResources = { allWebsockets: [], durableObjects: [], workflows: [] };
  it('does not restore or activate live bindings when current source no longer needs live', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    await writeFile(
      join(root, 'wrangler.jsonc'),
      JSON.stringify({
        durable_objects: {
          bindings: [
            {
              name: 'VOID_LIVE_a1b2c3d4',
              class_name: 'VoidLiveStreamDurableObject_a1b2c3d4',
            },
          ],
        },
      }),
    );
    const client = {
      async listDeployments() {
        throw new Error('listDeployments should not be called');
      },
    } as unknown as PlatformClient;

    await expect(
      resolveDeployLiveBindingConfig(root, client, 'proj_1', {
        isFrameworkMode: false,
        analysis: { ...noLiveResources, bindings: { needsLive: false } },
      }),
    ).resolves.toBeUndefined();

    const wrangler = JSON.parse(await readFile(join(root, 'wrangler.jsonc'), 'utf8'));
    expect(wrangler.migrations).toBeUndefined();
  });

  it('restores the active deployment live binding only when current source still needs live', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    const client = {
      async listDeployments() {
        return {
          activeDeploymentId: 'dpl_live',
          deployments: [
            {
              id: 'dpl_live',
              status: 'live',
              source: null,
              commit: null,
              manifest: JSON.stringify({
                version: 3,
                bindings: {},
                live: {
                  bindingName: 'VOID_LIVE_a1b2c3d4',
                  className: 'VoidLiveStreamDurableObject_a1b2c3d4',
                },
              }),
              error_message: null,
              retained: true,
              applied_migrations: null,
              created_at: '2026-05-12T00:00:00.000Z',
              deployed_at: '2026-05-12T00:00:00.000Z',
            },
          ],
        };
      },
    } as unknown as PlatformClient;

    await expect(
      resolveDeployLiveBindingConfig(root, client, 'proj_1', {
        isFrameworkMode: false,
        analysis: { ...noLiveResources, bindings: { needsLive: true } },
      }),
    ).resolves.toEqual({
      bindingName: 'VOID_LIVE_a1b2c3d4',
      className: 'VoidLiveStreamDurableObject_a1b2c3d4',
    });
  });
});

describe('resolveStaticBuildCommand', () => {
  it('uses inference.build when provided', () => {
    expect(
      resolveStaticBuildCommand(
        {
          buildCommand: 'vite build',
          outputDir: '/tmp/dist',
          appType: 'static',
        },
        'pnpm build',
      ),
    ).toBe('pnpm build');
  });

  it('keeps explicit --dir deploys buildless even when inference.build is set', () => {
    expect(
      resolveStaticBuildCommand(
        {
          buildCommand: null,
          outputDir: '/tmp/dist',
          appType: 'static',
        },
        'pnpm build',
        true,
      ),
    ).toBeNull();
  });
});

describe('resolveFullDeployBuildCommand', () => {
  const root = '/tmp/void-full-deploy-build-cmd';

  it('uses inference.build verbatim when set', () => {
    expect(resolveFullDeployBuildCommand(root, 'vitepress build && vite build')).toEqual({
      label: 'vitepress build && vite build',
      command: 'vitepress build && vite build',
    });
  });

  it('prefers inference.build over a framework build fallback', () => {
    expect(
      resolveFullDeployBuildCommand(root, 'vp build', FRAMEWORK_PRESETS.nuxt.buildCommand),
    ).toEqual({ label: 'vp build', command: 'vp build' });
  });

  it.each([undefined, ''])(
    'falls back to the built-in vite build for inference.build %j',
    (build) => {
      expect(resolveFullDeployBuildCommand(root, build)).toEqual({
        label: formatProjectCommand(root, 'vite build'),
        command: resolveProjectCommand(root, 'vite build'),
      });
    },
  );

  it('uses a framework build command as the fallback when provided', () => {
    expect(
      resolveFullDeployBuildCommand(root, undefined, FRAMEWORK_PRESETS.nuxt.buildCommand),
    ).toEqual({
      label: formatProjectCommand(root, FRAMEWORK_PRESETS.nuxt.buildCommand),
      command: resolveProjectCommand(root, FRAMEWORK_PRESETS.nuxt.buildCommand),
    });
  });
});

describe('resolveStaticDeployPreset', () => {
  it('selects the public asset directory for an explicitly static project as backend sources are added', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-static-assets-'));
    tempDirs.push(root);
    await mkdir(join(root, 'workflows'));
    await writeFile(join(root, 'workflows', 'chart.svg'), '<svg/>');
    await writeFile(join(root, 'index.html'), '<main/>');
    const config = { inference: { appType: 'static' as const } };
    expect(resolveStaticDeployPreset(root, config)?.outputDir).toBe(root);
    await writeFile(
      join(root, 'workflows/job.ts'),
      "import { defineWorkflow } from 'void/workflows'; export default defineWorkflow({async run() {}})",
    );
    expect(resolveStaticDeployPreset(root, config)?.outputDir).toBe(toSlash(join(root, 'dist')));
    await mkdir(join(root, 'routes'));
    await writeFile(
      join(root, 'vite.config.ts'),
      "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
    );
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ scripts: { build: 'vite build' }, devDependencies: { vite: 'latest' } }),
    );
    expect(resolveStaticDeployPreset(root, { inference: { appType: 'spa' } })).toEqual({
      appType: 'spa',
      buildCommand: 'npm run build',
      outputDir: toSlash(join(root, 'dist/client')),
    });
  });
  it('treats --dir as a static deploy override even in framework-shaped projects', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { '@sveltejs/kit': 'latest' } }),
    );

    expect(resolveStaticDeployPreset(root, {}, { dir: 'public' })).toEqual({
      buildCommand: null,
      outputDir: toSlash(join(root, 'public')),
      appType: 'static',
    });
  });

  it('treats explicit static app type as an override before framework detection', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { '@sveltejs/kit': 'latest' } }),
    );

    expect(resolveStaticDeployPreset(root, { inference: { appType: 'static' } })).toEqual({
      buildCommand: null,
      outputDir: toSlash(join(root, 'dist')),
      appType: 'static',
    });
  });

  it('does not classify ordinary framework auto-detection as a static override', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { '@sveltejs/kit': 'latest', vite: 'latest' } }),
    );

    expect(resolveStaticDeployPreset(root, {})).toBeNull();
  });
});

describe('resolveWorkerDirName', () => {
  it('returns preset worker subdir for react-router', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    const buildDir = join(root, 'build');
    await mkdir(join(buildDir, 'server'), { recursive: true });

    expect(resolveWorkerDirName(buildDir, FRAMEWORK_PRESETS['react-router'])).toBe('server');
  });

  it('returns preset worker subdir for tanstack-start', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    const dist = join(root, 'dist');
    await mkdir(join(dist, 'server'), { recursive: true });

    expect(resolveWorkerDirName(dist, FRAMEWORK_PRESETS['tanstack-start'])).toBe('server');
  });

  it('probes for ssr/ without a preset', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    const dist = join(root, 'dist');
    await mkdir(join(dist, 'ssr'), { recursive: true });

    expect(resolveWorkerDirName(dist)).toBe('ssr');
  });

  it('throws with framework-specific message when worker dir missing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    const buildDir = join(root, 'build');
    await mkdir(buildDir, { recursive: true });

    expect(() => resolveWorkerDirName(buildDir, FRAMEWORK_PRESETS['react-router'])).toThrow(
      "deploy: Worker output 'build/server' not found",
    );
  });

  it('uses the resolved build command when worker output is missing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    const dist = join(root, 'dist');
    await mkdir(dist, { recursive: true });

    expect(() => resolveWorkerDirName(dist, FRAMEWORK_PRESETS.sveltekit, 'vp build')).toThrow(
      "Run 'vp build' first.",
    );
  });

  it('throws when no worker dir exists without preset', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    const dist = join(root, 'dist');
    await mkdir(dist, { recursive: true });

    expect(() => resolveWorkerDirName(dist)).toThrow('Worker output not found');
  });
});

describe('generateDeployWrapperIfNeeded', () => {
  it('wraps class-a framework worker output when migrations are present', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    const workerDir = join(root, 'dist', 'server');
    await mkdir(workerDir, { recursive: true });
    await writeFile(
      join(workerDir, 'index.js'),
      'export default { fetch() { return Response.json({ status: 500, unhandled: true, message: "HTTPError" }, { status: 500 }); } };',
    );
    await mkdir(join(root, 'db', 'migrations'), { recursive: true });
    await writeFile(join(root, 'db', 'migrations', '001_init.sql'), 'CREATE TABLE users (id INT);');

    const wrapped = await generateDeployWrapperIfNeeded(root, workerDir, 'index.js', {
      crons: [],
      queues: [],
      hasMigrations: true,
      migrationDialect: 'postgresql',
    });

    expect(wrapped).toBe(true);
    expect(await pathExists(join(workerDir, '__original.js'))).toBe(true);
    expect(await pathExists(join(workerDir, '__void_migration_handler.mjs'))).toBe(true);
    const wrapper = await readFile(join(workerDir, 'index.js'), 'utf8');
    expect(wrapper).toContain('import original from "./__original.js"');
    expect(wrapper).toContain('createMigrationHandler');
    expect(wrapper).toContain('/__void/migrate');
    const handler = await readFile(join(workerDir, '__void_migration_handler.mjs'), 'utf8');
    expect(handler).toContain('VALUES ($1, $2)');
  });
});

describe('toManifestSchedulesAndQueues', () => {
  it('keeps queue consumer options, including zero retries and omitted concurrency', () => {
    const { queues } = toManifestSchedulesAndQueues(
      [],
      [
        {
          filePath: 'emails.ts',
          name: 'emails',
          bindingName: 'QUEUE_EMAILS',
          maxBatchSize: 50,
          maxBatchTimeout: 10,
          maxConcurrency: 2,
          maxRetries: 0,
          retryDelay: 30,
        },
        { filePath: 'jobs.ts', name: 'jobs', bindingName: 'QUEUE_JOBS' },
      ],
    );
    expect(queues).toEqual([
      {
        name: 'emails',
        bindingName: 'QUEUE_EMAILS',
        maxBatchSize: 50,
        maxBatchTimeout: 10,
        maxConcurrency: 2,
        maxRetries: 0,
        retryDelay: 30,
      },
      { name: 'jobs', bindingName: 'QUEUE_JOBS' },
    ]);
    expect(Object.keys(queues[1])).toEqual(['name', 'bindingName']);
  });
});
