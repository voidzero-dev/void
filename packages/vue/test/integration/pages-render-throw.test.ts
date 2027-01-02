import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync, spawnAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  linkNodeServer,
  spawnFixtureServer,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground, StartedServer } from '../../../../test/integration-helpers.ts';
import { withAppSetup } from './app-setup-config.ts';

const repository = join(import.meta.dirname, '../../../..');

function page(script: string, template = ''): string {
  return `<script setup>\n${script}\n</script>\n<template><h1>Healthy page</h1>${template}</template>\n`;
}

// Each page's error says `<page> failed`.
const throwing = (name: string) => `() => { throw new Error('${name} failed'); }`;
const waitABit = 'await new Promise((resolve) => setTimeout(resolve, 20));';

const toPath = (name: string) => name.replace(/(?:\.island)?\.vue$/, '');

// Vue has no HTML for one of the components of each page.
const brokenPages = {
  'setup.vue': page("throw new Error('setup failed');"),
  'template.vue': page(`const fail = ${throwing('template')};`, '<p>{{ fail() }}</p>'),
  // Two components fail here, and `child failed` is the second error.
  'child.vue': page(
    `import Broken from './template.vue';
const AlsoBroken = { setup: ${throwing('child')} };`,
    '<Broken /><AlsoBroken />',
  ),
  'async-setup.vue': page("await Promise.reject(new Error('async-setup failed'));"),
  'async-component.vue': page(
    `import { defineAsyncComponent } from 'vue';
const Chart = defineAsyncComponent(() => Promise.reject(new Error('async-component failed')));`,
    '<Chart /><Chart />',
  ),
  // `data()` makes `renderToString()` reject here, after the first chart fails and before the last.
  'data.vue': page(
    `import { defineAsyncComponent } from 'vue';
const load = (ticks, result) => defineAsyncComponent(async () => {
  while (ticks--) await null;
  return result();
});
const First = load(0, ${throwing('data')});
const Broken = load(100, () => ({ data: () => { throw new Error('No data'); } }));
const Last = load(200, ${throwing('data')});`,
    '<First /><Broken /><Last />',
  ),
  'exception.vue': page(`import { HTTPException } from 'hono/http-exception';
throw new HTTPException(503, { message: 'exception failed' });`),
  'island.island.vue': page("throw new Error('island failed');"),
};

// Vue has all the HTML of these pages. In development, their errors stop the render.
const interruptedPages = {
  'created.vue': `<script>
export default { created: ${throwing('created')} };
</script>
<template><h1>Healthy page</h1></template>
`,
  'watcher.vue': page(`import { watchEffect } from 'vue';
watchEffect(${throwing('watcher')});`),
  'after-await.vue': page(`import { watchEffect } from 'vue';
await null;
watchEffect(${throwing('after-await')});`),
  // Vue stops this watcher once it has rendered the page.
  'cleanup.vue': page(`import { ref, watch } from 'vue';
watch(ref(0), (value, previous, onCleanup) => onCleanup(${throwing('cleanup')}), {
  flush: 'sync',
  immediate: true,
});`),
  'listener.vue': page(
    `import Child from './_Child.vue';
const fail = ${throwing('listener')};`,
    '<Child @ready="fail" />',
  ),
  // The child's event makes a watcher of its parent throw.
  'parent-watcher.vue': page(
    `import { HTTPException } from 'hono/http-exception';
import { ref, watch } from 'vue';
import Child from './_Child.vue';
const ready = ref(false);
watch(ready, () => { throw new HTTPException(503, { message: 'parent-watcher failed' }); }, {
  flush: 'sync',
});`,
    '<Child @ready="ready = true" />',
  ),
};

// These errors don't stop the render in development either.
const renderedPages = {
  'fallback.vue': page(
    `import { defineAsyncComponent, h } from 'vue';
const Chart = defineAsyncComponent({
  loader: () => Promise.reject(new Error('fallback failed')),
  errorComponent: { render: () => h('p', 'No chart') },
});`,
    '<Chart />',
  ),
  'caught.vue': page(`import { watchEffect } from 'vue';
try {
  watchEffect(${throwing('caught')});
} catch {}`),
  'prefetch.vue': page(`import { onServerPrefetch } from 'vue';
onServerPrefetch(${throwing('prefetch')});`),
  'prefetch-watcher.vue': page(`import { onServerPrefetch, ref, watchSyncEffect } from 'vue';
const count = ref(0);
watchSyncEffect(() => {
  if (count.value) throw new Error('prefetch-watcher failed');
});
onServerPrefetch(() => { count.value++; });`),
  // Nothing awaits what fails in the next pages. An error that Vue throws there stops a Node server.
  'rejections.vue': page(
    `import { watch, watchEffect } from 'vue';
import Child from './_Child.vue';
async function fail() {
  await null;
  throw new Error('rejections failed');
}
watchEffect(fail);
watchEffect((onCleanup) => onCleanup(fail));
watch(fail, () => {}, { immediate: true });
${waitABit}`,
    '<Child @ready="fail" />',
  ),
  'promise.vue': page(`import { ref, watch } from 'vue';
const count = ref(0);
watch(count, ${throwing('promise')}, { flush: 'sync' });
Promise.resolve().then(() => { count.value++; });
${waitABit}`),
  'timer.vue': page(`import { ref, watch } from 'vue';
const count = ref(0);
watch(count, ${throwing('timer')}, { flush: 'sync' });
setTimeout(() => { count.value++; });
${waitABit}`),
  'island-rejection.island.vue': page(`import { watchEffect } from 'vue';
watchEffect(async () => { throw new Error('island-rejection failed'); });`),
};

const files = {
  ...brokenPages,
  ...interruptedPages,
  ...renderedPages,
  'params/[id].vue': page("import { useParams } from '@void/vue';", '<p>{{ useParams().id }}</p>'),
  '_Child.vue': page("const emit = defineEmits(['ready']);\nemit('ready');"),
};

// How often the error of a page is logged, where that isn't once.
const logCounts = new Map([
  ['data.vue', 2],
  ['rejections.vue', 4],
]);

let fixture: IsolatedPlayground;
let viteConfig: string;
let nodeBuild: Promise<unknown> | undefined;

beforeAll(async () => {
  fixture = await createIsolatedPlayground(repository, 'playground/vue-pages');
  await linkNodeServer(fixture.root);
  await Promise.all(
    ['db', 'middleware', 'pages', 'routes'].map(async (path) => {
      await rm(join(fixture.root, path), { recursive: true, force: true });
    }),
  );
  viteConfig = await readFile(join(fixture.root, 'vite.config.ts'), 'utf8');
  // `false` is Vue's default, so this app must behave like one that doesn't set the option.
  await writeFile(
    join(fixture.root, 'app-setup.ts'),
    'export default (app) => { app.config.throwUnhandledErrorInProduction = false; };\n',
  );
  await mkdir(join(fixture.root, 'pages/params'), { recursive: true });
  await Promise.all(
    Object.entries(files).map(async ([name, source]) => {
      await writeFile(join(fixture.root, 'pages', name), source);
    }),
  );
});

afterAll(async () => {
  await fixture?.cleanup();
});

describe.each([
  'dev',
  'preview',
  'preview with appSetup',
  'node',
  'node without NODE_ENV=production',
])('Vue pages without error components (%s)', (mode) => {
  const built = mode !== 'dev';
  const onNode = mode.startsWith('node');
  let server: StartedServer;

  beforeAll(async () => {
    // Vitest sets NODE_ENV to `test`, which selects Vue's development build on Node.
    const production = { ...process.env, NODE_ENV: 'production' };
    const build = () =>
      execFileAsync('vp', ['run', 'build'], {
        cwd: fixture.root,
        stdio: 'pipe',
        env: production,
      });
    await writeFile(
      join(fixture.root, 'vite.config.ts'),
      mode === 'preview with appSetup' ? withAppSetup(viteConfig, './app-setup.ts') : viteConfig,
    );
    if (onNode) {
      // Both Node servers run the same build.
      nodeBuild ??= writeFile(
        join(fixture.root, 'void.config.ts'),
        "import { defineConfig } from 'void/config';\nexport default defineConfig({ target: 'node' });\n",
      ).then(build);
      await nodeBuild;
    } else if (built) {
      await build();
    }
    server = await startServer(
      (port) =>
        onNode
          ? spawnTestServer(process.execPath, ['dist/ssr/index.js'], {
              cwd: fixture.root,
              env: { ...(mode === 'node' ? production : process.env), PORT: String(port) },
            })
          : spawnFixtureServer(fixture.root, built ? 'preview' : 'dev', port),
      30_000,
    );
  }, 60_000);

  afterAll(async () => {
    if (server) {
      await killChild(server.child);
    }
  });

  async function visit(path: string) {
    const response = await fetch(`${server.base}/${path}`, { headers: { Accept: 'text/html' } });
    return { status: response.status, html: await response.text() };
  }

  // An error that is thrown through Vue leaves the failed component current, and then
  // `useParams()` in the next page's template reads its params. `vp dev` has this problem.
  async function expectNextPageToRender() {
    if (built) {
      const { status, html } = await visit('params/next');
      expect(status).toBe(200);
      expect(html).toContain('<p>next</p>');
    }
  }

  // `console.error()` writes an error's stack, and Void's own log entry contains it once.
  async function expectLogs(name: string) {
    if (built) {
      const countLogs = () => server.output().split(`: ${toPath(name)} failed`).length - 1;
      await expect.poll(countLogs, { timeout: 5000 }).toBe(logCounts.get(name) ?? 1);
    }
  }

  const failing = built ? brokenPages : { ...brokenPages, ...interruptedPages };
  const rendered = built ? { ...interruptedPages, ...renderedPages } : renderedPages;

  it.each(Object.entries(failing))('fails %s', async (name, source) => {
    const path = toPath(name);
    const { status, html } = await visit(path);
    await expectNextPageToRender();
    if (source.includes('HTTPException')) {
      expect(status, server.output()).toBe(503);
      expect(html).toBe(`${path} failed`);
    } else {
      expect(status, server.output()).toBe(500);
      expect(html).toContain('data-void-page-error');
      await expectLogs(name);
    }
  });

  it.each(Object.keys(rendered))('renders %s despite its error', async (name) => {
    const path = toPath(name);
    const { status, html } = await visit(path);
    expect(status, server.output()).toBe(200);
    expect(html).toContain('Healthy page');
    expect(html.includes('No chart')).toBe(name === 'fallback.vue');
    await expectNextPageToRender();
    await expectLogs(name);
  });
});

it('fails a static build for the pages without HTML, and writes the others', async () => {
  await writeFile(join(fixture.root, 'vite.config.ts'), viteConfig);
  await writeFile(
    join(fixture.root, 'void.config.ts'),
    "import { defineConfig } from 'void/config';\nexport default defineConfig({ output: 'static' });\n",
  );
  const { status, stderr } = await spawnAsync('vp', ['run', 'build'], {
    cwd: fixture.root,
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'production' },
  });
  expect(status, stderr).toBe(1);
  const failed = [...stderr.matchAll(/^ *\/(\S+): HTTP 50[03]/gm)].map(([, path]) => path);
  expect(failed.sort(), stderr).toEqual(Object.keys(brokenPages).map(toPath).sort());

  const client = join(fixture.root, 'dist/client');
  const written = (await readdir(client)).filter((file) => /(?<!404)\.html$/.test(file));
  const expected = Object.keys({ ...interruptedPages, ...renderedPages });
  expect(written.sort()).toEqual(expected.map((name) => `${toPath(name)}.html`).sort());
  for (const file of written) {
    expect(await readFile(join(client, file), 'utf8'), file).toContain('Healthy page');
  }
});
