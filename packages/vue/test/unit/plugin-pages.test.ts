import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import type { UserConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
// oxlint-disable-next-line import/no-namespace -- The test replaces or spies on members of the module object.
import * as Vue from 'vue';
import { compileScript, parse } from 'vue/compiler-sfc';
import { renderToString } from 'vue/server-renderer';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { pagesPlugin } from '../../src/plugin-pages.ts';
import { IMAGE_PAGE_PRELOADS, importRendererWithImagePage } from './image-page-fixture.ts';

const TMP = packageFixturePath(import.meta.dirname, '__tmp_pages_plugin__');
const PAGES_DIR = join(TMP, 'pages');

type HookWithHandler<T> = { handler: T };
type ConfigHook = (
  config: Record<string, unknown>,
  env: { command: 'serve' | 'build' },
) => UserConfig | void;
type PagesPluginHooks = {
  transform?: HookWithHandler<(code: string, id: string) => { code: string } | undefined>;
  handleHotUpdate?: HookWithHandler<(ctx: { file: string; read: () => Promise<string> }) => void>;
  buildStart?: (() => Promise<void>) | HookWithHandler<() => Promise<void>>;
  configureServer?: (server: unknown) => void;
  config?: ConfigHook | HookWithHandler<ConfigHook>;
  load?:
    | ((id: string) => Promise<string | undefined> | string | undefined)
    | HookWithHandler<(id: string) => Promise<string | undefined> | string | undefined>;
};

function getHookHandler<T>(hook: T | HookWithHandler<T> | undefined): T {
  if (typeof hook === 'function') {
    return hook;
  }
  if (hook && typeof hook === 'object' && 'handler' in hook) {
    return hook.handler;
  }
  throw new Error('Expected Vite hook handler.');
}

function writePage(relativePath: string, source: string): void {
  const full = join(PAGES_DIR, relativePath);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, source);
}

type PatchProps = (comp: Vue.Component, props: Record<string, unknown>) => void;

function compilePage(source: string): Vue.Component & Record<string, unknown> {
  const transform = pagesPlugin(PAGES_DIR).find((p) => p.name === 'void-vue:pages-transform') as
    | PagesPluginHooks
    | undefined;
  const transformed = getHookHandler(transform?.transform)(source, join(PAGES_DIR, 'index.vue'));
  const { descriptor } = parse(transformed?.code ?? source);
  const compiled = compileScript(descriptor, { id: 'test-page', inlineTemplate: true });
  // Evaluate the real SFC compiler output using the same Vue instance as the renderer.
  const code = stripTypeScriptTypes(compiled.content)
    .replaceAll(/import \{([^}]+)\} from ['"]vue['"]/g, (_, names: string) => {
      return `const {${names.replaceAll(/\s+as\s+/g, ':')}} = Vue;`;
    })
    .replace('export default', 'return');
  // oxlint-disable-next-line typescript/no-unsafe-call -- Execute the generated fixture with its test bindings.
  return new Function('Vue', code)(Vue) as Vue.Component & Record<string, unknown>;
}

function extractPatchProps(moduleSource: string): PatchProps {
  const marker = 'function hasRuntimePropsDeclaration';
  const start = moduleSource.indexOf(marker);
  if (start === -1) {
    throw new Error('Expected patchProps runtime in generated module.');
  }
  const afterPatchProps = moduleSource.indexOf('function replaceRecord', start);
  const exportRender = moduleSource.indexOf('export async function renderPage', start);
  const end = afterPatchProps === -1 ? exportRender : afterPatchProps;
  if (end === -1) {
    throw new Error('Expected patchProps runtime boundary in generated module.');
  }
  const block = moduleSource.slice(start, end);
  // oxlint-disable-next-line typescript/no-unsafe-call -- Execute the generated fixture with its test bindings.
  return new Function(`${block}; return patchProps;`)() as PatchProps;
}

async function loadGeneratedPatchProps(
  plugin: PagesPluginHooks,
  virtualId: '\0virtual:void-pages-renderer' | '\0virtual:void-pages-client',
): Promise<PatchProps> {
  getHookHandler(plugin.config)({}, { command: 'build' });
  await getHookHandler(plugin.buildStart).call({});
  const source = await getHookHandler(plugin.load)(virtualId);
  if (!source) {
    throw new Error(`Expected generated module for ${virtualId}.`);
  }
  return extractPatchProps(source);
}

function setupWatcher(plugin: PagesPluginHooks, logError = vi.fn(), invalidateModule = vi.fn()) {
  const handlers = new Map<string, Array<(path: string) => Promise<void> | void>>();
  plugin.configureServer?.({
    watcher: {
      on(event: string, handler: (path: string) => Promise<void> | void) {
        const eventHandlers = handlers.get(event) ?? [];
        eventHandlers.push(handler);
        handlers.set(event, eventHandlers);
      },
    },
    environments: {
      client: { moduleGraph: { getModuleById: (id: string) => ({ id }), invalidateModule } },
    },
    config: { logger: { error: logError } },
  });
  return handlers;
}

describe('pagesPlugin generated patchProps', () => {
  afterEach(() => {
    rmSync(TMP, { recursive: true, force: true });
  });

  it('preserves runtime object props declarations in SSR and client bundles', async () => {
    writePage('index.vue', '<template><h1>Home</h1></template>\n');

    const plugin = pagesPlugin(PAGES_DIR).find((p) => p.name === 'void-vue:pages') as
      | PagesPluginHooks
      | undefined;
    if (!plugin) {
      throw new Error('Expected void-vue:pages plugin.');
    }

    const rendererPatchProps = await loadGeneratedPatchProps(
      plugin,
      '\0virtual:void-pages-renderer',
    );
    const clientPatchProps = await loadGeneratedPatchProps(plugin, '\0virtual:void-pages-client');

    const declared = {
      title: { type: String, default: 'DEFAULT' },
      count: { type: Number, required: true },
    };
    interface ComponentFixture {
      props: typeof declared;
      __voidPatched?: boolean;
    }
    const comp: ComponentFixture = { props: { ...declared } };

    rendererPatchProps(comp, { count: -1 });
    expect(comp.props).toEqual(declared);
    expect(comp.__voidPatched).toBeUndefined();

    clientPatchProps(comp, { count: -1 });
    expect(comp.props).toEqual(declared);
    expect(comp.__voidPatched).toBeUndefined();
  });

  it('registers prop keys when the component has no runtime props declaration', async () => {
    writePage('index.vue', '<template><h1>Home</h1></template>\n');

    const plugin = pagesPlugin(PAGES_DIR).find((p) => p.name === 'void-vue:pages') as
      | PagesPluginHooks
      | undefined;
    if (!plugin) {
      throw new Error('Expected void-vue:pages plugin.');
    }

    const patchProps = await loadGeneratedPatchProps(plugin, '\0virtual:void-pages-renderer');
    const comp: Record<string, unknown> = {};

    patchProps(comp, { count: 1, title: 'hi' });
    expect(comp.props).toEqual(['count', 'title']);
    expect(comp.__voidPatched).toBe(true);
  });

  it('renders optional typed props independently of the first request', async () => {
    const source = `<script setup lang="ts">
// defineProps<{ ignored: string }>();
const props = defineProps<{ title: string; note?: string }> /* keep */ (/* props */);
</script>
<template><div><h1>{{ props.title }}</h1><p>{{ props.note }}</p></div></template>`;
    writePage('index.vue', source);
    const plugin = pagesPlugin(PAGES_DIR).find(
      (p) => p.name === 'void-vue:pages',
    ) as PagesPluginHooks;
    const patchProps = await loadGeneratedPatchProps(plugin, '\0virtual:void-pages-renderer');
    const cases = [
      { props: { title: 'A' }, html: '<div><h1>A</h1><p></p></div>' },
      { props: { title: 'B', note: 'N' }, html: '<div><h1>B</h1><p>N</p></div>' },
    ];
    for (let order = 0; order < 8; order++) {
      const comp = compilePage(source);
      for (let step = 0; step < 3; step++) {
        const { props, html } = cases[(order >> step) & 1];
        patchProps(comp, props);
        expect(await renderToString(Vue.createSSRApp(comp, props))).toBe(html);
      }
    }
  });

  it('keeps the legacy runtime path for unresolved types wrapped in an assertion', async () => {
    const comp = compilePage(`<script setup lang="ts">
type Props = { title: string } extends infer Result ? Result : never;
const props = defineProps<Props>() as Readonly<Props>;
</script>
<template><h1>{{ props.title }}</h1></template>`);
    writePage('index.vue', '<template><h1>Home</h1></template>');
    const plugin = pagesPlugin(PAGES_DIR).find(
      (p) => p.name === 'void-vue:pages',
    ) as PagesPluginHooks;
    const patchProps = await loadGeneratedPatchProps(plugin, '\0virtual:void-pages-renderer');
    patchProps(comp, { title: 'Hello' });
    expect(await renderToString(Vue.createSSRApp(comp, { title: 'Hello' }))).toBe('<h1>Hello</h1>');
  });

  it('compiles inferred props with Vue-supported TypeScript syntax and a JSX option', () => {
    const source = `<script setup lang="ts">
function annotate(value: unknown) {}
@annotate class Example {}
type Props = { title: string } extends infer Result ? Result : never;
const props = <Readonly<Props>>defineProps<Props>();
</script>
<template><h1>{{ props.title }}</h1></template>`;
    const transform = pagesPlugin(PAGES_DIR, undefined, ['jsx']).find(
      (p) => p.name === 'void-vue:pages-transform',
    ) as PagesPluginHooks;
    const result = getHookHandler(transform.transform)(source, join(PAGES_DIR, 'index.vue'));
    const { descriptor } = parse(result?.code ?? source);
    expect(() =>
      compileScript(descriptor, { id: 'test-page', babelParserPlugins: ['jsx'] }),
    ).not.toThrow();
  });

  it('retains Vue defaults for inline typed props', async () => {
    const comp = compilePage(`<script setup lang="ts">
const props = withDefaults(defineProps<{ note?: string }>(), { note: 'Default note' });
</script>
<template><p>{{ props.note }}</p></template>`);
    expect(await renderToString(Vue.createSSRApp(comp))).toBe('<p>Default note</p>');
  });

  for (const virtualId of [
    '\0virtual:void-pages-renderer',
    '\0virtual:void-pages-client',
  ] as const) {
    it(`renders typed loader props alongside model defaults in ${virtualId.slice(1)}`, async () => {
      const source = `<script setup lang="ts">
const props = defineProps<{ title: string }>();
const draft = defineModel('draft', { type: String, default: 'Draft' });
</script>
<template><h1>{{ props.title }}</h1><p>{{ draft }}</p></template>`;
      writePage('index.vue', source);
      const plugin = pagesPlugin(PAGES_DIR).find((p) => p.name === 'void-vue:pages') as
        | PagesPluginHooks
        | undefined;
      if (!plugin) {
        throw new Error('Expected void-vue:pages plugin.');
      }
      const patchProps = await loadGeneratedPatchProps(plugin, virtualId);
      const comp = compilePage(source);
      const declared = comp.props;

      patchProps(comp, { title: 'Hello' });

      expect(await renderToString(Vue.createSSRApp(comp, { title: 'Hello' }))).toBe(
        '<!--[--><h1>Hello</h1><p>Draft</p><!--]-->',
      );
      expect(declared).toEqual({
        title: null,
        draft: { type: String, default: 'Draft' },
        draftModifiers: {},
      });
      expect(comp.props).toMatchObject(declared as object);
    });

    it(`keeps array declarations when registering additional loader props in ${virtualId.slice(1)}`, async () => {
      writePage('index.vue', '<template><h1>Home</h1></template>');
      const plugin = pagesPlugin(PAGES_DIR).find((p) => p.name === 'void-vue:pages') as
        | PagesPluginHooks
        | undefined;
      if (!plugin) {
        throw new Error('Expected void-vue:pages plugin.');
      }
      const patchProps = await loadGeneratedPatchProps(plugin, virtualId);
      const declared = ['title', 'optional'];
      const comp = { props: declared };

      patchProps(comp, { title: 'Hello', count: 1 });

      expect(comp.props).toEqual(['title', 'optional', 'count']);
      expect(declared).toEqual(['title', 'optional']);
    });
  }
});

describe('pagesPlugin transform paths', () => {
  it.each([
    { pagesDir: `${PAGES_DIR}/nested/..`, file: join(PAGES_DIR, 'index.vue') },
    { pagesDir: PAGES_DIR, file: `${TMP}/other/../pages/index.vue` },
  ])(
    'normalizes the directory and file for transforms and HMR: $pagesDir, $file',
    async ({ pagesDir, file }) => {
      const plugin = pagesPlugin(pagesDir).find(
        (p) => p.name === 'void-vue:pages-transform',
      ) as PagesPluginHooks;
      const source = '<script setup lang="ts">defineProps<{ title: string }>();</script>';
      const expected = '<script setup lang="ts">defineProps(["title"]);</script>';
      expect(getHookHandler(plugin.transform)(source, file)?.code).toBe(expected);

      const ctx = { file, read: async () => source };
      getHookHandler(plugin.handleHotUpdate)(ctx);
      expect(await ctx.read()).toBe(expected);
    },
  );
});

describe('pagesPlugin dev HMR', () => {
  afterEach(() => {
    rmSync(TMP, { recursive: true, force: true });
  });

  it('names Vue for the client and its server renderer for the Worker in dev', async () => {
    writePage('index.vue', '<template><h1>Home</h1></template>\n');

    const plugin = pagesPlugin(PAGES_DIR).find((p) => p.name === 'void-vue:pages') as
      | PagesPluginHooks
      | undefined;
    if (!plugin) {
      throw new Error('Expected void-vue:pages plugin.');
    }

    // oxlint-disable-next-line typescript/await-thenable -- Preserve the fixture's microtask boundary around the synchronous hook.
    expect(await getHookHandler(plugin.config)({}, { command: 'serve' })).toMatchObject({
      optimizeDeps: { include: ['vue'] },
      environments: {
        void_worker: { optimizeDeps: { include: ['vue', 'vue/server-renderer'] } },
      },
    });
  });

  it('rescans dev renderer loads after adding a page file', async () => {
    writePage('index.vue', '<template><h1>Home</h1></template>\n');

    const plugin = pagesPlugin(PAGES_DIR).find((p) => p.name === 'void-vue:pages') as
      | PagesPluginHooks
      | undefined;
    if (!plugin) {
      throw new Error('Expected void-vue:pages plugin.');
    }
    getHookHandler(plugin.config)({}, { command: 'serve' });
    await getHookHandler(plugin.buildStart).call({});
    const handlers = setupWatcher(plugin);

    writePage('test.vue', '<template><h1>Test</h1></template>\n');
    for (const handler of handlers.get('add') ?? []) {
      await handler(join(PAGES_DIR, 'test.vue'));
    }

    const load = getHookHandler(plugin.load);
    const renderer = await load('\0virtual:void-pages-renderer');

    expect(renderer).toContain('["test", () => import');
  });

  it('logs a page scan error from the watcher and keeps the last scan', async () => {
    writePage('index.vue', '<template><h1>Home</h1></template>\n');

    const plugin = pagesPlugin(PAGES_DIR).find((p) => p.name === 'void-vue:pages') as
      | PagesPluginHooks
      | undefined;
    if (!plugin) {
      throw new Error('Expected void-vue:pages plugin.');
    }
    getHookHandler(plugin.config)({}, { command: 'serve' });
    await getHookHandler(plugin.buildStart).call({});
    const logError = vi.fn();
    const invalidateModule = vi.fn();
    const handlers = setupWatcher(plugin, logError, invalidateModule);
    const emitAdd = async (relativePath: string) => {
      for (const handler of handlers.get('add') ?? []) {
        await expect(handler(join(PAGES_DIR, relativePath))).resolves.toBeUndefined();
      }
    };

    writePage('about.md', '---\nlayout: docs\n---\n# About\n');
    await emitAdd('about.md');

    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError.mock.calls[0]?.[0]).toContain("specifies layout 'docs'");
    expect(invalidateModule).not.toHaveBeenCalled();
    const renderer = await getHookHandler(plugin.load)('\0virtual:void-pages-renderer');
    expect(renderer).toContain('["index", () => import');
    expect(renderer).not.toContain('"about"');

    writePage('_layouts/docs.vue', '<template><main><slot /></main></template>\n');
    await emitAdd('_layouts/docs.vue');

    expect(logError).toHaveBeenCalledTimes(1);
    expect(invalidateModule).toHaveBeenCalled();
    const recovered = await getHookHandler(plugin.load)('\0virtual:void-pages-renderer');
    expect(recovered).toContain('"about"');
  });
});

describe('pagesPlugin environment suffixes', () => {
  afterEach(() => {
    rmSync(TMP, { recursive: true, force: true });
  });

  it('leaves .dev pages out of the build renderer and client entry', async () => {
    writePage('index.vue', '<template><h1>Home</h1></template>\n');
    writePage('debug.dev.vue', '<template><h1>Debug</h1></template>\n');
    writePage('home.dev.vue', '<template><h1>Dev</h1></template>\n');
    writePage('home.prod.vue', '<template><h1>Prod</h1></template>\n');

    const plugin = pagesPlugin(PAGES_DIR).find((p) => p.name === 'void-vue:pages') as
      | PagesPluginHooks
      | undefined;
    if (!plugin) {
      throw new Error('Expected void-vue:pages plugin.');
    }
    getHookHandler(plugin.config)({}, { command: 'build' });
    await getHookHandler(plugin.buildStart).call({});
    const load = getHookHandler(plugin.load);

    for (const id of ['\0virtual:void-pages-renderer', '\0virtual:void-pages-client']) {
      const code = await load(id);
      expect(code).not.toContain('debug.dev');
      expect(code).not.toContain('home.dev');
      expect(code).toContain('home.prod.vue');
    }
  });

  it('keeps .dev pages and leaves out .prod pages in serve', async () => {
    writePage('index.vue', '<template><h1>Home</h1></template>\n');
    writePage('debug.dev.vue', '<template><h1>Debug</h1></template>\n');
    writePage('home.dev.vue', '<template><h1>Dev</h1></template>\n');
    writePage('home.prod.vue', '<template><h1>Prod</h1></template>\n');

    const plugin = pagesPlugin(PAGES_DIR).find((p) => p.name === 'void-vue:pages') as
      | PagesPluginHooks
      | undefined;
    if (!plugin) {
      throw new Error('Expected void-vue:pages plugin.');
    }
    getHookHandler(plugin.config)({}, { command: 'serve' });
    await getHookHandler(plugin.buildStart).call({});
    const load = getHookHandler(plugin.load);

    for (const id of ['\0virtual:void-pages-renderer', '\0virtual:void-pages-client']) {
      const code = await load(id);
      expect(code).toContain('debug.dev.vue');
      expect(code).toContain('home.dev.vue');
      expect(code).not.toContain('home.prod');
    }
  });

  it('scans for dev when pages/ is created after the serve config', async () => {
    const plugin = pagesPlugin(PAGES_DIR).find((p) => p.name === 'void-vue:pages') as
      | PagesPluginHooks
      | undefined;
    if (!plugin) {
      throw new Error('Expected void-vue:pages plugin.');
    }
    expect(getHookHandler(plugin.config)({}, { command: 'serve' })).toBeUndefined();

    writePage('debug.dev.vue', '<template><h1>Debug</h1></template>\n');
    await getHookHandler(plugin.buildStart).call({});
    const renderer = await getHookHandler(plugin.load)('\0virtual:void-pages-renderer');

    expect(renderer).toContain('debug.dev.vue');
  });
});

describe('pagesPlugin renderer image preloads', () => {
  afterEach(() => {
    rmSync(TMP, { recursive: true, force: true });
  });

  it('renders with an SSR context and puts Image preloads in <head> before CSS', async () => {
    writePage('index.vue', '<template><h1>Home</h1></template>\n');
    const plugin = pagesPlugin(PAGES_DIR).find((p) => p.name === 'void-vue:pages') as
      | PagesPluginHooks
      | undefined;
    if (!plugin) {
      throw new Error('Expected void-vue:pages plugin.');
    }
    await getHookHandler(plugin.buildStart).call({});
    const renderer = await getHookHandler(plugin.load)('\0virtual:void-pages-renderer');
    if (!renderer) {
      throw new Error('Expected the pages renderer module.');
    }
    expect(renderer).toContain('const html = await renderToString(app, ssrContext);');
    expect(renderer).toContain(
      '<head>${headHtml}${imagePreloads}${assetTags.css}${assetTags.preloads}</head>',
    );

    const { renderPage } = (await importRendererWithImagePage(
      renderer,
      join(PAGES_DIR, 'index.vue'),
      TMP,
    )) as {
      renderPage: (pageObj: unknown, assetTags: Record<string, string>) => Promise<string>;
    };
    const assetTags = {
      css: '<link rel="stylesheet" href="/app.css">',
      preloads: '<link rel="modulepreload" href="/app.js">',
      body: '<script type="module" src="/app.js"></script>',
    };
    const html = await renderPage(
      { component: 'index', props: {}, url: '/', params: {}, shared: {}, head: { title: 'Home' } },
      assetTags,
    );
    expect(html).toContain(
      `<head><title>Home</title>${IMAGE_PAGE_PRELOADS}${assetTags.css}${assetTags.preloads}</head>`,
    );
    expect(html.match(/rel="preload" as="image"/g)).toHaveLength(2);

    const plain = await renderPage(
      { component: 'index', props: {}, url: '/', params: {}, shared: {} },
      assetTags,
    );
    expect(plain).toContain(`<head>${IMAGE_PAGE_PRELOADS}${assetTags.css}`);
  });
});
