import { chmod, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import module from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import {
  buildHeaders,
  isStaleBuild,
  isStaleBuildReload,
} from '../../../edge/src/pages-protocol.ts';
import { computePagesBuildId, endPagesBuild } from '../../src/pages/build-id-source.ts';
import { pagesBuildId } from '../../src/pages/build-id.ts';
import { createPagesPlugin } from '../../src/pages/plugin.ts';
import { getHookHandler } from '../helpers/vite-hooks.ts';

const roots: Array<string> = [];

/** A fresh folder, removed after the test. */
async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  // Each test stands for its own build process.
  endPagesBuild();
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await chmod(root, 0o700);
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe('pagesBuildId', () => {
  it('reads the id the build defines', () => {
    vi.stubGlobal('__VOID_PAGES_BUILD_ID__', 'build-2');
    expect(pagesBuildId()).toBe('build-2');
  });

  it('is empty where no build defined one, which disables every check', () => {
    expect(pagesBuildId()).toBe('');
  });
});

describe('isStaleBuild', () => {
  it.each([
    ['another build', 'build-2', 'build-1', true],
    ['the same build', 'build-2', 'build-2', false],
    ['no id on the wire', 'build-2', null, false],
    ['the header missing', 'build-2', undefined, false],
    ['no id in this bundle', '', 'build-1', false],
  ])('%s', (_, buildId, seen, expected) => {
    expect(isStaleBuild(buildId, seen)).toBe(expected);
  });
});

describe('buildHeaders', () => {
  it('carries the build only when one is known', () => {
    expect(buildHeaders('')).toEqual({});
    expect(buildHeaders('build-2')).toEqual({ 'X-VoidPages-Build': 'build-2' });
  });
});

describe('isStaleBuildReload', () => {
  const request = new Request('https://app.test/next', {
    headers: { 'X-VoidPages': 'true', 'X-VoidPages-Build': 'build-1' },
  });
  const answer = (headers: Record<string, string>) => new Response(null, { headers });

  it.each([
    [
      'the reload answer',
      { 'Content-Type': 'text/plain; charset=utf-8', 'X-VoidPages-Build': 'build-2' },
      true,
    ],
    [
      'page data',
      { 'Content-Type': 'application/json', 'X-VoidPages': 'true', 'X-VoidPages-Build': 'build-2' },
      false,
    ],
    [
      'rendered HTML from another build',
      { 'Content-Type': 'text/html', 'X-VoidPages-Build': 'build-2' },
      false,
    ],
    [
      'an answer from the same build',
      { 'Content-Type': 'text/plain', 'X-VoidPages-Build': 'build-1' },
      false,
    ],
    ['an answer that names no build', { 'Content-Type': 'text/plain' }, false],
  ])('%s', (_, headers, expected) => {
    expect(isStaleBuildReload(request, answer(headers))).toBe(expected);
  });
});

describe('computePagesBuildId', () => {
  async function createSourceFixture(content: string): Promise<string> {
    const root = await tempRoot('void-build-id-');
    await mkdir(join(root, 'pages'), { recursive: true });
    await writeFile(join(root, 'pages/index.tsx'), content);
    return root;
  }

  /** The id a new build of `root` gets. */
  function buildIdOf(root: string, excludeDirs: Array<string> = []): string {
    endPagesBuild(root);
    return computePagesBuildId(root, excludeDirs);
  }

  it('hashes the source, so identical trees keep the id', async () => {
    const content = 'export default function Page() {}\n';
    expect(buildIdOf(await createSourceFixture(content))).toBe(
      buildIdOf(await createSourceFixture(content)),
    );
  });

  it('recomputes when a file changes', async () => {
    const root = await createSourceFixture('export default function Page() {}\n');
    const first = buildIdOf(root);

    await writeFile(join(root, 'pages/index.tsx'), 'export default function Page() { return 1 }\n');

    expect(buildIdOf(root)).not.toBe(first);
  });

  it('keeps the first id until the build ends, whatever changes meanwhile', async () => {
    const root = await createSourceFixture('export default function Page() {}\n');
    const first = computePagesBuildId(root, []);

    // Another task writes while Vite resolves the next environment.
    await writeFile(join(root, 'pages/index.tsx'), 'export default function Page() { return 1 }\n');
    expect(computePagesBuildId(root, [])).toBe(first);

    endPagesBuild(root);
    expect(computePagesBuildId(root, [])).not.toBe(first);
  });

  it('ends a build through an equivalent spelling of the app root', async () => {
    const root = await createSourceFixture('export default function Page() {}\n');
    const first = computePagesBuildId(root, []);

    await writeFile(join(root, 'pages/index.tsx'), 'export default function Page() { return 1 }\n');
    expect(computePagesBuildId(`${root}/pages/..`, [])).toBe(first);
    endPagesBuild(`${root}/pages/..`);

    expect(computePagesBuildId(root, [])).not.toBe(first);
  });

  it('reuses the id while size and modification time still match', async () => {
    const root = await createSourceFixture('export default function Page() {}\n');
    const path = join(root, 'pages/index.tsx');
    // A whole second, so the restored timestamp is byte for byte the old one.
    const stamp = 1_700_000_000;
    await utimes(path, stamp, stamp);
    const first = buildIdOf(root);

    // Same size, and the mtime put back: nothing a build can observe changed.
    await writeFile(path, 'export default function Home() {}\n');
    await utimes(path, stamp, stamp);
    expect(buildIdOf(root)).toBe(first);

    // The content really did change, so a fresh pass must notice.
    await rm(join(root, '.void'), { recursive: true, force: true });
    expect(buildIdOf(root)).not.toBe(first);
  });

  it('ignores build output, dot directories, .env files and installed packages', async () => {
    const root = await createSourceFixture('export default function Page() {}\n');
    const first = buildIdOf(root, [join(root, 'dist')]);

    await Promise.all(
      ['dist', 'node_modules/pkg', '.void', '.wrangler'].map(async (dir) => {
        await mkdir(join(root, dir), { recursive: true });
        await writeFile(join(root, dir, 'generated.js'), 'changed\n');
      }),
    );
    await writeFile(join(root, '.env.local'), 'SECRET=1\n');

    expect(buildIdOf(root, [join(root, 'dist')])).toBe(first);
  });

  it('normalizes absolute output directories before excluding them', async () => {
    const root = await createSourceFixture('export default function Page() {}\n');
    const excluded = [`${join(root, 'dist')}/.`];
    const first = buildIdOf(root, excluded);

    await mkdir(join(root, 'dist'), { recursive: true });
    await writeFile(join(root, 'dist/generated.js'), 'changed\n');

    expect(buildIdOf(root, excluded)).toBe(first);
  });

  it('counts dot files that configure the build', async () => {
    const root = await createSourceFixture('export default function Page() {}\n');
    const first = buildIdOf(root);

    await writeFile(join(root, '.browserslistrc'), 'last 1 chrome version\n');

    expect(buildIdOf(root)).not.toBe(first);
  });

  describe('in a workspace', () => {
    /** A pnpm-style workspace: the app links the ui package into its node_modules. */
    async function createWorkspace(appDir = 'apps/web') {
      const workspace = await tempRoot('void-build-id-workspace-');
      const write = async (path: string, content: string) => {
        await mkdir(dirname(join(workspace, path)), { recursive: true });
        await writeFile(join(workspace, path), content);
      };
      await write('pnpm-workspace.yaml', 'packages:\n  - apps/*\n  - packages/*\n');
      await write('packages/ui/package.json', '{"name":"ui"}');
      await write('packages/ui/index.ts', 'export const label = 1;\n');
      await write('apps/docs/package.json', '{"name":"docs"}');
      await write(`${appDir}/package.json`, '{"name":"web","dependencies":{"ui":"workspace:*"}}');
      await write(`${appDir}/pages/index.tsx`, "import { label } from 'ui';\n");
      await mkdir(join(workspace, appDir, 'node_modules'), { recursive: true });
      await symlink(
        join(workspace, 'packages/ui'),
        join(workspace, appDir, 'node_modules/ui'),
        'dir',
      );
      return { app: join(workspace, appDir), write };
    }

    it('covers the workspace packages the app depends on, and the lockfile', async () => {
      const { app, write } = await createWorkspace();
      const first = buildIdOf(app);

      await write('packages/ui/index.ts', 'export const label = 22;\n');
      const second = buildIdOf(app);
      expect(second).not.toBe(first);

      await write('pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
      expect(buildIdOf(app)).not.toBe(second);
    });

    it('ignores workspace packages the app does not use', async () => {
      const { app, write } = await createWorkspace();
      const first = buildIdOf(app);

      // A sibling app building at the same time.
      await write('apps/docs/dist/index.js', 'built\n');

      expect(buildIdOf(app)).toBe(first);
    });

    it("asks Yarn Plug'n'Play for workspace packages when there is no node_modules", async () => {
      const { app, write } = await createWorkspace();
      await rm(join(app, 'node_modules'), { recursive: true, force: true });
      const ui = join(dirname(dirname(app)), 'packages/ui');
      const runtime = module as {
        findPnpApi?: (path: string) => { resolveToUnqualified(request: string): string } | null;
      };
      runtime.findPnpApi = () => ({
        resolveToUnqualified: (request) => {
          if (request !== 'ui/package.json') {
            throw new Error(`${request} is not a dependency`);
          }
          return join(ui, 'package.json');
        },
      });
      try {
        const first = buildIdOf(app);
        await write('packages/ui/index.ts', 'export const label = 22;\n');
        expect(buildIdOf(app)).not.toBe(first);
      } finally {
        delete runtime.findPnpApi;
      }
    });

    it('covers an app that sits under a dot folder', async () => {
      const { app, write } = await createWorkspace('.examples/web');
      const first = buildIdOf(app);

      await write('.examples/web/pages/index.tsx', 'export default 2;\n');

      expect(buildIdOf(app)).not.toBe(first);
    });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'skips a folder the build cannot read',
    async () => {
      const root = await createSourceFixture('export default function Page() {}\n');
      await mkdir(join(root, 'pgdata/base'), { recursive: true });
      await chmod(join(root, 'pgdata'), 0o000);
      try {
        expect(buildIdOf(root)).toHaveLength(12);
      } finally {
        await chmod(join(root, 'pgdata'), 0o700);
      }
    },
  );
});

describe('createPagesPlugin build id', () => {
  type BuildConfig = { define?: Record<string, string> } | undefined;
  type PagesConfigHook = (
    userConfig: Record<string, unknown>,
    env: { command: 'build' | 'serve' },
  ) => Promise<BuildConfig>;

  async function createConfigHook(
    root?: string,
    pluginOptions: { deployRecovery?: boolean } = {},
  ): Promise<PagesConfigHook> {
    const appRoot = root ?? (await createFixture());
    const plugin = createPagesPlugin(join(appRoot, 'pages'), {
      name: 'test:pages',
      generateRenderer: () => '',
      client: { runtime: 'test-runtime', start: 'startTestPages' },
      config: () => ({}),
      ...pluginOptions,
    });
    const hook = getHookHandler(plugin.config) as unknown as (
      userConfig: Record<string, unknown>,
      env: { command: 'build' | 'serve'; mode: string },
    ) => Promise<BuildConfig>;
    // Vite always passes a mode; the tests only vary the command.
    return (userConfig, env) => hook(userConfig, { mode: 'production', ...env });
  }

  async function createFixture(): Promise<string> {
    const root = await tempRoot('void-pages-build-');
    const pagesDir = join(root, 'pages');
    await mkdir(pagesDir, { recursive: true });
    await writeFile(join(pagesDir, 'index.tsx'), 'export default function Page() {}\n');
    return root;
  }

  const DEFINE = '__VOID_PAGES_BUILD_ID__';

  function idIn(config: BuildConfig): string | undefined {
    return config?.define?.[DEFINE];
  }

  it('defines one id for a build, shared by every environment', async () => {
    const config = await createConfigHook();

    const id = idIn(await config({}, { command: 'build' }));
    expect(JSON.parse(id ?? '""')).toMatch(/^[0-9a-f]{12}$/);
    // Both bundles must carry the same id, or every navigation would reload.
    expect(idIn(await config({}, { command: 'build' }))).toBe(id);
  });

  it('keeps one id when each environment evaluates the config to another define', async () => {
    const root = await createFixture();
    // Vite evaluates vite.config.ts again per environment, with a new plugin each
    // time, so a define such as Date.now() differs between the two bundles.
    const client = await (
      await createConfigHook(root)
    )({ define: { __BUILT_AT__: '"1"' } }, { command: 'build' });
    const server = await (
      await createConfigHook(root)
    )({ define: { __BUILT_AT__: '"2"' } }, { command: 'build' });

    expect(idIn(server)).toBe(idIn(client));
  });

  it('hashes again once the build ends, for the next build in this process', async () => {
    const root = await createFixture();
    const plugin = createPagesPlugin(join(root, 'pages'), {
      name: 'test:pages',
      generateRenderer: () => '',
      client: { runtime: 'test-runtime', start: 'startTestPages' },
      config: () => ({}),
    });
    // The same plugin instance builds twice, as through Vite's JavaScript API.
    const config = getHookHandler(plugin.config) as unknown as (
      userConfig: Record<string, unknown>,
      env: { command: 'build'; mode: string },
    ) => Promise<BuildConfig>;
    const build = () => config({}, { command: 'build', mode: 'production' });
    const first = idIn(await build());

    await writeFile(join(root, 'pages', 'index.tsx'), 'export default function Other() {}\n');
    const endBuild = getHookHandler(plugin.buildApp) as unknown as () => Promise<void>;
    await endBuild();

    expect(idIn(await build())).not.toBe(first);
  });

  it('derives the id from the app source, so identical sources keep it', async () => {
    const root = await createFixture();
    const idOf = async () => {
      endPagesBuild(root);
      return idIn(await (await createConfigHook(root))({}, { command: 'build' }));
    };

    const first = await idOf();
    expect(await idOf()).toBe(first);

    await writeFile(join(root, 'pages', 'index.tsx'), 'export default function Other() {}\n');
    expect(await idOf()).not.toBe(first);
  });

  it.each([
    ['from the default env folder', {}],
    ['from the shell when env files are off', { envDir: false }],
    ['with the fixed VITE_ prefix under a custom envPrefix', { envPrefix: 'PUBLIC_' }],
  ])('changes the id for env values the client inlines, %s', async (_, userConfig) => {
    const root = await createFixture();
    const idFor = async (value: string) => {
      vi.stubEnv('VITE_PROBE', value);
      endPagesBuild(root);
      return idIn(await (await createConfigHook(root))(userConfig, { command: 'build' }));
    };

    // Two builds that differ only here still emit different chunks.
    expect(await idFor('one')).not.toBe(await idFor('two'));
  });

  it('changes the id for the mode and base Vite inlines', async () => {
    const root = await createFixture();
    // A new plugin per build, as Vite makes one.
    const idFor = async (userConfig: Record<string, unknown>, mode: string) => {
      endPagesBuild(root);
      const plugin = createPagesPlugin(join(root, 'pages'), {
        name: 'test:pages',
        generateRenderer: () => '',
        client: { runtime: 'test-runtime', start: 'startTestPages' },
        config: () => ({}),
      });
      const hook = getHookHandler(plugin.config) as unknown as (
        userConfig: Record<string, unknown>,
        env: { command: 'build'; mode: string },
      ) => Promise<BuildConfig>;
      return idIn(await hook(userConfig, { command: 'build', mode }));
    };

    const production = await idFor({}, 'production');
    expect(await idFor({}, 'staging')).not.toBe(production);
    expect(await idFor({ base: '/app/' }, 'production')).not.toBe(production);
  });

  it('changes the id for an app define the client inlines', async () => {
    // Two apps with the same source, built apart, that differ only in a define.
    const idFor = async (value: string) =>
      idIn(
        await (
          await createConfigHook(await createFixture())
        )({ define: { __PROBE__: JSON.stringify(value) } }, { command: 'build' }),
      );

    expect(await idFor('one')).not.toBe(await idFor('two'));
  });

  it('changes the id for a define of the client environment', async () => {
    const idFor = async (value: string) =>
      idIn(
        await (
          await createConfigHook(await createFixture())
        )(
          { environments: { client: { define: { __API__: JSON.stringify(value) } } } },
          { command: 'build' },
        ),
      );

    expect(await idFor('one')).not.toBe(await idFor('two'));
  });

  it('defines nothing when deploy recovery is off', async () => {
    const config = await createConfigHook(undefined, { deployRecovery: false });

    expect(await config({}, { command: 'build' })).toEqual({});
  });

  it('defines nothing in the dev server, which serves one build', async () => {
    const config = await createConfigHook();

    expect(await config({}, { command: 'serve' })).not.toHaveProperty('define');
  });

  it('leaves an id the app defines to Vite, without hashing the tree', async () => {
    const root = await createFixture();
    const config = await createConfigHook(root);

    const pinned = await config({ define: { [DEFINE]: '"commit-abc"' } }, { command: 'build' });

    expect(idIn(pinned)).toBeUndefined();
    expect(await pathExists(join(root, '.void'))).toBe(false);
  });
});
