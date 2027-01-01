import { EventEmitter } from 'node:events';
import { mkdir, rm, writeFile as fsWriteFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { islandsPlugin } from '../../src/plugin-islands.ts';

const TMP = await packageFixturePath(import.meta.dirname, '__tmp_islands_plugin__');
const PAGES_DIR = join(TMP, 'pages');
type HookWithHandler<T> = { handler: T };
type MockServer = {
  watcher: EventEmitter;
  environments: {
    client: {
      moduleGraph: { getModuleById(): null; invalidateModule(): void };
    };
  };
  middlewares: { use(): void };
};
type IslandsPluginHooks = {
  configResolved?: (config: {
    root: string;
    command: 'serve' | 'build';
    plugins: ReadonlyArray<unknown>;
  }) => void;
  buildStart?: (() => Promise<void>) | HookWithHandler<() => Promise<void>>;
  configureServer?: ((server: MockServer) => void) | HookWithHandler<(server: MockServer) => void>;
  load?: ((id: string) => string | undefined) | HookWithHandler<(id: string) => string | undefined>;
};

async function writeFile(relativePath: string, content: string): Promise<void> {
  const full = join(PAGES_DIR, relativePath);
  await mkdir(join(full, '..'), { recursive: true });
  await fsWriteFile(full, content);
}

/** Extract the plugin's buildStart and load hooks, simulating a minimal Vite lifecycle. */
function setupPlugin(options?: { dev?: boolean }) {
  const plugins = islandsPlugin(PAGES_DIR);
  const plugin = plugins[0] as IslandsPluginHooks;

  const command: 'build' | 'serve' = options?.dev ? 'serve' : 'build';
  const config = { root: TMP, command, plugins: [] };
  plugin.configResolved?.(config);

  // Mock watcher and server for dev mode
  const watcher = new EventEmitter();
  const mockModuleGraph = {
    getModuleById: () => null,
    invalidateModule: () => {},
  };
  const mockServer = {
    watcher: Object.assign(watcher, { options: {}, close: async () => {} }),
    config: { root: TMP, server: { watch: null }, logger: { error: () => {} } },
    environments: { client: { moduleGraph: mockModuleGraph } },
    middlewares: { use: () => {} },
  };

  return {
    async buildStart() {
      if (typeof plugin.buildStart === 'function') {
        await plugin.buildStart.call({});
      } else {
        await plugin.buildStart?.handler.call({});
      }
    },
    configureServer() {
      if (typeof plugin.configureServer === 'function') {
        plugin.configureServer(mockServer);
      } else {
        plugin.configureServer?.handler(mockServer);
      }
    },
    loadClientEntry(): string | undefined {
      if (typeof plugin.load === 'function') {
        return plugin.load('\0virtual:void-islands-client');
      }
      return plugin.load?.handler('\0virtual:void-islands-client');
    },
    loadRenderer(): string | undefined {
      if (typeof plugin.load === 'function') {
        return plugin.load('\0virtual:void-islands-renderer');
      }
      return plugin.load?.handler('\0virtual:void-islands-renderer');
    },
    watcher,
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
    // Island layout with an island import — component lives outside the
    // island directory (files under an island layout must use .island suffix)
    await writeFile(
      'blog/layout.island.vue',
      `<script setup>
import Counter from "../_components/Counter.vue" with { island: "load" }
</script>
<template><slot /></template>`,
    );
    // Island page under the layout (required by scan rules)
    await writeFile(
      'blog/index.island.vue',
      `<script setup></script>
<template><div>Blog</div></template>`,
    );
    // The island component itself (under _ prefix so scanPages ignores it)
    await writeFile(
      '_components/Counter.vue',
      `<script setup>
import { ref } from "vue"
const count = ref(0)
</script>
<template><button @click="count++">{{ count }}</button></template>`,
    );

    const { buildStart, loadClientEntry } = setupPlugin();
    await buildStart();
    const clientEntry = loadClientEntry();

    expect(clientEntry).toBeDefined();
    expect(clientEntry).toContain('pages/_components/Counter');
  });

  it('pre-scans island imports from island pages into the manifest', async () => {
    await writeFile(
      'index.island.vue',
      `<script setup>
import Toggle from "./Toggle.vue" with { island: "idle" }
</script>
<template><Toggle /></template>`,
    );
    await writeFile(
      'Toggle.vue',
      `<script setup>
import { ref } from "vue"
const on = ref(false)
</script>
<template><button @click="on = !on">{{ on }}</button></template>`,
    );

    const { buildStart, loadClientEntry } = setupPlugin();
    await buildStart();
    const clientEntry = loadClientEntry();

    expect(clientEntry).toBeDefined();
    expect(clientEntry).toContain('pages/Toggle');
  });

  it('includes island imports from both pages and layouts', async () => {
    await writeFile(
      'app/layout.island.vue',
      `<script setup>
import Nav from "../_components/Nav.vue" with { island: "load" }
</script>
<template><Nav /><slot /></template>`,
    );
    await writeFile(
      'app/index.island.vue',
      `<script setup>
import Widget from "../_components/Widget.vue" with { island: "idle" }
</script>
<template><Widget /></template>`,
    );
    await writeFile('_components/Nav.vue', `<template><nav>Nav</nav></template>`);
    await writeFile('_components/Widget.vue', `<template><div>Widget</div></template>`);

    const { buildStart, loadClientEntry } = setupPlugin();
    await buildStart();
    const clientEntry = loadClientEntry();

    expect(clientEntry).toBeDefined();
    expect(clientEntry).toContain('pages/_components/Nav');
    expect(clientEntry).toContain('pages/_components/Widget');
  });

  it('pre-scans island imports from named island layouts into the manifest', async () => {
    await writeFile(
      '_layouts/sidebar.island.vue',
      `<script setup>
import Clock from "../_components/Clock.vue" with { island: "load" }
</script>
<template><Clock /><slot /></template>`,
    );
    await writeFile('_components/Clock.vue', `<template><span>12:00</span></template>`);
    await writeFile(
      'index.island.vue',
      `<script>
export const layout = "sidebar"
</script>
<template><div>Home</div></template>`,
    );

    const { buildStart, loadClientEntry } = setupPlugin();
    await buildStart();
    const clientEntry = loadClientEntry();

    expect(clientEntry).toBeDefined();
    expect(clientEntry).toContain('pages/_components/Clock');
  });

  it('picks up named layouts added after buildStart in dev mode', async () => {
    // Start with a markdown page WITHOUT a layout reference
    await writeFile('layout.island.vue', `<template><slot /></template>`);
    await writeFile('blog/layout.island.vue', `<template><slot /></template>`);
    await writeFile(
      'blog/hello.md',
      `---
title: Hello
---

# Hello`,
    );

    const { buildStart, configureServer, loadRenderer, watcher } = setupPlugin({ dev: true });
    await buildStart();
    configureServer();

    const rendererBefore = loadRenderer();
    expect(rendererBefore).not.toContain('_layouts/article');

    await writeFile(
      '_layouts/article.island.vue',
      `<template><article><slot /></article></template>`,
    );
    await writeFile(
      'blog/hello.md',
      `---
layout: article
title: Hello
---

# Hello`,
    );

    watcher.emit('add', join(PAGES_DIR, '_layouts/article.island.vue'));

    // Wait for the 50ms debounce + async scanPages to complete
    await vi.waitFor(
      () => {
        const rendererAfter = loadRenderer();
        expect(rendererAfter).toContain('_layouts/article');
      },
      { timeout: 500 },
    );
  });

  it('skips non-island layouts during pre-scan', async () => {
    // Regular (non-island) layout — should NOT be scanned
    await writeFile(
      'layout.vue',
      `<script setup>
import Sidebar from "./Sidebar.vue" with { island: "load" }
</script>
<template><slot /></template>`,
    );
    await writeFile(
      'index.island.vue',
      `<script setup></script>
<template><div>Home</div></template>`,
    );
    await writeFile('Sidebar.vue', `<template><aside>Sidebar</aside></template>`);

    const { buildStart, loadClientEntry } = setupPlugin();
    await buildStart();
    const clientEntry = loadClientEntry();

    expect(clientEntry).not.toContain('Sidebar');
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
      'x.dev.island.vue',
      `<script setup>
import Toggle from "./Toggle.vue" with { island: "load" }
</script>
<template><Toggle /></template>`,
    );
    await writeFile('Toggle.vue', `<template><button>Toggle</button></template>`);

    const { buildStart, loadClientEntry } = setupPlugin();
    await buildStart();

    expect(loadClientEntry()).not.toContain('pages/Toggle');
  });

  it('registers the .prod island page of a .dev + .prod pair in a build', async () => {
    await writeFile(
      'x.dev.island.vue',
      `<script setup>
import Toggle from "./Toggle.vue" with { island: "load" }
</script>
<template><Toggle /></template>`,
    );
    await writeFile(
      'x.prod.island.vue',
      `<script setup>
import Counter from "./Counter.vue" with { island: "load" }
</script>
<template><Counter /></template>`,
    );
    await writeFile('Toggle.vue', `<template><button>Toggle</button></template>`);
    await writeFile('Counter.vue', `<template><button>Counter</button></template>`);

    const { buildStart, loadClientEntry } = setupPlugin();
    await buildStart();
    const clientEntry = loadClientEntry();

    expect(clientEntry).toContain('pages/Counter');
    expect(clientEntry).not.toContain('pages/Toggle');
  });

  it('registers the .dev island page of a .dev + .prod pair in dev', async () => {
    await writeFile(
      'x.dev.island.vue',
      `<script setup>
import Toggle from "./Toggle.vue" with { island: "load" }
</script>
<template><Toggle /></template>`,
    );
    await writeFile(
      'x.prod.island.vue',
      `<script setup>
import Counter from "./Counter.vue" with { island: "load" }
</script>
<template><Counter /></template>`,
    );
    await writeFile('Toggle.vue', `<template><button>Toggle</button></template>`);
    await writeFile('Counter.vue', `<template><button>Counter</button></template>`);

    const { buildStart, loadClientEntry } = setupPlugin({ dev: true });
    await buildStart();
    const clientEntry = loadClientEntry();

    expect(clientEntry).toContain('pages/Toggle');
    expect(clientEntry).not.toContain('pages/Counter');
  });
});
