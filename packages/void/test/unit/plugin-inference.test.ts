import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { analyzeApplicationSync } from '../../src/application-analysis.ts';
import { LATEST_KNOWN_COMPAT_DATE } from '../../src/cli/wrangler.ts';
import { readConfig } from '../../src/config.ts';
import { voidPlugin } from '../../src/index.ts';
import {
  inferProjectBindings,
  detectFramework,
  detectFrameworkPackage,
} from '../../src/plugin-inference.ts';
import { getHookHandler } from '../helpers/vite-hooks.ts';

const tempDirs: Array<string> = [];

function createTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'void-inference-'));
  tempDirs.push(root);
  mkdirSync(join(root, 'src'), { recursive: true });
  return root;
}

function writeCompatConfig(root: string): void {
  writeFileSync(
    join(root, 'void.json'),
    JSON.stringify({ worker: { compatibility_date: '2026-02-24' } }),
  );
}

describe('inferProjectBindings', () => {
  it('infers namespace auth use across the project without mistaking fetch aliases for auth', () => {
    const root = createTempRoot();
    const file = join(root, 'src/client.ts');
    writeFileSync(file, 'import { type auth, fetch as authFetch } from "void/client";');
    expect(inferProjectBindings(root).needsAuth).toBe(false);
    writeFileSync(file, 'import * as client from "void/client"; client.auth.signOut();');
    expect(inferProjectBindings(root).needsAuth).toBe(true);
  });

  it('retains resources used only through destructuring and bracket access', () => {
    const root = createTempRoot();
    writeFileSync(
      join(root, 'src/handler.ts'),
      `
      export const handler = ({ env: { DB, KV } }) => [DB, KV];
      export const storage = (c) => c.env['STORAGE'];
    `,
    );
    expect(inferProjectBindings(root)).toMatchObject({
      needsD1: true,
      needsKV: true,
      needsR2: true,
    });
    expect(inferProjectBindings(root, { bindings: { db: false, kv: false } })).toMatchObject({
      needsD1: false,
      needsKV: false,
      needsR2: true,
    });
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('infers bindings from src/main.ssr.tsx', () => {
    const root = createTempRoot();
    writeFileSync(
      join(root, 'src', 'main.ssr.tsx'),
      `
      export async function render(request, env) {
        await env.KV.put("k", "v");
        return new Response("ok");
      }
      `,
    );

    expect(inferProjectBindings(root)).toEqual({
      needsD1: false,
      needsKV: true,
      needsR2: false,
      needsAuth: false,
      needsQueues: false,
      needsAI: false,
      needsSandbox: false,
      needsEmail: false,
      needsLive: false,
      needsBrowser: false,
      needsImages: false,
      usesImageOptimizer: false,
    });
  });

  it.each(['ts', 'tsx', 'jsx'])(
    'filters route-only bindings in .%s for the selected environment',
    (ext) => {
      const root = createTempRoot();
      mkdirSync(join(root, 'routes', 'api'), { recursive: true });
      writeFileSync(
        join(root, 'routes', 'api', `debug.dev.${ext}`),
        `
      import { storage } from "void/storage";
      export const GET = async () => Response.json(await storage.list());
      `,
      );
      writeFileSync(
        join(root, 'routes', 'api', `events.dev.ws.${ext}`),
        "import { defineLiveStream } from 'void/live';",
      );

      expect(inferProjectBindings(root, undefined, ['routes']).needsR2).toBe(true);
      expect(inferProjectBindings(root, { environment: 'dev' }, ['routes']).needsR2).toBe(true);
      expect(inferProjectBindings(root, { environment: 'dev' }, ['routes']).needsLive).toBe(true);
      const production = inferProjectBindings(root, { environment: 'prod' }, ['routes']);
      expect(production.needsR2).toBe(false);
      expect(production.needsLive).toBe(false);
    },
  );

  it.each(['tsx', 'jsx'])(
    'infers JSX bindings from .server.%s companions under sourceDir',
    (serverExt) => {
      const root = createTempRoot();
      writeFileSync(join(root, 'void.json'), JSON.stringify({ sourceDir: 'src' }));
      mkdirSync(join(root, 'src/routes'), { recursive: true });
      mkdirSync(join(root, 'src/pages'), { recursive: true });
      writeFileSync(
        join(root, `src/routes/report.prod.${serverExt}`),
        `import { kv } from 'void/kv'; export const GET = () => <p>{kv.get('report')}</p>;`,
      );
      writeFileSync(
        join(root, `src/pages/report.server.${serverExt}`),
        `import { storage } from 'void/storage'; export const loader = () => <p>{storage.list()}</p>;`,
      );

      expect(inferProjectBindings(root, { environment: 'dev' })).toMatchObject({
        needsKV: false,
        needsR2: true,
      });
      expect(inferProjectBindings(root, { environment: 'prod' })).toMatchObject({
        needsKV: true,
        needsR2: true,
      });
    },
  );

  it.each(['', 'src', 'app'])('infers .well-known bindings under sourceDir=%s', (sourceDir) => {
    const root = createTempRoot();
    if (sourceDir) {
      writeFileSync(join(root, 'void.json'), JSON.stringify({ sourceDir }));
    }
    const routesDir = join(root, sourceDir, 'routes', '.well-known');
    mkdirSync(join(routesDir, '_helpers'), { recursive: true });
    writeFileSync(
      join(routesDir, 'status.dev.tsx'),
      "import { kv } from 'void/kv'; export const GET = () => <p>{kv.get('status')}</p>;",
    );
    writeFileSync(
      join(routesDir, 'status.prod.jsx'),
      "import { storage } from 'void/storage'; export const GET = () => <p>{storage.list()}</p>;",
    );
    writeFileSync(
      join(routesDir, 'events.dev.ws.jsx'),
      "import { db } from 'void/db'; export default defineWebSocket({ onMessage: () => <p>{db.select()}</p> });",
    );
    writeFileSync(
      join(routesDir, '_helpers', 'stream.prod.tsx'),
      "import { defineLiveStream } from 'void/live'; export const Stream = () => <p>Stream</p>;",
    );

    expect(inferProjectBindings(root, { environment: 'dev' })).toMatchObject({
      needsKV: true,
      needsR2: false,
      needsD1: true,
      needsLive: true,
    });
    expect(inferProjectBindings(root, { environment: 'prod' })).toMatchObject({
      needsKV: false,
      needsR2: true,
      needsD1: false,
      needsLive: true,
    });
    expect(inferProjectBindings(root)).toMatchObject({
      needsKV: true,
      needsR2: true,
      needsD1: true,
      needsLive: true,
    });
  });

  it('ignores nested node_modules during binding inference', () => {
    const root = createTempRoot();
    const fixture = join(root, 'src', 'fixtures', 'example');
    const dependency = join(fixture, 'node_modules', 'dependency');

    mkdirSync(dependency, { recursive: true });
    writeFileSync(join(fixture, 'app.ts'), "import { kv } from 'void/kv';");
    writeFileSync(join(dependency, 'index.ts'), "import { db } from 'void/db';");

    expect(inferProjectBindings(root)).toMatchObject({ needsKV: true, needsD1: false });
  });

  it('keeps unrelated hidden directories out of .well-known inference', () => {
    const root = createTempRoot();
    for (const directory of [
      'routes/.cache',
      'routes/.well-known/.cache',
      'routes/nested/.well-known',
      'pages/.well-known',
    ]) {
      mkdirSync(join(root, directory), { recursive: true });
      writeFileSync(join(root, directory, 'hidden.tsx'), "import { storage } from 'void/storage';");
    }
    writeFileSync(
      join(root, 'routes/.well-known/status.tsx'),
      "import { kv } from 'void/kv'; export const GET = () => <p>Status</p>;",
    );

    expect(inferProjectBindings(root)).toMatchObject({ needsKV: true, needsR2: false });
    expect(inferProjectBindings(root, undefined, ['pages']).needsKV).toBe(false);
  });

  it('infers .well-known bindings in the configured source fallback with custom scan directories', () => {
    const root = createTempRoot();
    writeFileSync(join(root, 'void.json'), JSON.stringify({ sourceDir: 'app' }));
    mkdirSync(join(root, 'app/routes/.well-known'), { recursive: true });
    writeFileSync(
      join(root, 'app/routes/.well-known/status.prod.jsx'),
      "import { kv } from 'void/kv'; export const GET = () => <p>Status</p>;",
    );

    expect(inferProjectBindings(root, { environment: 'prod' }, ['server']).needsKV).toBe(true);
    expect(inferProjectBindings(root, { environment: 'dev' }, ['server']).needsKV).toBe(false);
  });

  it.each(['tsx', 'jsx'])('keeps bindings from underscored route helpers in .%s', (ext) => {
    const root = createTempRoot();
    mkdirSync(join(root, 'routes/_components'), { recursive: true });
    mkdirSync(join(root, 'routes/components'), { recursive: true });
    writeFileSync(
      join(root, `routes/_components/Toolbar.prod.${ext}`),
      "import { kv } from 'void/kv'; export const Toolbar = () => <p>Toolbar</p>;",
    );
    writeFileSync(
      join(root, `routes/components/_Toolbar.dev.${ext}`),
      "import { storage } from 'void/storage'; export const Toolbar = () => <p>Toolbar</p>;",
    );
    writeFileSync(
      join(root, `routes/_helper.prod.ws.${ext}`),
      "import { db } from 'void/db'; export const helper = () => <p>Helper</p>;",
    );

    for (const environment of ['dev', 'prod'] as const) {
      expect(inferProjectBindings(root, { environment })).toMatchObject({
        needsKV: true,
        needsR2: true,
        needsD1: true,
      });
    }
  });

  it('keeps bindings from non-route files with environment-like suffixes', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'routes'), { recursive: true });
    mkdirSync(join(root, 'queues'), { recursive: true });
    writeFileSync(join(root, 'queues', 'sync.dev.ts'), "import { storage } from 'void/storage';");
    mkdirSync(join(root, 'pages'), { recursive: true });
    writeFileSync(join(root, 'pages', 'helper.dev.server.tsx'), "import { kv } from 'void/kv';");

    const result = inferProjectBindings(root, { environment: 'prod' });
    expect(result.needsR2).toBe(true);
    expect(result.needsKV).toBe(true);
  });

  it('filters Void page files and companions by environment with filterPages', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'pages/_lib'), { recursive: true });
    writeFileSync(join(root, 'pages/debug.dev.tsx'), 'export default () => null;');
    writeFileSync(
      join(root, 'pages/debug.dev.server.ts'),
      "import { db } from 'void/db'; export const loader = () => db.select();",
    );
    writeFileSync(join(root, 'pages/_lib/x.dev.ts'), "import { kv } from 'void/kv';");
    const infer = (environment?: 'dev' | 'prod', filterPages = true) =>
      inferProjectBindings(root, { environment, filterPages }, ['pages']);

    expect(infer('dev').needsD1).toBe(true);
    expect(infer(undefined).needsD1).toBe(true);
    // No binding for a feature only a .dev page uses.
    expect(infer('prod')).toMatchObject({ needsD1: false, needsKV: true });
    // Framework apps own pages/, so their files are not filtered.
    expect(infer('prod', false).needsD1).toBe(true);

    const analyze = (environment: 'dev' | 'prod') =>
      analyzeApplicationSync(root, { config: readConfig(root), environment }).bindings.needsD1;
    expect(analyze('dev')).toBe(true);
    expect(analyze('prod')).toBe(false);
  });

  it('filters a dev-only boundary and its .server companion by environment', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'pages'), { recursive: true });
    writeFileSync(join(root, 'pages/index.tsx'), 'export default () => null;');
    writeFileSync(join(root, 'pages/_error.dev.tsx'), 'export default () => null;');
    writeFileSync(
      join(root, 'pages/_error.dev.server.ts'),
      "import { db } from 'void/db'; export const head = () => ({ title: String(db) });",
    );
    const analyze = (environment: 'dev' | 'prod') =>
      analyzeApplicationSync(root, { config: readConfig(root), environment }).bindings.needsD1;
    expect(analyze('dev')).toBe(true);
    // A production deploy must not provision D1 for a dev-only error page.
    expect(analyze('prod')).toBe(false);
  });

  it('keeps the bindings of .dev page files in a framework app', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'pages'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { nuxt: '1.0.0' } }));
    writeFileSync(join(root, 'pages/debug.dev.vue'), '<template><div /></template>');
    writeFileSync(
      join(root, 'pages/debug.dev.server.ts'),
      "import { db } from 'void/db'; export const loader = () => db.select();",
    );

    expect(detectFramework(root)?.name).toBe('nuxt');
    // Nuxt owns pages/, so a .dev file there is not a Void page and is not filtered.
    expect(
      analyzeApplicationSync(root, { config: readConfig(root), environment: 'prod' }).bindings
        .needsD1,
    ).toBe(true);
  });

  it('detects auth from void/client import with auth specifier in src/', () => {
    const root = createTempRoot();
    writeFileSync(
      join(root, 'src', 'App.tsx'),
      `
      import { auth } from "void/client";
      export default function App() {
        auth.signIn;
      }
      `,
    );

    const result = inferProjectBindings(root);
    expect(result.needsAuth).toBe(true);
  });

  it('detects auth from framework-specific void/client subpaths in src/', () => {
    const root = createTempRoot();
    writeFileSync(
      join(root, 'src', 'App.tsx'),
      `
      import { auth } from "void/client/react";
      export default function App() {
        auth.useSession();
      }
      `,
    );

    const result = inferProjectBindings(root);
    expect(result.needsAuth).toBe(true);
  });

  it('detects live from the documented src/live.ts module', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'routes'), { recursive: true });
    writeFileSync(
      join(root, 'src', 'live.ts'),
      `
      import { defineLiveStream } from "void/live";
      export const live = defineLiveStream({ id: "app" });
      `,
    );
    writeFileSync(
      join(root, 'routes', 'live.ts'),
      `
      import { defineHandler } from "void";
      import { live } from "../src/live";
      export const GET = defineHandler((c) => live.connect(c));
      export const POST = defineHandler((c) => live.control(c));
      `,
    );

    const result = inferProjectBindings(root);
    expect(result.needsLive).toBe(true);
  });

  it('infers resources used only by Durable Object modules', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'durable-objects'), { recursive: true });
    writeFileSync(
      join(root, 'durable-objects', 'agent.ts'),
      `
      import { createAi } from 'void/ai';
      import { createStorage } from 'void/storage';
      export function resources(env) { return [createAi(env), createStorage(env.STORAGE)]; }
    `,
    );
    expect(inferProjectBindings(root)).toMatchObject({
      needsAI: true,
      needsR2: true,
      needsSandbox: false,
    });
    expect(inferProjectBindings(root, undefined, ['durable-objects'])).toMatchObject({
      needsAI: true,
      needsR2: true,
    });
  });

  it('infers bindings from active Workflow definitions and helpers within the selected scan directories', () => {
    const root = createTempRoot();
    const jobs = join(root, 'workflows/order');
    const dependency = join(jobs, 'node_modules/mailer');
    mkdirSync(dependency, { recursive: true });
    writeFileSync(join(dependency, 'index.js'), "import 'void/ai';");
    writeFileSync(
      join(jobs, '_read.cjs'),
      `const { db } = require('void/db');
      const { fetch } = require('void/client');
      exports.read = env => [db, env.STORAGE];
      exports.test = require => require('void/ai');`,
    );
    expect(inferProjectBindings(root).needsD1).toBe(false);
    writeFileSync(
      join(jobs, 'summary.cts'),
      `import { defineWorkflow } from 'void/workflows';
      import { kv } from 'void/kv';
      import { read } from './_read.cjs';
      export default defineWorkflow({ async run(event, step, { env }) { return [kv, read(env)]; } });`,
    );
    writeFileSync(join(root, 'void.json'), JSON.stringify({ sourceDir: 'src' }));
    for (const dirs of [undefined, ['.'], ['workflows/order']]) {
      expect(inferProjectBindings(root, undefined, dirs)).toMatchObject({
        needsKV: true,
        needsR2: true,
        needsD1: true,
        needsAI: false,
        needsAuth: false,
      });
    }
    expect(inferProjectBindings(root, undefined, ['src'])).toMatchObject({
      needsKV: false,
      needsD1: false,
    });
    writeFileSync(join(jobs, '_auth.cjs'), "exports.auth = require('void/client').auth;");
    expect(inferProjectBindings(root).needsAuth).toBe(true);
  });

  it('detects live from a stream module outside the default directories only when scanned', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'routes'), { recursive: true });
    mkdirSync(join(root, 'lib'), { recursive: true });
    writeFileSync(
      join(root, 'lib', 'live.ts'),
      `
      import { defineLiveStream } from "void/live";
      export const live = defineLiveStream({ id: "app" });
      `,
    );
    writeFileSync(
      join(root, 'routes', 'live.ts'),
      `
      import { defineHandler } from "void";
      import { live } from "../lib/live";
      export const GET = defineHandler((c) => live.connect(c));
      `,
    );

    expect(inferProjectBindings(root).needsLive).toBe(false);
    expect(inferProjectBindings(root, undefined, ['routes', 'lib']).needsLive).toBe(true);
  });

  it('detects auth from void/auth import in routes/', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'routes', 'api'), { recursive: true });
    writeFileSync(
      join(root, 'routes', 'api', 'profile.ts'),
      `
      import { requireAuth } from "void/auth";
      export const GET = (c) => {
        const user = requireAuth(c);
        return { user };
      };
      `,
    );

    const result = inferProjectBindings(root);
    expect(result.needsAuth).toBe(true);
  });

  it('does not detect auth from void/client with only fetch', () => {
    const root = createTempRoot();
    writeFileSync(
      join(root, 'src', 'App.tsx'),
      `
      import { fetch } from "void/client";
      export default function App() {
        fetch("/api/hello");
      }
      `,
    );

    const result = inferProjectBindings(root);
    expect(result.needsAuth).toBe(false);
  });

  it('detects bindings from pages/ .server.ts files', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'pages'), { recursive: true });
    writeFileSync(
      join(root, 'pages', 'index.server.ts'),
      `
      import { db } from "void/db";
      export function loader() {
        return db.select().from(users);
      }
      `,
    );

    const result = inferProjectBindings(root);
    expect(result.needsD1).toBe(true);
  });

  it('does not scan src/ twice in framework mode', () => {
    const root = createTempRoot();
    writeFileSync(
      join(root, 'src', 'App.tsx'),
      `
      import { auth } from "void/client";
      `,
    );

    // When scanDirs already includes "src", it should not double-scan
    const result = inferProjectBindings(root, undefined, ['src', 'routes']);
    expect(result.needsAuth).toBe(true);
  });

  it('detects bindings from .astro frontmatter', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'src', 'pages'), { recursive: true });
    writeFileSync(
      join(root, 'src', 'pages', 'smoke.astro'),
      `---
import { db } from "void/db";
import { kv } from "void/kv";
const row = await Astro.locals.runtime.env.DB.prepare("SELECT 1").first();
---
<h1>{row ? "ok" : "none"}</h1>
`,
    );

    const result = inferProjectBindings(root);
    expect(result.needsD1).toBe(true);
    expect(result.needsKV).toBe(true);
  });

  it('ignores env.* references outside Astro frontmatter', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'src', 'pages'), { recursive: true });
    writeFileSync(
      join(root, 'src', 'pages', 'index.astro'),
      `
<script>
  console.log(env.DB);
</script>
`,
    );

    const result = inferProjectBindings(root);
    expect(result.needsD1).toBe(false);
    expect(result.needsKV).toBe(false);
  });
});

describe('inferProjectBindings image usage', () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function writePage(root: string, file: string, code: string): void {
    mkdirSync(join(root, 'pages'), { recursive: true });
    writeFileSync(join(root, 'pages', file), code);
  }

  it('requires the Images binding for Image usage while the optimizer is enabled', () => {
    const root = createTempRoot();
    writePage(
      root,
      'index.tsx',
      `
      import { Image } from "@void/react";
      export default () => <Image src="/hero.png" alt="" width={64} height={64} />;
      `,
    );

    expect(inferProjectBindings(root, { imageOptimizer: true })).toMatchObject({
      needsImages: true,
      usesImageOptimizer: true,
    });
    expect(inferProjectBindings(root, { imageOptimizer: false })).toMatchObject({
      needsImages: false,
      usesImageOptimizer: true,
    });
    expect(inferProjectBindings(root).needsImages).toBe(false);
  });

  it('requires the Images binding for a route that only calls getImageUrl', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'routes', 'og'), { recursive: true });
    writeFileSync(
      join(root, 'routes', 'og', '[slug].ts'),
      `import { html } from 'void/html';
import { getImageUrl, OgImageResponse } from 'void/image';
export const GET = (c) => {
  const cover = getImageUrl({ src: '/cover.jpg', width: 1200, base: c.req.url });
  return new OgImageResponse(html\`<img src="\${cover}" />\`);
};
`,
    );

    expect(inferProjectBindings(root, { imageOptimizer: true })).toMatchObject({
      needsImages: true,
      needsBrowser: true,
      usesImageOptimizer: true,
    });
  });

  it('requires the Images binding for an env.IMAGES read without the optimizer', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'routes', 'api'), { recursive: true });
    writeFileSync(
      join(root, 'routes', 'api', 'thumb.ts'),
      'export const GET = defineHandler((c) => c.env.IMAGES.info(c.req.raw.body));',
    );

    expect(inferProjectBindings(root, { imageOptimizer: false })).toMatchObject({
      needsImages: true,
      usesImageOptimizer: false,
    });
  });

  it('applies inference.bindings.images over the optimizer requirement', () => {
    const root = createTempRoot();
    writePage(root, 'index.tsx', 'import { Image } from "@void/react";');

    expect(
      inferProjectBindings(root, { imageOptimizer: true, bindings: { images: false } }).needsImages,
    ).toBe(false);
    expect(
      inferProjectBindings(root, { imageOptimizer: false, bindings: { images: 'PHOTOS' } })
        .needsImages,
    ).toBe(true);
    expect(
      inferProjectBindings(root, { imageOptimizer: true, bindings: { kv: true } }),
    ).toMatchObject({ needsImages: true, needsKV: true });
  });

  it('reads Vue and Svelte script blocks for image usage', () => {
    const vueRoot = createTempRoot();
    writePage(
      vueRoot,
      'index.vue',
      `<script setup lang="ts">
import { Image } from '@void/vue';
</script>

<template>
  <Image src="/hero.png" alt="" :width="64" :height="64" />
</template>
`,
    );
    const svelteRoot = createTempRoot();
    writePage(
      svelteRoot,
      'index.svelte',
      `<script module lang="ts">
export const prerender = true;
</script>

<script lang="ts">
  import { Image } from '@void/svelte';
</script>

<Image src="/hero.png" alt="" width={64} height={64} />
`,
    );

    for (const root of [vueRoot, svelteRoot]) {
      expect(inferProjectBindings(root, { imageOptimizer: true })).toMatchObject({
        needsImages: true,
        usesImageOptimizer: true,
      });
    }
  });

  it.each([
    [
      'a Vue component tag',
      'index.vue',
      `<script setup lang="ts">
import * as UI from '@void/vue';
</script>

<template>
  <UI.Image src="/hero.png" alt="" :width="64" :height="64" />
</template>
`,
    ],
    [
      'a Svelte component tag',
      'index.svelte',
      `<script module lang="ts">
  import * as UI from '@void/svelte';
</script>

<UI.Image src="/hero.png" alt="" width={64} height={64} />
`,
    ],
    [
      'a Vue template expression',
      'index.vue',
      `<script setup lang="ts">
import * as UI from '@void/vue';
</script>

<template>
  <img v-bind="UI.getImageProps({ src: '/hero.png', alt: '', width: 64, height: 64 }).props" />
</template>
`,
    ],
    [
      'a Svelte markup expression',
      'index.svelte',
      `<script lang="ts">
  import * as UI from '@void/svelte';
</script>

<img {...UI.getImageProps({ src: '/hero.png', alt: '', width: 64, height: 64 }).props} />
`,
    ],
  ])('reads an image export of a namespace import used in %s', (_name, file, code) => {
    const root = createTempRoot();
    writePage(root, file, code);

    expect(inferProjectBindings(root, { imageOptimizer: true })).toMatchObject({
      needsImages: true,
      usesImageOptimizer: true,
    });
  });

  it.each([
    [
      'index.vue',
      `<script setup lang="ts">
import * as UI from '@void/vue';
</script>

<template>
  <UI.Link href="/images">Images</UI.Link>
</template>
`,
    ],
    [
      'index.svelte',
      `<script lang="ts">
  import * as UI from '@void/svelte';
</script>

<UI.Link href="/images">Images</UI.Link>
`,
    ],
  ])('ignores a namespace import whose image exports %s does not use', (file, code) => {
    const root = createTempRoot();
    writePage(root, file, code);

    expect(inferProjectBindings(root, { imageOptimizer: true })).toMatchObject({
      needsImages: false,
      usesImageOptimizer: false,
    });
  });

  it('infers no other bindings from Vue and Svelte files', () => {
    const root = createTempRoot();
    writePage(
      root,
      'index.vue',
      `<script setup lang="ts">
import { db } from 'void/db';
import { Image } from '@void/vue';
const data = await c.env.KV.get('k');
</script>
`,
    );
    writePage(
      root,
      'about.svelte',
      `<script lang="ts">
  import { ai } from 'void/ai';
  const images = env.IMAGES;
</script>
`,
    );

    expect(inferProjectBindings(root)).toEqual({
      needsD1: false,
      needsKV: false,
      needsR2: false,
      needsAuth: false,
      needsQueues: false,
      needsAI: false,
      needsSandbox: false,
      needsEmail: false,
      needsLive: false,
      needsBrowser: false,
      needsImages: true,
      usesImageOptimizer: true,
    });
  });

  it('ignores Vue and Svelte markup outside script blocks', () => {
    const root = createTempRoot();
    writePage(
      root,
      'index.vue',
      `<template>
  <p>import { Image } from '@void/vue'; env.IMAGES</p>
</template>
`,
    );

    expect(inferProjectBindings(root, { imageOptimizer: true })).toMatchObject({
      needsImages: false,
      usesImageOptimizer: false,
    });
  });

  it.each([
    [
      'imports getImageProps from void/image',
      `<script>
import { getImageProps } from 'void/image';
const { props } = getImageProps({ src: '/hero.png', alt: '', width: 64, height: 64 });
</script>

# Title
`,
    ],
    [
      'uses a namespace import of void/image',
      `<script>
import * as img from 'void/image';
img.getImageProps({ src: '/hero.png', alt: '', width: 64, height: 64 });
</script>

# Title
`,
    ],
    [
      'imports getImageProps from an adapter',
      `<script>
import { getImageProps } from '@void/vue';
getImageProps({ src: '/hero.png', alt: '', width: 64, height: 64 });
</script>
`,
    ],
  ])('reads the leading script of a Markdown page that %s', (_name, code) => {
    const root = createTempRoot();
    writePage(root, 'index.md', code);

    expect(inferProjectBindings(root, { imageOptimizer: true })).toMatchObject({
      needsImages: true,
      usesImageOptimizer: true,
    });
  });

  it.each([
    ['with only Markdown images', '# Title\n\n![Hero](/hero.png)\n'],
    [
      'whose script has only an island import',
      `<script>
import Gallery from './Gallery.island.tsx' with { island: 'load' };
</script>

<Gallery />

The Image component and getImageProps are described below.
`,
    ],
    [
      'that shows an image import in a code sample',
      `---
title: Images
---

\`\`\`ts
import { Image } from '@void/react';
\`\`\`
`,
    ],
    [
      'whose namespace import is used only in the body',
      `<script>
import * as img from 'void/image';
console.log(img);
</script>

Call \`img.getImageProps\` to build the attributes.
`,
    ],
    [
      'whose script does not open the file',
      `# Title

<script>
import { getImageProps } from 'void/image';
</script>
`,
    ],
  ])('ignores a Markdown page %s', (_name, code) => {
    const root = createTempRoot();
    writePage(root, 'index.md', code);

    expect(inferProjectBindings(root, { imageOptimizer: true })).toMatchObject({
      needsImages: false,
      usesImageOptimizer: false,
    });
  });

  it('ignores Markdown files outside the pages directory', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(
      join(root, 'src', 'README.md'),
      "<script>\nimport { getImageProps } from 'void/image';\n</script>\n",
    );

    expect(inferProjectBindings(root, { imageOptimizer: true }).usesImageOptimizer).toBe(false);
  });

  it('infers no other bindings from a Markdown page script', () => {
    const root = createTempRoot();
    writePage(
      root,
      'index.md',
      `<script>
import { db } from 'void/db';
import * as img from 'void/image';
img.getImageProps({ src: '/hero.png', alt: '', width: 64, height: 64 });
const images = env.IMAGES;
</script>
`,
    );

    expect(inferProjectBindings(root)).toEqual({
      needsD1: false,
      needsKV: false,
      needsR2: false,
      needsAuth: false,
      needsQueues: false,
      needsAI: false,
      needsSandbox: false,
      needsEmail: false,
      needsLive: false,
      needsBrowser: false,
      needsImages: false,
      usesImageOptimizer: true,
    });
  });

  it('reads a .dev Markdown page only for the dev server', () => {
    const root = createTempRoot();
    writePage(
      root,
      'debug.dev.md',
      "<script>\nimport { getImageProps } from 'void/image';\n</script>\n",
    );
    const uses = (environment: 'dev' | 'prod'): boolean | undefined =>
      inferProjectBindings(root, { environment, filterPages: true }).usesImageOptimizer;

    expect(uses('dev')).toBe(true);
    expect(uses('prod')).toBe(false);
  });
});

describe('detectFramework', () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects vinext-pages when no app/ directory', () => {
    const root = createTempRoot();
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { vinext: '^0.0.5', react: '^19.0.0' } }),
    );
    const result = detectFramework(root);
    expect(result).toEqual({ name: 'vinext-pages', class: 'a' });
  });

  it('detects vinext-app when app/ directory exists', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'app'));
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { vinext: '^0.0.5', react: '^19.0.0' } }),
    );
    const result = detectFramework(root);
    expect(result).toEqual({ name: 'vinext-app', class: 'a' });
  });

  it('detects vinext-pages from devDependencies', () => {
    const root = createTempRoot();
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ devDependencies: { vinext: '^0.0.5' } }),
    );
    const result = detectFramework(root);
    expect(result).toEqual({ name: 'vinext-pages', class: 'a' });
  });

  it.each(['@tanstack/react-start', '@tanstack/solid-start'])(
    'detects tanstack-start from %s',
    (dependency) => {
      const root = createTempRoot();
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ dependencies: { [dependency]: '^1.0.0' } }),
      );
      expect(detectFramework(root)).toEqual({ name: 'tanstack-start', class: 'a' });
      expect(detectFrameworkPackage(root)).toBe(dependency);
    },
  );

  it('lets framework-mode configResolved run without touching websocket TDZ state', () => {
    const root = createTempRoot();
    writeCompatConfig(root);
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { astro: '^5.0.0' } }),
    );

    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      const plugins = voidPlugin();
      const wranglerSyncPlugin = plugins.find((plugin) => plugin.name === 'void:wrangler-sync');
      const configResolved = wranglerSyncPlugin?.configResolved;
      const handler =
        typeof configResolved === 'function' ? configResolved : configResolved?.handler;

      expect(wranglerSyncPlugin).toBeTruthy();
      expect(handler).toBeTypeOf('function');
      expect(() =>
        handler?.call({} as never, { command: 'serve' } as import('vite').ResolvedConfig),
      ).not.toThrow();
    } finally {
      cwd.mockRestore();
    }
  });

  it('does not create void.json during plugin construction', () => {
    const root = createTempRoot();
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      voidPlugin();
      expect(existsSync(join(root, 'void.json'))).toBe(false);
      expect(existsSync(join(root, 'void.config.ts'))).toBe(false);
    } finally {
      cwd.mockRestore();
    }
  });

  it('pins framework default compatibility before syncing wrangler config', async () => {
    const root = createTempRoot();
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { astro: '^5.0.0' } }),
    );
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      const plugins = voidPlugin();
      const compatPlugin = plugins.find((plugin) => plugin.name === 'void:wrangler-compat');
      const config = getHookHandler(compatPlugin?.config);

      expect(compatPlugin).toBeTruthy();
      expect(existsSync(join(root, 'void.config.ts'))).toBe(false);

      await config.call(
        {} as ThisParameterType<typeof config>,
        {},
        { command: 'serve', mode: 'development' },
      );

      // The adapter reads the root Wrangler file by default, so the date and the dev
      // flags land there, not in a new void.config.ts.
      expect(existsSync(join(root, 'void.json'))).toBe(false);
      expect(existsSync(join(root, 'void.config.ts'))).toBe(false);
      expect(existsSync(join(root, '.void-wrangler.jsonc'))).toBe(false);
      expect(JSON.parse(readFileSync(join(root, 'wrangler.jsonc'), 'utf8'))).toMatchObject({
        compatibility_date: LATEST_KNOWN_COMPAT_DATE,
        compatibility_flags: ['nodejs_als'],
      });

      // A second run reads the pinned date and leaves the root file alone.
      const written = readFileSync(join(root, 'wrangler.jsonc'), 'utf8');
      await config.call(
        {} as ThisParameterType<typeof config>,
        {},
        { command: 'serve', mode: 'development' },
      );
      expect(readFileSync(join(root, 'wrangler.jsonc'), 'utf8')).toBe(written);
    } finally {
      cwd.mockRestore();
    }
  });

  it('keeps Nuxt SSR WebSockets on their dedicated port', () => {
    const root = createTempRoot();
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ type: 'module', dependencies: { nuxt: '^4.0.0' } }),
    );
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      const plugins = voidPlugin();
      const compatPlugin = plugins.find(
        (plugin) => plugin.name === 'void:nuxt-vite8-websocket-compat',
      );
      const configResolved = getHookHandler<(config: import('vite').ResolvedConfig) => void>(
        compatPlugin?.configResolved,
      );
      const sharedServer = {};
      const config = {
        build: { ssr: true },
        server: {
          hmr: { port: 24_678, server: sharedServer },
          ws: { port: 24_678, server: sharedServer },
        },
      } as unknown as import('vite').ResolvedConfig;

      configResolved(config);

      expect(config.server.hmr).toMatchObject({ port: 24_678, server: undefined });
      expect(config.server.ws).toMatchObject({ port: 24_678, server: undefined });
    } finally {
      cwd.mockRestore();
    }
  });

  it('persists default compatibility in void.config.ts during build startup', async () => {
    const root = createTempRoot();
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      const plugins = voidPlugin();
      const persistPlugin = plugins.find(
        (plugin) => plugin.name === 'void:wrangler-compat-persist',
      );
      const buildStart = getHookHandler(persistPlugin?.buildStart);

      expect(persistPlugin).toBeTruthy();
      await buildStart.call(
        {} as ThisParameterType<typeof buildStart>,
        {} as Parameters<typeof buildStart>[0],
      );
      expect(existsSync(join(root, 'void.json'))).toBe(false);
      expect(existsSync(join(root, 'wrangler.jsonc'))).toBe(false);
      expect(readConfig(root)).toEqual({
        worker: { compatibility_date: LATEST_KNOWN_COMPAT_DATE },
      });
    } finally {
      cwd.mockRestore();
    }
  });

  it.each([
    { kind: 'default worker builds', dependencies: undefined, compat: true },
    {
      kind: 'class A frameworks',
      dependencies: { '@tanstack/react-start': '^1.0.0' },
      compat: true,
    },
    { kind: 'class B/C server builds', dependencies: { '@sveltejs/kit': '^2.0.0' }, compat: false },
  ])('externalizes Cloudflare builtins for $kind', async ({ dependencies, compat }) => {
    const root = createTempRoot();
    if (compat) {
      writeCompatConfig(root);
    }
    if (dependencies) {
      writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies }));
    }
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      const plugins = voidPlugin();
      const externalPlugin = plugins.find(
        (plugin) => plugin.name === 'void:cloudflare-builtins-external',
      );
      const config = getHookHandler(externalPlugin?.config);

      expect(externalPlugin).toBeTruthy();
      const result = await config.call(
        {} as ThisParameterType<typeof config>,
        {},
        { command: 'build', mode: 'production' },
      );
      const rootExternal = result?.build?.rollupOptions?.external as Array<unknown>;
      expect(rootExternal).toBeTruthy();
      expect(
        rootExternal.some((value) => value instanceof RegExp && value.test('cloudflare:workers')),
      ).toBe(true);
      expect(result?.environments).toBeUndefined();
    } finally {
      cwd.mockRestore();
    }
  });

  it('fails client builds that import server-only state runtimes', () => {
    const root = createTempRoot();
    writeCompatConfig(root);
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      const plugins = voidPlugin();
      const stubsPlugin = plugins.find((plugin) => plugin.name === 'void:client-stubs');
      const resolveId = getHookHandler(stubsPlugin?.resolveId) as (
        this: { environment?: { name?: string }; error(message: string): never },
        id: string,
      ) => string | undefined;

      for (const id of ['void/live', 'void/durable', 'void/workflows']) {
        expect(() =>
          resolveId.call(
            {
              environment: { name: 'client' },
              error(message: string): never {
                throw new Error(message);
              },
            },
            id,
          ),
        ).toThrow(id + ' is server-only');
      }
    } finally {
      cwd.mockRestore();
    }
  });

  it('does not add Cloudflare builtin externalization for node targets', () => {
    const root = createTempRoot();
    writeFileSync(join(root, 'void.json'), JSON.stringify({ target: 'node' }));

    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      const plugins = voidPlugin();
      expect(plugins.some((plugin) => plugin.name === 'void:cloudflare-builtins-external')).toBe(
        false,
      );
    } finally {
      cwd.mockRestore();
    }
  });

  it('wires void/live for explicit Cloudflare targets', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'routes'), { recursive: true });
    writeFileSync(join(root, 'void.json'), JSON.stringify({ target: 'cloudflare' }));
    writeFileSync(
      join(root, 'src', 'live.ts'),
      `
      import { defineLiveStream } from "void/live";
      export const live = defineLiveStream({ id: "app" });
      `,
    );
    writeFileSync(
      join(root, 'routes', 'live.ts'),
      `
      import { defineHandler } from "void";
      import { live } from "../src/live";
      export const GET = defineHandler((c) => live.connect(c));
      export const POST = defineHandler((c) => live.control(c));
      `,
    );

    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      voidPlugin();
      const entry = readFileSync(join(root, '.void', 'entry.ts'), 'utf8');
      expect(entry).toContain('VoidLiveStreamDurableObject');
      expect(entry).toContain('export { VoidLiveStreamDurableObject };');
      expect(entry).toContain('__setLiveBindingName("VOID_LIVE");');
    } finally {
      cwd.mockRestore();
    }
  });

  it('exports convention-based typed Durable Objects from the worker entry', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'routes'), { recursive: true });
    mkdirSync(join(root, 'durable-objects'), { recursive: true });
    writeFileSync(join(root, 'routes', 'index.ts'), 'export const GET = () => new Response("ok");');
    writeFileSync(
      join(root, 'durable-objects', 'shopping-cart.ts'),
      'export default { class: class ShoppingCart {}, __bind() {} }',
    );
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      voidPlugin();
      const entry = readFileSync(join(root, '.void', 'entry.ts'), 'utf8');
      expect(entry).toContain('/durable-objects/shopping-cart.ts');
      expect(entry).toContain('__voidDurableObject0.__bind("SHOPPING_CART")');
      expect(entry).toContain(
        'export const ShoppingCartDurableObject = __voidDurableObject0.class',
      );
    } finally {
      cwd.mockRestore();
    }
  });

  it.each([
    ['package.json', { dependencies: { '@sveltejs/kit': '^2.0.0' } }, 'framework adapter mode'],
    ['void.json', { target: 'node' }, 'requires target: "cloudflare"'],
  ] as const)(
    'rejects Workflows on unsupported targets configured by %s',
    (config, settings, error) => {
      const root = createTempRoot();
      writeFileSync(join(root, config), JSON.stringify(settings));
      const dir = join(root, 'workflows');
      mkdirSync(dir);
      const file = join(dir, 'job.ts');
      writeFileSync(file, 'export const run = () => {};');
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
      try {
        expect(() => voidPlugin()).not.toThrow();
        writeFileSync(
          file,
          "import { defineWorkflow } from 'void/workflows'; export default defineWorkflow({ async run() {} });",
        );
        expect(() => voidPlugin()).toThrow(error);
      } finally {
        cwd.mockRestore();
      }
    },
  );

  it('rejects typed Durable Object modules in framework adapter mode', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'durable-objects'), { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { '@sveltejs/kit': '^2.0.0' } }),
    );
    writeFileSync(
      join(root, 'durable-objects', 'counter.ts'),
      'export default { class: class Counter {}, __bind() {} }',
    );
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      expect(() => voidPlugin()).toThrow(
        'durable-objects/ is currently supported in Void apps only',
      );
    } finally {
      cwd.mockRestore();
    }
  });

  it('rejects void/live on non-Cloudflare targets', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'routes'), { recursive: true });
    writeFileSync(join(root, 'void.json'), JSON.stringify({ target: 'node' }));
    writeFileSync(
      join(root, 'routes', 'live.ts'),
      `
      import { defineLiveStream } from "void/live";
      export const live = defineLiveStream({ id: "app" });
      `,
    );

    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      expect(() => voidPlugin()).toThrow('void/live requires target: "cloudflare"');
    } finally {
      cwd.mockRestore();
    }
  });

  // Inbound handlers compile through `routingPlugin`, which the framework
  // branches never install. Without this guard the build succeeds and every
  // handler in `email/` is dead code.
  it('rejects an email/ handler directory in framework adapter mode', () => {
    const root = createTempRoot();
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { '@sveltejs/kit': '^2.0.0' } }),
    );
    mkdirSync(join(root, 'email'), { recursive: true });
    writeFileSync(
      join(root, 'email', '_default.ts'),
      `
      import { defineEmail } from "void/email";
      export default defineEmail(async () => {});
      `,
    );

    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      expect(() => voidPlugin()).toThrow(
        'email: inbound email handlers are only supported in Void apps',
      );
    } finally {
      cwd.mockRestore();
    }
  });

  // `compileNodeApp` never imports `__emailHandler`, so on `node`/`bun`/`deno`
  // an `email/` directory compiled cleanly into a bundle that could not
  // receive mail. Same shape as the live / sandbox / durable-objects guards
  // in the node-target branch.
  for (const target of ['node', 'bun', 'deno'] as const) {
    it(`rejects an email/ handler directory with target: "${target}"`, () => {
      const root = createTempRoot();
      mkdirSync(join(root, 'routes'), { recursive: true });
      mkdirSync(join(root, 'email'), { recursive: true });
      writeFileSync(join(root, 'void.json'), JSON.stringify({ target }));
      writeFileSync(
        join(root, 'routes', 'index.ts'),
        'export const GET = () => new Response("ok");',
      );
      writeFileSync(
        join(root, 'email', '_default.ts'),
        `
        import { defineEmail } from "void/email";
        export default defineEmail(async () => {});
        `,
      );

      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

      try {
        expect(() => voidPlugin()).toThrow(
          `email: inbound email handlers (email/) require target: "cloudflare". They are not available with target: '${target}'.`,
        );
      } finally {
        cwd.mockRestore();
      }
    });
  }

  it('still builds a non-Cloudflare target without an email/ directory', () => {
    const root = createTempRoot();
    mkdirSync(join(root, 'routes'), { recursive: true });
    writeFileSync(join(root, 'void.json'), JSON.stringify({ target: 'node' }));
    writeFileSync(join(root, 'routes', 'index.ts'), 'export const GET = () => new Response("ok");');

    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      expect(() => voidPlugin()).not.toThrow();
    } finally {
      cwd.mockRestore();
    }
  });

  // Outbound is a binding, not a compiled export, so it stays supported.
  it('allows sendEmail without an email/ directory in framework adapter mode', () => {
    const root = createTempRoot();
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { '@sveltejs/kit': '^2.0.0' } }),
    );
    writeFileSync(
      join(root, 'src', 'mailer.ts'),
      `
      import { sendEmail } from "void/email";
      export const send = () => sendEmail({ to: "a@b.dev", subject: "x", text: "y" });
      `,
    );

    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      expect(() => voidPlugin()).not.toThrow();
    } finally {
      cwd.mockRestore();
    }
  });

  it('rejects void/live in framework adapter mode', () => {
    const root = createTempRoot();
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { '@sveltejs/kit': '^2.0.0' } }),
    );
    writeFileSync(
      join(root, 'src', 'live.ts'),
      `
      import { defineLiveStream } from "void/live";
      export const live = defineLiveStream({ id: "app" });
      `,
    );

    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      expect(() => voidPlugin()).toThrow('void/live is currently supported in Void apps only');
    } finally {
      cwd.mockRestore();
    }
  });
});
