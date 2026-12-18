import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Plugin, UserConfig } from 'vite';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { voidMarkdown } from '../../src/plugin.ts';

const tempDirs: Array<string> = [];

async function createTempRoot(): Promise<string> {
  const root = join(
    tmpdir(),
    `void-md-source-dir-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  tempDirs.push(root);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'void.json'), JSON.stringify({ sourceDir: 'src' }));
  await mkdir(join(root, 'src', 'pages', 'posts'), { recursive: true });
  return root;
}

function getHookHandler<T>(hook: T | { handler: T } | undefined): T {
  if (typeof hook === 'function') {
    return hook;
  }
  if (hook && typeof hook === 'object' && 'handler' in hook) {
    return hook.handler;
  }
  throw new Error('Expected Vite hook handler.');
}

function createPlugin(): Plugin {
  const [plugin] = voidMarkdown();
  return plugin;
}

describe('voidMarkdown sourceDir support', () => {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('scans markdown pages under sourceDir', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'src', 'pages', 'posts', 'hello.md'),
      '<script>\ndocument.body.dataset.md = "ready";\n</script>\n\n# Hello\n',
    );

    const plugin = createPlugin();
    const configResolved = getHookHandler<(config: import('vite').ResolvedConfig) => void>(
      plugin.configResolved,
    );
    const buildStart = getHookHandler(plugin.buildStart) as () => Promise<void>;
    const load = getHookHandler(plugin.load) as (id: string) => string | undefined;

    configResolved({
      root,
      plugins: [{ name: 'void-react:pages' }],
    } as unknown as import('vite').ResolvedConfig);
    await buildStart.call({} as never);

    expect(load('\0void-md-pages')).toContain('/posts/hello');
    expect(load('\0' + 'virtual:void-md-client')).toContain('virtual:void-md-script:posts/hello');
  });

  async function scanForCommand(root: string, command: 'serve' | 'build') {
    const plugin = createPlugin();
    const config = getHookHandler(plugin.config) as (
      config: { root: string },
      env: { command: 'serve' | 'build'; isPreview?: boolean },
    ) => Promise<UserConfig | undefined>;
    const configResolved = getHookHandler<(config: import('vite').ResolvedConfig) => void>(
      plugin.configResolved,
    );
    const buildStart = getHookHandler(plugin.buildStart) as () => Promise<void>;
    const load = getHookHandler(plugin.load) as (id: string) => string | undefined;

    await config({ root }, { command });
    configResolved({
      root,
      plugins: [{ name: 'void-react:pages' }],
    } as unknown as import('vite').ResolvedConfig);
    await buildStart.call({} as never);

    const source = load('\0void-md-pages')!;
    const pages = JSON.parse(source.slice('export default '.length, -1)) as Array<{
      path: string;
    }>;
    return {
      paths: pages.map((page) => page.path),
      clientEntry: load('\0' + 'virtual:void-md-client'),
    };
  }

  it('lists .dev markdown pages without the suffix only on the dev server', async () => {
    const root = await createTempRoot();
    const pagesDir = join(root, 'src', 'pages');
    await writeFile(
      join(pagesDir, 'debug.dev.md'),
      '<script>\ndocument.body.dataset.md = "debug";\n</script>\n\n# Debug\n',
    );
    await writeFile(join(pagesDir, 'index.dev.md'), '# Dev home\n');
    await writeFile(join(pagesDir, 'posts', 'hello.md'), '# Hello\n');

    const serve = await scanForCommand(root, 'serve');
    expect(serve.paths).toEqual(['/', '/debug', '/posts/hello']);
    expect(serve.clientEntry).toContain('virtual:void-md-script:debug.dev');

    const build = await scanForCommand(root, 'build');
    expect(build.paths).toEqual(['/posts/hello']);
    expect(build.clientEntry).not.toContain('debug.dev');
  });

  it('lists .prod markdown pages only in builds', async () => {
    const root = await createTempRoot();
    await writeFile(join(root, 'src', 'pages', 'posts', 'stats.prod.md'), '# Stats\n');

    expect((await scanForCommand(root, 'serve')).paths).toEqual([]);
    expect((await scanForCommand(root, 'build')).paths).toEqual(['/posts/stats']);
  });

  async function buildConfigFor(pages: Record<string, string>) {
    const root = await createTempRoot();
    await Promise.all(
      Object.entries(pages).map(async ([file, content]) => {
        await writeFile(join(root, 'src', 'pages', file), content);
      }),
    );
    const config = getHookHandler(createPlugin().config) as (
      config: { root: string },
      env: { command: 'build' },
    ) => Promise<UserConfig | undefined>;
    return config({ root }, { command: 'build' });
  }

  const CLIENT_CODE = '<script>\ndocument.body.dataset.md = "ready";\n</script>\n\n# Hello\n';
  const ISLAND_IMPORT = 'import Counter from "./Counter.tsx" with { island: "load" };';

  it.each([
    ['a page', { 'posts/hello.md': CLIENT_CODE }],
    ['a build-only page', { 'stats.prod.md': CLIENT_CODE }],
    [
      'a page that also imports an island',
      {
        'mixed.md': `<script>\n${ISLAND_IMPORT}\nconsole.log("ready");\n</script>\n\n<Counter />\n`,
      },
    ],
  ])('adds the markdown client entry for client code on %s', async (_name, pages) => {
    expect(await buildConfigFor(pages)).toEqual({
      environments: {
        client: {
          build: {
            rollupOptions: {
              input: { 'md-client': 'virtual:void-md-client' },
            },
          },
        },
      },
    });
  });

  it.each([
    ['pages without a script', { 'hello.md': '# Hello\n' }],
    [
      'a script with only island imports',
      { 'hello.md': `<script>\n${ISLAND_IMPORT}\n</script>\n\n<Counter />\n` },
    ],
    [
      'a script tag in a code block',
      { 'hello.md': '# Hello\n\n```html\n<script>\nconsole.log("example");\n</script>\n```\n' },
    ],
    ['client code on a dev-only page', { 'debug.dev.md': CLIENT_CODE, 'hello.md': '# Hello\n' }],
    [
      'island files next to pages without client code',
      {
        'hello.md': `<script>\n${ISLAND_IMPORT}\n</script>\n\n<Counter />\n`,
        'Counter.island.tsx': 'export default {};',
        '_x.island.txt': '',
      },
    ],
  ])('does not add the markdown client entry for %s', async (_name, pages) => {
    expect(await buildConfigFor(pages)).toBeUndefined();
  });
});
