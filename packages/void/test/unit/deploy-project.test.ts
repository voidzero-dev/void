import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { toSlash } from 'pathslash';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { resolveBuildOutputDirs } from '../../src/cli/build-output-dir.ts';
import type { BuildOutputDirs } from '../../src/cli/build-output-dir.ts';
import type { ProjectResponse } from '../../src/cli/client.ts';
import {
  generateDeployWrapperIfNeeded,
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

describe('resolveBuildOutputDirs', () => {
  async function projectWith(...folders: Array<string>): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'void-test-'));
    tempDirs.push(root);
    await Promise.all(folders.map((folder) => mkdir(join(root, folder), { recursive: true })));
    return toSlash(root);
  }

  const DEPLOY_POINTER = '.wrangler/deploy/config.json';
  const PREVIEW_POINTER = '.void/preview-deploy-config.json';

  /** Writes what every version of Void leaves after a Worker build. */
  async function finishBuild(
    root: string,
    { serverDir, clientDir }: BuildOutputDirs,
    pointer = PREVIEW_POINTER,
  ): Promise<void> {
    const config = join(serverDir, 'wrangler.json');
    const files = {
      [config]: { assets: { directory: relative(serverDir, clientDir) } },
      [join(root, pointer)]: { configPath: relative(join(root, dirname(DEPLOY_POINTER)), config) },
    };
    await mkdir(clientDir, { recursive: true });
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify(content));
    }
  }

  it.each([
    { name: 'a Void app', preset: undefined, serverDir: 'dist/ssr', clientDir: 'dist/client' },
    {
      name: 'a build with RSC',
      preset: undefined,
      serverDir: 'dist/rsc',
      clientDir: 'dist/client',
    },
    {
      name: 'React Router',
      preset: FRAMEWORK_PRESETS['react-router'],
      serverDir: 'build/server',
      clientDir: 'build/client',
    },
    {
      name: 'TanStack Start',
      preset: FRAMEWORK_PRESETS['tanstack-start'],
      serverDir: 'dist/server',
      clientDir: 'dist/client',
    },
  ])('finds the output of $name by its usual folders', async ({ preset, serverDir, clientDir }) => {
    const root = await projectWith(serverDir);
    expect(resolveBuildOutputDirs(root, preset)).toEqual({
      serverDir: `${root}/${serverDir}`,
      clientDir: `${root}/${clientDir}`,
    });
  });

  it('returns the folders of the last build', async () => {
    // An older build left `dist/ssr`, which nothing may deploy.
    const root = await projectWith('dist/ssr');
    const moved = { serverDir: `${root}/server`, clientDir: `${root}/out/client` };
    await finishBuild(root, moved);
    expect(resolveBuildOutputDirs(root)).toEqual(moved);

    const usual = { serverDir: `${root}/dist/ssr`, clientDir: `${root}/dist/client` };
    await finishBuild(root, usual);
    expect(resolveBuildOutputDirs(root)).toEqual(usual);
  });

  it.each([DEPLOY_POINTER, PREVIEW_POINTER])(
    'goes by %s when it is the newer of the two',
    async (newer) => {
      const root = await projectWith();
      const earlier = { serverDir: `${root}/dist/ssr`, clientDir: `${root}/dist/client` };
      const last = { serverDir: `${root}/server`, clientDir: `${root}/out/client` };
      const older = newer === DEPLOY_POINTER ? PREVIEW_POINTER : DEPLOY_POINTER;
      await finishBuild(root, last, newer);
      await finishBuild(root, earlier, older);
      await utimes(join(root, older), 1, 1);
      expect(resolveBuildOutputDirs(root)).toEqual(last);
    },
  );

  it.each([
    ['server', 'server files in server/'],
    ['out', 'browser files in out/client/'],
  ])('stops when %s/ of the last build is deleted', async (folder, named) => {
    // An older build is still in the usual folders.
    const root = await projectWith('dist/ssr', 'dist/client');
    await finishBuild(root, { serverDir: `${root}/server`, clientDir: `${root}/out/client` });
    await rm(join(root, folder), { recursive: true });
    expect(() => resolveBuildOutputDirs(root)).toThrow(
      `The last build put its ${named}, and they are gone. Build the app again.`,
    );
  });

  it.each(['', 'null', '{}'])('names a damaged file about the last build: %j', async (content) => {
    const root = await projectWith();
    await finishBuild(root, { serverDir: `${root}/dist/ssr`, clientDir: `${root}/dist/client` });
    await writeFile(join(root, PREVIEW_POINTER), content);
    expect(() => resolveBuildOutputDirs(root)).toThrow(
      `${PREVIEW_POINTER} doesn't say where the last build is`,
    );
  });

  it('finds moved browser files of a build that came without its hidden folders', async () => {
    const root = await projectWith();
    const dirs = { serverDir: `${root}/dist/ssr`, clientDir: `${root}/out/client` };
    await finishBuild(root, dirs);
    await rm(join(root, dirname(PREVIEW_POINTER)), { recursive: true });
    expect(resolveBuildOutputDirs(root)).toEqual(dirs);
    // Copying an app without browser files can lose the empty folder.
    await rm(join(root, 'out'), { recursive: true });
    expect(resolveBuildOutputDirs(root)).toEqual(dirs);
  });

  it('uses the usual folders of a Node.js app that was a Cloudflare app before', async () => {
    const root = await projectWith('dist/ssr');
    await finishBuild(root, { serverDir: `${root}/server`, clientDir: `${root}/out/client` });
    await writeFile(join(root, 'void.config.ts'), "export default { target: 'node' };\n");
    expect(resolveBuildOutputDirs(root)).toEqual({
      serverDir: `${root}/dist/ssr`,
      clientDir: `${root}/dist/client`,
    });
  });

  it.each([
    { serverDir: 'dist/ssr', clientDir: 'dist' },
    { serverDir: 'dist/ssr', clientDir: 'dist/ssr' },
    { serverDir: 'dist/client/server', clientDir: 'dist/client' },
    { serverDir: 'server', clientDir: 'server/public' },
    { serverDir: 'dist/ssr', clientDir: '.' },
  ])(
    'stops when an older build put $clientDir and $serverDir inside each other',
    async ({ serverDir, clientDir }) => {
      const root = await projectWith(serverDir, clientDir);
      await finishBuild(root, {
        serverDir: join(root, serverDir),
        clientDir: join(root, clientDir),
      });
      expect(() => resolveBuildOutputDirs(root)).toThrow(
        `puts the browser files in ${clientDir}/ and the server code in ${serverDir}/`,
      );
    },
  );

  it.skipIf(process.platform === 'win32')(
    'stops when the files beside a linked server folder are in the client folder',
    async () => {
      const root = await projectWith('elsewhere', 'dist');
      await symlink(join(root, 'elsewhere'), join(root, 'dist/ssr'));
      await finishBuild(root, { serverDir: `${root}/dist/ssr`, clientDir: `${root}/dist` });
      expect(() => resolveBuildOutputDirs(root)).toThrow('puts the browser files in dist/');
    },
  );

  it.each([
    { folders: [], message: "deploy: Build output directory 'build' not found" },
    { folders: ['build'], message: "deploy: Worker output 'build/server' not found" },
  ])('names the missing folder of a framework: $message', async ({ folders, message }) => {
    const root = await projectWith(...folders);
    expect(() => resolveBuildOutputDirs(root, FRAMEWORK_PRESETS['react-router'])).toThrow(message);
  });

  it('names the build command of a framework', async () => {
    const root = await projectWith();
    expect(() => resolveBuildOutputDirs(root, FRAMEWORK_PRESETS.sveltekit, 'vp build')).toThrow(
      "Run 'vp build' first.",
    );
  });

  it('throws when a Void app has no output', async () => {
    const root = await projectWith('dist');
    expect(() => resolveBuildOutputDirs(root)).toThrow(
      'Worker output not found. Expected dist/ssr/',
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

  it('preserves root Wrangler flags when upgrading framework deployments to nodejs_compat', async () => {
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
        framework: true,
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
      isVoidBuild: true,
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
