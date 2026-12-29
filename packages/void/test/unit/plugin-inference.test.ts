import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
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

async function createTempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-inference-'));
  tempDirs.push(root);
  await mkdir(join(root, 'src'), { recursive: true });
  return root;
}

async function writeCompatConfig(root: string): Promise<void> {
  await writeFile(
    join(root, 'void.json'),
    JSON.stringify({ worker: { compatibility_date: '2026-02-24' } }),
  );
}

describe('inferProjectBindings', () => {
  it('infers bindings used only in named Worker exports', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'worker.exports.ts'),
      "import { kv } from 'void/kv'; export class Greeting { hello() { return kv.get('message'); } }",
    );
    expect(inferProjectBindings(root).needsKV).toBe(true);
  });

  it('infers namespace auth use across the project without mistaking fetch aliases for auth', async () => {
    const root = await createTempRoot();
    const file = join(root, 'src/client.ts');
    await writeFile(file, 'import { type auth, fetch as authFetch } from "void/client";');
    expect(inferProjectBindings(root).needsAuth).toBe(false);
    await writeFile(file, 'import * as client from "void/client"; client.auth.signOut();');
    expect(inferProjectBindings(root).needsAuth).toBe(true);
  });

  it('retains resources used only through destructuring and bracket access', async () => {
    const root = await createTempRoot();
    await writeFile(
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

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('infers bindings from src/main.ssr.tsx', async () => {
    const root = await createTempRoot();
    await writeFile(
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
    });
  });

  it.each(['ts', 'tsx', 'jsx'])(
    'filters route-only bindings in .%s for the selected environment',
    async (ext) => {
      const root = await createTempRoot();
      await mkdir(join(root, 'routes', 'api'), { recursive: true });
      await writeFile(
        join(root, 'routes', 'api', `debug.dev.${ext}`),
        `
      import { storage } from "void/storage";
      export const GET = async () => Response.json(await storage.list());
      `,
      );
      await writeFile(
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
    async (serverExt) => {
      const root = await createTempRoot();
      await writeFile(join(root, 'void.json'), JSON.stringify({ sourceDir: 'src' }));
      await mkdir(join(root, 'src/routes'), { recursive: true });
      await mkdir(join(root, 'src/pages'), { recursive: true });
      await writeFile(
        join(root, `src/routes/report.prod.${serverExt}`),
        `import { kv } from 'void/kv'; export const GET = () => <p>{kv.get('report')}</p>;`,
      );
      await writeFile(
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

  it.each(['', 'src', 'app'])(
    'infers .well-known bindings under sourceDir=%s',
    async (sourceDir) => {
      const root = await createTempRoot();
      if (sourceDir) {
        await writeFile(join(root, 'void.json'), JSON.stringify({ sourceDir }));
      }
      const routesDir = join(root, sourceDir, 'routes', '.well-known');
      await mkdir(join(routesDir, '_helpers'), { recursive: true });
      await writeFile(
        join(routesDir, 'status.dev.tsx'),
        "import { kv } from 'void/kv'; export const GET = () => <p>{kv.get('status')}</p>;",
      );
      await writeFile(
        join(routesDir, 'status.prod.jsx'),
        "import { storage } from 'void/storage'; export const GET = () => <p>{storage.list()}</p>;",
      );
      await writeFile(
        join(routesDir, 'events.dev.ws.jsx'),
        "import { db } from 'void/db'; export default defineWebSocket({ onMessage: () => <p>{db.select()}</p> });",
      );
      await writeFile(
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
    },
  );

  it('ignores nested node_modules during binding inference', async () => {
    const root = await createTempRoot();
    const fixture = join(root, 'src', 'fixtures', 'example');
    const dependency = join(fixture, 'node_modules', 'dependency');

    await mkdir(dependency, { recursive: true });
    await writeFile(join(fixture, 'app.ts'), "import { kv } from 'void/kv';");
    await writeFile(join(dependency, 'index.ts'), "import { db } from 'void/db';");

    expect(inferProjectBindings(root)).toMatchObject({ needsKV: true, needsD1: false });
  });

  it('keeps unrelated hidden directories out of .well-known inference', async () => {
    const root = await createTempRoot();
    await Promise.all(
      [
        'routes/.cache',
        'routes/.well-known/.cache',
        'routes/nested/.well-known',
        'pages/.well-known',
      ].map(async (directory) => {
        await mkdir(join(root, directory), { recursive: true });
        await writeFile(
          join(root, directory, 'hidden.tsx'),
          "import { storage } from 'void/storage';",
        );
      }),
    );
    await writeFile(
      join(root, 'routes/.well-known/status.tsx'),
      "import { kv } from 'void/kv'; export const GET = () => <p>Status</p>;",
    );

    expect(inferProjectBindings(root)).toMatchObject({ needsKV: true, needsR2: false });
    expect(inferProjectBindings(root, undefined, ['pages']).needsKV).toBe(false);
  });

  it('infers .well-known bindings in the configured source fallback with custom scan directories', async () => {
    const root = await createTempRoot();
    await writeFile(join(root, 'void.json'), JSON.stringify({ sourceDir: 'app' }));
    await mkdir(join(root, 'app/routes/.well-known'), { recursive: true });
    await writeFile(
      join(root, 'app/routes/.well-known/status.prod.jsx'),
      "import { kv } from 'void/kv'; export const GET = () => <p>Status</p>;",
    );

    expect(inferProjectBindings(root, { environment: 'prod' }, ['server']).needsKV).toBe(true);
    expect(inferProjectBindings(root, { environment: 'dev' }, ['server']).needsKV).toBe(false);
  });

  it.each(['tsx', 'jsx'])('keeps bindings from underscored route helpers in .%s', async (ext) => {
    const root = await createTempRoot();
    await mkdir(join(root, 'routes/_components'), { recursive: true });
    await mkdir(join(root, 'routes/components'), { recursive: true });
    await writeFile(
      join(root, `routes/_components/Toolbar.prod.${ext}`),
      "import { kv } from 'void/kv'; export const Toolbar = () => <p>Toolbar</p>;",
    );
    await writeFile(
      join(root, `routes/components/_Toolbar.dev.${ext}`),
      "import { storage } from 'void/storage'; export const Toolbar = () => <p>Toolbar</p>;",
    );
    await writeFile(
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

  it('keeps bindings from non-route files with environment-like suffixes', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'routes'), { recursive: true });
    await mkdir(join(root, 'queues'), { recursive: true });
    await writeFile(join(root, 'queues', 'sync.dev.ts'), "import { storage } from 'void/storage';");
    await mkdir(join(root, 'pages'), { recursive: true });
    await writeFile(join(root, 'pages', 'helper.dev.server.tsx'), "import { kv } from 'void/kv';");

    const result = inferProjectBindings(root, { environment: 'prod' });
    expect(result.needsR2).toBe(true);
    expect(result.needsKV).toBe(true);
  });

  it('filters Void page files and companions by environment with filterPages', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'pages/_lib'), { recursive: true });
    await writeFile(join(root, 'pages/debug.dev.tsx'), 'export default () => null;');
    await writeFile(
      join(root, 'pages/debug.dev.server.ts'),
      "import { db } from 'void/db'; export const loader = () => db.select();",
    );
    await writeFile(join(root, 'pages/_lib/x.dev.ts'), "import { kv } from 'void/kv';");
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

  it('filters a dev-only boundary and its .server companion by environment', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'pages'), { recursive: true });
    await writeFile(join(root, 'pages/index.tsx'), 'export default () => null;');
    await writeFile(join(root, 'pages/_error.dev.tsx'), 'export default () => null;');
    await writeFile(
      join(root, 'pages/_error.dev.server.ts'),
      "import { db } from 'void/db'; export const head = () => ({ title: String(db) });",
    );
    const analyze = (environment: 'dev' | 'prod') =>
      analyzeApplicationSync(root, { config: readConfig(root), environment }).bindings.needsD1;
    expect(analyze('dev')).toBe(true);
    // A production deploy must not provision D1 for a dev-only error page.
    expect(analyze('prod')).toBe(false);
  });

  it('keeps the bindings of .dev page files in a framework app', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'pages'), { recursive: true });
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { nuxt: '1.0.0' } }),
    );
    await writeFile(join(root, 'pages/debug.dev.vue'), '<template><div /></template>');
    await writeFile(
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

  it('detects auth from void/client import with auth specifier in src/', async () => {
    const root = await createTempRoot();
    await writeFile(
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

  it('detects auth from framework-specific void/client subpaths in src/', async () => {
    const root = await createTempRoot();
    await writeFile(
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

  it('detects live from the documented src/live.ts module', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'routes'), { recursive: true });
    await writeFile(
      join(root, 'src', 'live.ts'),
      `
      import { defineLiveStream } from "void/live";
      export const live = defineLiveStream({ id: "app" });
      `,
    );
    await writeFile(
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

  it('infers resources used only by Durable Object modules', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'durable-objects'), { recursive: true });
    await writeFile(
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

  it('infers bindings from active Workflow definitions and helpers within the selected scan directories', async () => {
    const root = await createTempRoot();
    const jobs = join(root, 'workflows/order');
    const dependency = join(jobs, 'node_modules/mailer');
    await mkdir(dependency, { recursive: true });
    await writeFile(join(dependency, 'index.js'), "import 'void/ai';");
    await writeFile(
      join(jobs, '_read.cjs'),
      `const { db } = require('void/db');
      const { fetch } = require('void/client');
      exports.read = env => [db, env.STORAGE];
      exports.test = require => require('void/ai');`,
    );
    expect(inferProjectBindings(root).needsD1).toBe(false);
    await writeFile(
      join(jobs, 'summary.cts'),
      `import { defineWorkflow } from 'void/workflows';
      import { kv } from 'void/kv';
      import { read } from './_read.cjs';
      export default defineWorkflow({ async run(event, step, { env }) { return [kv, read(env)]; } });`,
    );
    await writeFile(join(root, 'void.json'), JSON.stringify({ sourceDir: 'src' }));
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
    await writeFile(join(jobs, '_auth.cjs'), "exports.auth = require('void/client').auth;");
    expect(inferProjectBindings(root).needsAuth).toBe(true);
  });

  it('detects live from a stream module outside the default directories only when scanned', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'routes'), { recursive: true });
    await mkdir(join(root, 'lib'), { recursive: true });
    await writeFile(
      join(root, 'lib', 'live.ts'),
      `
      import { defineLiveStream } from "void/live";
      export const live = defineLiveStream({ id: "app" });
      `,
    );
    await writeFile(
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

  it('detects auth from void/auth import in routes/', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'routes', 'api'), { recursive: true });
    await writeFile(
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

  it('does not detect auth from void/client with only fetch', async () => {
    const root = await createTempRoot();
    await writeFile(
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

  it('detects bindings from pages/ .server.ts files', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'pages'), { recursive: true });
    await writeFile(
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

  it('does not scan src/ twice in framework mode', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'src', 'App.tsx'),
      `
      import { auth } from "void/client";
      `,
    );

    // When scanDirs already includes "src", it should not double-scan
    const result = inferProjectBindings(root, undefined, ['src', 'routes']);
    expect(result.needsAuth).toBe(true);
  });

  it('detects bindings from .astro frontmatter', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'src', 'pages'), { recursive: true });
    await writeFile(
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

  it('ignores env.* references outside Astro frontmatter', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'src', 'pages'), { recursive: true });
    await writeFile(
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

describe('detectFramework', () => {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('detects vinext-pages when no app/ directory', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { vinext: '^0.0.5', react: '^19.0.0' } }),
    );
    const result = detectFramework(root);
    expect(result).toEqual({ name: 'vinext-pages', class: 'a' });
  });

  it('detects vinext-app when app/ directory exists', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'app'));
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { vinext: '^0.0.5', react: '^19.0.0' } }),
    );
    const result = detectFramework(root);
    expect(result).toEqual({ name: 'vinext-app', class: 'a' });
  });

  it('detects vinext-pages from devDependencies', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ devDependencies: { vinext: '^0.0.5' } }),
    );
    const result = detectFramework(root);
    expect(result).toEqual({ name: 'vinext-pages', class: 'a' });
  });

  it.each(['@tanstack/react-start', '@tanstack/solid-start'])(
    'detects tanstack-start from %s',
    async (dependency) => {
      const root = await createTempRoot();
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ dependencies: { [dependency]: '^1.0.0' } }),
      );
      expect(detectFramework(root)).toEqual({ name: 'tanstack-start', class: 'a' });
      expect(detectFrameworkPackage(root)).toBe(dependency);
    },
  );

  it('detects solid-start from inference.framework', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ devDependencies: { '@solidjs/vite-plugin': '^3.0.1' } }),
    );
    expect(detectFramework(root)).toBeUndefined();
    await writeFile(
      join(root, 'void.config.ts'),
      "export default { inference: { framework: 'solid-start' } };\n",
    );
    expect(detectFramework(root)).toEqual({ name: 'solid-start', class: 'a' });
  });

  it('prefers inference.framework over a framework package', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { '@tanstack/solid-start': '^1.0.0' } }),
    );
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({ inference: { framework: 'solid-start' } }),
    );
    expect(detectFramework(root)).toEqual({ name: 'solid-start', class: 'a' });
  });

  it('reports a void.config.ts that fails to load', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { '@react-router/dev': '^7.0.0' } }),
    );
    await writeFile(join(root, 'void.config.ts'), 'export default {\n');
    expect(() => detectFramework(root)).toThrow();
  });

  it('lets framework-mode configResolved run without touching websocket TDZ state', async () => {
    const root = await createTempRoot();
    await writeCompatConfig(root);
    await writeFile(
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

  it('does not create void.json during plugin construction', async () => {
    const root = await createTempRoot();
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      voidPlugin();
      expect(await pathExists(join(root, 'void.json'))).toBe(false);
      expect(await pathExists(join(root, 'void.config.ts'))).toBe(false);
    } finally {
      cwd.mockRestore();
    }
  });

  it('pins framework default compatibility before syncing wrangler config', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { astro: '^5.0.0' } }),
    );
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      const plugins = voidPlugin();
      const compatPlugin = plugins.find((plugin) => plugin.name === 'void:wrangler-compat');
      const config = getHookHandler(compatPlugin?.config);

      expect(compatPlugin).toBeTruthy();
      expect(await pathExists(join(root, 'void.config.ts'))).toBe(false);

      await config.call(
        {} as ThisParameterType<typeof config>,
        {},
        { command: 'serve', mode: 'development' },
      );

      // The adapter reads the root Wrangler file by default, so the date and the dev
      // flags land there, not in a new void.config.ts.
      expect(await pathExists(join(root, 'void.json'))).toBe(false);
      expect(await pathExists(join(root, 'void.config.ts'))).toBe(false);
      expect(await pathExists(join(root, '.void-wrangler.jsonc'))).toBe(false);
      expect(JSON.parse(await readFile(join(root, 'wrangler.jsonc'), 'utf8'))).toMatchObject({
        compatibility_date: LATEST_KNOWN_COMPAT_DATE,
        compatibility_flags: ['nodejs_als'],
      });

      // A second run reads the pinned date and leaves the root file alone.
      const written = await readFile(join(root, 'wrangler.jsonc'), 'utf8');
      await config.call(
        {} as ThisParameterType<typeof config>,
        {},
        { command: 'serve', mode: 'development' },
      );
      expect(await readFile(join(root, 'wrangler.jsonc'), 'utf8')).toBe(written);
    } finally {
      cwd.mockRestore();
    }
  });

  it('syncs worker compatibility flags into the framework Cloudflare config', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { astro: '^5.0.0' } }),
    );
    await writeFile(
      join(root, 'void.config.ts'),
      `export default {
  worker: {
    compatibility_date: '2026-03-24',
    compatibility_flags: ['nodejs_compat'],
  },
};
`,
    );
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      const plugins = voidPlugin();
      const compatPlugin = plugins.find((plugin) => plugin.name === 'void:wrangler-compat');
      const config = getHookHandler(compatPlugin?.config);

      await config.call(
        {} as ThisParameterType<typeof config>,
        {},
        { command: 'serve', mode: 'development' },
      );

      expect(JSON.parse(await readFile(join(root, '.void-wrangler.jsonc'), 'utf8'))).toMatchObject({
        compatibility_date: '2026-03-24',
        compatibility_flags: expect.arrayContaining(['nodejs_compat', 'nodejs_als']),
      });
    } finally {
      cwd.mockRestore();
    }
  });

  it('does not add nodejs_als during a build with no explicit flags', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { nuxt: '^4.0.0' } }),
    );
    await writeFile(
      join(root, 'void.config.ts'),
      `export default {
  worker: { compatibility_date: '2026-03-24' },
};
`,
    );
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      const plugins = voidPlugin();
      const compatPlugin = plugins.find((plugin) => plugin.name === 'void:wrangler-compat');
      const config = getHookHandler(compatPlugin?.config);

      await config.call(
        {} as ThisParameterType<typeof config>,
        {},
        { command: 'build', mode: 'production' },
      );

      expect(JSON.parse(await readFile(join(root, '.void-wrangler.jsonc'), 'utf8'))).toEqual({
        compatibility_date: '2026-03-24',
      });
    } finally {
      cwd.mockRestore();
    }
  });

  it('syncs explicit worker flags during a build without adding nodejs_als', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { nuxt: '^4.0.0' } }),
    );
    await writeFile(
      join(root, 'void.config.ts'),
      `export default {
  worker: {
    compatibility_date: '2026-03-24',
    compatibility_flags: ['nodejs_compat'],
  },
};
`,
    );
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      const plugins = voidPlugin();
      const compatPlugin = plugins.find((plugin) => plugin.name === 'void:wrangler-compat');
      const config = getHookHandler(compatPlugin?.config);

      await config.call(
        {} as ThisParameterType<typeof config>,
        {},
        { command: 'build', mode: 'production' },
      );

      expect(JSON.parse(await readFile(join(root, '.void-wrangler.jsonc'), 'utf8'))).toEqual({
        compatibility_date: '2026-03-24',
        compatibility_flags: ['nodejs_compat'],
      });
    } finally {
      cwd.mockRestore();
    }
  });

  it('adds nodejs_als during an Astro build with no explicit flags', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { astro: '^5.0.0' } }),
    );
    await writeFile(
      join(root, 'void.config.ts'),
      `export default {
  worker: { compatibility_date: '2026-03-24' },
};
`,
    );
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      const plugins = voidPlugin();
      const compatPlugin = plugins.find((plugin) => plugin.name === 'void:wrangler-compat');
      const config = getHookHandler(compatPlugin?.config);

      await config.call(
        {} as ThisParameterType<typeof config>,
        {},
        { command: 'build', mode: 'production' },
      );

      expect(JSON.parse(await readFile(join(root, '.void-wrangler.jsonc'), 'utf8'))).toEqual({
        compatibility_date: '2026-03-24',
        compatibility_flags: ['nodejs_als'],
      });
    } finally {
      cwd.mockRestore();
    }
  });

  it('keeps Nuxt SSR WebSockets on their dedicated port', async () => {
    const root = await createTempRoot();
    await writeFile(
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
    const root = await createTempRoot();
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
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
      expect(await pathExists(join(root, 'void.json'))).toBe(false);
      expect(await pathExists(join(root, 'wrangler.jsonc'))).toBe(false);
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
    const root = await createTempRoot();
    if (compat) {
      await writeCompatConfig(root);
    }
    if (dependencies) {
      await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies }));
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

  it('fails client builds that import server-only state runtimes', async () => {
    const root = await createTempRoot();
    await writeCompatConfig(root);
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

  it('does not add Cloudflare builtin externalization for node targets', async () => {
    const root = await createTempRoot();
    await writeFile(join(root, 'void.json'), JSON.stringify({ target: 'node' }));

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

  it('wires void/live for explicit Cloudflare targets', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'routes'), { recursive: true });
    await writeFile(join(root, 'void.json'), JSON.stringify({ target: 'cloudflare' }));
    await writeFile(
      join(root, 'src', 'live.ts'),
      `
      import { defineLiveStream } from "void/live";
      export const live = defineLiveStream({ id: "app" });
      `,
    );
    await writeFile(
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
      const entry = await readFile(join(root, '.void', 'entry.ts'), 'utf8');
      expect(entry).toContain('VoidLiveStreamDurableObject');
      expect(entry).toContain('export { VoidLiveStreamDurableObject };');
      expect(entry).toContain('__setLiveBindingName("VOID_LIVE");');
    } finally {
      cwd.mockRestore();
    }
  });

  it('exports convention-based typed Durable Objects from the worker entry', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'routes'), { recursive: true });
    await mkdir(join(root, 'durable-objects'), { recursive: true });
    await writeFile(
      join(root, 'routes', 'index.ts'),
      'export const GET = () => new Response("ok");',
    );
    await writeFile(
      join(root, 'durable-objects', 'shopping-cart.ts'),
      'export default { class: class ShoppingCart {}, __bind() {} }',
    );
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      voidPlugin();
      const entry = await readFile(join(root, '.void', 'entry.ts'), 'utf8');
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
    async (config, settings, error) => {
      const root = await createTempRoot();
      await writeFile(join(root, config), JSON.stringify(settings));
      const dir = join(root, 'workflows');
      await mkdir(dir);
      const file = join(dir, 'job.ts');
      await writeFile(file, 'export const run = () => {};');
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
      try {
        expect(() => voidPlugin()).not.toThrow();
        await writeFile(
          file,
          "import { defineWorkflow } from 'void/workflows'; export default defineWorkflow({ async run() {} });",
        );
        expect(() => voidPlugin()).toThrow(error);
      } finally {
        cwd.mockRestore();
      }
    },
  );

  it('rejects typed Durable Object modules in framework adapter mode', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'durable-objects'), { recursive: true });
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { '@sveltejs/kit': '^2.0.0' } }),
    );
    await writeFile(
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

  it('rejects void/live on non-Cloudflare targets', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'routes'), { recursive: true });
    await writeFile(join(root, 'void.json'), JSON.stringify({ target: 'node' }));
    await writeFile(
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
  it('rejects an email/ handler directory in framework adapter mode', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { '@sveltejs/kit': '^2.0.0' } }),
    );
    await mkdir(join(root, 'email'), { recursive: true });
    await writeFile(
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
    it(`rejects an email/ handler directory with target: "${target}"`, async () => {
      const root = await createTempRoot();
      await mkdir(join(root, 'routes'), { recursive: true });
      await mkdir(join(root, 'email'), { recursive: true });
      await writeFile(join(root, 'void.json'), JSON.stringify({ target }));
      await writeFile(
        join(root, 'routes', 'index.ts'),
        'export const GET = () => new Response("ok");',
      );
      await writeFile(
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

  it('still builds a non-Cloudflare target without an email/ directory', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'routes'), { recursive: true });
    await writeFile(join(root, 'void.json'), JSON.stringify({ target: 'node' }));
    await writeFile(
      join(root, 'routes', 'index.ts'),
      'export const GET = () => new Response("ok");',
    );

    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);

    try {
      expect(() => voidPlugin()).not.toThrow();
    } finally {
      cwd.mockRestore();
    }
  });

  // Outbound is a binding, not a compiled export, so it stays supported.
  it('allows sendEmail without an email/ directory in framework adapter mode', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { '@sveltejs/kit': '^2.0.0' } }),
    );
    await writeFile(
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

  it('rejects void/live in framework adapter mode', async () => {
    const root = await createTempRoot();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { '@sveltejs/kit': '^2.0.0' } }),
    );
    await writeFile(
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
