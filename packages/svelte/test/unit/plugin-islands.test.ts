import { mkdir, rm, writeFile as fsWriteFile } from 'node:fs/promises';
import { join } from 'node:path';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { compile } from 'svelte/compiler';
import { build, normalizePath } from 'vite';
import type { Rolldown } from 'vite';
import { describe, expect, it, beforeEach, afterEach } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { islandsPlugin } from '../../src/plugin-islands.ts';

const TMP = await packageFixturePath(import.meta.dirname, '__tmp_islands_plugin__');
const PAGES_DIR = join(TMP, 'pages');
type HookWithHandler<T> = { handler: T };
type IslandsPluginHooks = {
  configResolved?: (config: {
    root: string;
    command: 'serve' | 'build';
    plugins: ReadonlyArray<unknown>;
  }) => void;
  buildStart?: (() => Promise<void>) | HookWithHandler<() => Promise<void>>;
  load?: ((id: string) => string | undefined) | HookWithHandler<(id: string) => string | undefined>;
};

async function writeFile(relativePath: string, content: string): Promise<void> {
  const full = join(PAGES_DIR, relativePath);
  await mkdir(join(full, '..'), { recursive: true });
  await fsWriteFile(full, content);
}

function setupPlugin(options?: { dev?: boolean }) {
  const plugins = islandsPlugin(PAGES_DIR);
  const plugin = plugins[0] as IslandsPluginHooks;

  const command: 'build' | 'serve' = options?.dev ? 'serve' : 'build';
  const config = { root: TMP, command, plugins: [] };
  plugin.configResolved?.(config);

  return {
    async buildStart() {
      if (typeof plugin.buildStart === 'function') {
        await plugin.buildStart.call({});
      } else {
        await plugin.buildStart?.handler.call({});
      }
    },
    loadClientEntry(): string | undefined {
      if (typeof plugin.load === 'function') {
        return plugin.load('\0virtual:void-islands-client');
      }
      return plugin.load?.handler('\0virtual:void-islands-client');
    },
  };
}

describe('islandsPlugin — layout island import scanning', () => {
  beforeEach(async () => {
    await mkdir(PAGES_DIR, { recursive: true });
  });

  afterEach(async () => {
    await rm(TMP, { recursive: true, force: true });
  });

  it('pre-scans island imports from island layouts into the manifest', async () => {
    await writeFile(
      'blog/layout.island.svelte',
      `<script>
import Counter from "../_components/Counter.svelte" with { island: "load" }
</script>
<Counter /><slot />`,
    );
    await writeFile('blog/index.island.svelte', `<p>Blog</p>`);
    await writeFile(
      '_components/Counter.svelte',
      `<script>let count = $state(0)</script>
<button onclick={() => count++}>{count}</button>`,
    );

    const { buildStart, loadClientEntry } = setupPlugin();
    await buildStart();
    const clientEntry = loadClientEntry();

    expect(clientEntry).toBeDefined();
    expect(clientEntry).toContain('pages/_components/Counter');
  });

  it('pre-scans island imports from island pages into the manifest', async () => {
    await writeFile(
      'index.island.svelte',
      `<script>
import Toggle from "./Toggle.svelte" with { island: "idle" }
</script>
<Toggle />`,
    );
    await writeFile(
      'Toggle.svelte',
      `<script>let on = $state(false)</script>
<button onclick={() => on = !on}>{on}</button>`,
    );

    const { buildStart, loadClientEntry } = setupPlugin();
    await buildStart();
    const clientEntry = loadClientEntry();

    expect(clientEntry).toBeDefined();
    expect(clientEntry).toContain('pages/Toggle');
  });

  it('includes island imports from both pages and layouts', async () => {
    await writeFile(
      'app/layout.island.svelte',
      `<script>
import Nav from "../_components/Nav.svelte" with { island: "load" }
</script>
<Nav /><slot />`,
    );
    await writeFile(
      'app/index.island.svelte',
      `<script>
import Widget from "../_components/Widget.svelte" with { island: "idle" }
</script>
<Widget />`,
    );
    await writeFile('_components/Nav.svelte', `<nav>Nav</nav>`);
    await writeFile('_components/Widget.svelte', `<div>Widget</div>`);

    const { buildStart, loadClientEntry } = setupPlugin();
    await buildStart();
    const clientEntry = loadClientEntry();

    expect(clientEntry).toBeDefined();
    expect(clientEntry).toContain('pages/_components/Nav');
    expect(clientEntry).toContain('pages/_components/Widget');
  });

  it('pre-scans island imports from named island layouts into the manifest', async () => {
    await writeFile(
      '_layouts/sidebar.island.svelte',
      `<script>
import Clock from "../_components/Clock.svelte" with { island: "load" }
</script>
<Clock /><slot />`,
    );
    await writeFile('_components/Clock.svelte', `<span>12:00</span>`);
    await writeFile(
      'index.island.svelte',
      `<script context="module">
export const layout = "sidebar"
</script>
<p>Home</p>`,
    );

    const { buildStart, loadClientEntry } = setupPlugin();
    await buildStart();
    const clientEntry = loadClientEntry();

    expect(clientEntry).toBeDefined();
    expect(clientEntry).toContain('pages/_components/Clock');
  });

  it('skips non-island layouts during pre-scan', async () => {
    await writeFile(
      'layout.svelte',
      `<script>
import Sidebar from "./Sidebar.svelte" with { island: "load" }
</script>
<slot />`,
    );
    await writeFile('index.island.svelte', `<p>Home</p>`);
    await writeFile('Sidebar.svelte', `<aside>Sidebar</aside>`);

    const { buildStart, loadClientEntry } = setupPlugin();
    await buildStart();
    const clientEntry = loadClientEntry();

    expect(clientEntry).not.toContain('Sidebar');
  });
});

describe('islandsPlugin — island style loader', () => {
  beforeEach(async () => {
    await mkdir(PAGES_DIR, { recursive: true });
  });

  afterEach(async () => {
    await rm(TMP, { recursive: true, force: true });
  });

  it('bundles the scoped CSS of island pages and their layouts', async () => {
    // Island pages and their layouts render only on the server, so they may
    // import packages the client build cannot resolve.
    const serverOnlyDir = join(TMP, 'node_modules', 'server-only-pkg');
    await mkdir(serverOnlyDir, { recursive: true });
    await fsWriteFile(
      join(serverOnlyDir, 'package.json'),
      JSON.stringify({
        name: 'server-only-pkg',
        type: 'module',
        exports: { '.': { node: './index.js', workerd: './index.js' } },
      }),
    );
    await fsWriteFile(join(serverOnlyDir, 'index.js'), 'export const label = "Nav";');
    const layout = `<script>import { label } from 'server-only-pkg'; let { children } = $props();</script>
<nav>{label}</nav>
{@render children()}
<style>nav { padding: 8px; }</style>`;
    const page = `<script>import { label } from 'server-only-pkg';</script>
<p>{label}</p>
<style>p { color: red; } :global(body) { margin: 0; }</style>`;
    await writeFile('layout.svelte', layout);
    await writeFile('index.island.svelte', page);

    const output = (await build({
      root: TMP,
      configFile: false,
      logLevel: 'silent',
      plugins: [svelte(), ...islandsPlugin(PAGES_DIR, { root: TMP })],
      build: { write: false, rollupOptions: { external: ['void/pages-client'] } },
    })) as Rolldown.RolldownOutput;
    const css = output.output
      .filter((item) => item.type === 'asset' && item.fileName.endsWith('.css'))
      .map((item) => String((item as Rolldown.OutputAsset).source))
      .join('');

    const scopeOf = (source: string, file: string) =>
      /svelte-[a-z0-9]+/.exec(
        compile(source, { filename: normalizePath(join(PAGES_DIR, file)), generate: 'server' }).js
          .code,
      )![0];
    expect(css).toContain(`nav.${scopeOf(layout, 'layout.svelte')}{padding:8px}`);
    expect(css).toContain(`p.${scopeOf(page, 'index.island.svelte')}{color:red}`);
    expect(css).toContain('body{margin:0}');
  });

  it('watches files the style preprocessor reads', async () => {
    const partial = join(PAGES_DIR, '_theme.css');
    await writeFile('_theme.css', 'nav { padding: 8px; }');
    await writeFile(
      'layout.svelte',
      `<script>let { children } = $props();</script>
<nav>Nav</nav>
{@render children()}
<style>nav { margin: 0; }</style>`,
    );
    await writeFile('index.island.svelte', '<p>Home</p>');

    const watched: Array<string> = [];
    const plugins = islandsPlugin(PAGES_DIR, { root: TMP });
    const stylePlugin = plugins.find((plugin) => plugin.name === 'void-svelte:islands-style')!;
    const load = stylePlugin.load as HookWithHandler<
      (
        this: Rolldown.PluginContext,
        id: string,
      ) => Rolldown.LoadResult | Promise<Rolldown.LoadResult>
    >;
    const handler = load.handler;
    load.handler = function (id) {
      const context = new Proxy(this, {
        get(target, key) {
          if (key === 'addWatchFile') {
            return (file: string) => {
              watched.push(normalizePath(file));
              target.addWatchFile(file);
            };
          }
          // oxlint-disable-next-line quality/no-reflect-get -- Delegate Vite plugin context members to the original context.
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === 'function' ? (value.bind(target) as unknown) : value;
        },
      });
      return handler.call(context, id);
    };

    await build({
      root: TMP,
      configFile: false,
      logLevel: 'silent',
      plugins: [
        svelte({
          preprocess: {
            style: ({ content }) => ({ code: content, dependencies: [partial] }),
          },
        }),
        ...plugins,
      ],
      build: { write: false, rollupOptions: { external: ['void/pages-client'] } },
    });

    expect(watched).toContain(normalizePath(partial));
  });
});

describe('islandsPlugin — environment suffixes', () => {
  beforeEach(async () => {
    await mkdir(PAGES_DIR, { recursive: true });
  });

  afterEach(async () => {
    await rm(TMP, { recursive: true, force: true });
  });

  it('registers no .dev island page in a build', async () => {
    await writeFile(
      'x.dev.island.svelte',
      `<script>
import Toggle from "./Toggle.svelte" with { island: "load" }
</script>
<Toggle />`,
    );
    await writeFile('Toggle.svelte', `<button>Toggle</button>`);

    const { buildStart, loadClientEntry } = setupPlugin();
    await buildStart();

    expect(loadClientEntry()).not.toContain('pages/Toggle');
  });

  it('registers the .prod island page of a .dev + .prod pair in a build', async () => {
    await writeFile(
      'x.dev.island.svelte',
      `<script>
import Toggle from "./Toggle.svelte" with { island: "load" }
</script>
<Toggle />`,
    );
    await writeFile(
      'x.prod.island.svelte',
      `<script>
import Counter from "./Counter.svelte" with { island: "load" }
</script>
<Counter />`,
    );
    await writeFile('Toggle.svelte', `<button>Toggle</button>`);
    await writeFile('Counter.svelte', `<button>Counter</button>`);

    const { buildStart, loadClientEntry } = setupPlugin();
    await buildStart();
    const clientEntry = loadClientEntry();

    expect(clientEntry).toContain('pages/Counter');
    expect(clientEntry).not.toContain('pages/Toggle');
  });

  it('registers the .dev island page of a .dev + .prod pair in dev', async () => {
    await writeFile(
      'x.dev.island.svelte',
      `<script>
import Toggle from "./Toggle.svelte" with { island: "load" }
</script>
<Toggle />`,
    );
    await writeFile(
      'x.prod.island.svelte',
      `<script>
import Counter from "./Counter.svelte" with { island: "load" }
</script>
<Counter />`,
    );
    await writeFile('Toggle.svelte', `<button>Toggle</button>`);
    await writeFile('Counter.svelte', `<button>Counter</button>`);

    const { buildStart, loadClientEntry } = setupPlugin({ dev: true });
    await buildStart();
    const clientEntry = loadClientEntry();

    expect(clientEntry).toContain('pages/Toggle');
    expect(clientEntry).not.toContain('pages/Counter');
  });
});
