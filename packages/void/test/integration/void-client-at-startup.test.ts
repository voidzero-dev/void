/**
 * A file that loads when the app starts can import `void/client`. That module then loads before the
 * app it calls, because each imports the other.
 */
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/integration-helpers.ts';
import { createTestApp } from '../../src/testing/index.ts';

const packageRoot = join(import.meta.dirname, '../..');
let root: string;

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const readRoute =
  "import { fetch } from 'void/client';\nconst readRoute = () => fetch('/hello');\n";

it.each([
  {
    file: 'middleware/01.start.ts',
    source: `import { defineMiddleware } from 'void';
export default defineMiddleware(async (c, next) => {
  if (c.req.path === '/never') await readRoute();
  await next();
});`,
  },
  {
    file: 'routes/admin/_middleware.ts',
    extra: { 'routes/admin/index.ts': 'export const GET = () => Response.json({ admin: true });' },
    source: `import { defineMiddleware } from 'void';
export default defineMiddleware(async (c, next) => {
  if (c.req.path === '/never') await readRoute();
  await next();
});`,
  },
  {
    file: 'routes/chat.ws.ts',
    source: `const schema = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } };
export default {
  __kind: 'room',
  messages: { client: schema, server: schema },
  onMessage: () => readRoute(),
};`,
  },
  {
    file: 'durable-objects/counter.ts',
    source: `import { defineDurableState } from 'void/durable';
export const Counter = defineDurableState({
  initialState: {},
  methods: { read: () => readRoute() },
});
export default Counter;`,
  },
  {
    file: 'workflows/report.ts',
    source: `import { defineWorkflow } from 'void/workflows';
export default defineWorkflow({ run: () => readRoute() });`,
  },
  {
    file: 'worker.exports.ts',
    source: `import { WorkerEntrypoint } from 'cloudflare:workers';
export class Reports extends WorkerEntrypoint {
  read() { return readRoute(); }
}`,
  },
  {
    file: 'auth.ts',
    source: `import { defineAuth } from 'void/auth';
export default defineAuth(({ defaults }) => ({
  ...defaults,
  databaseHooks: { user: { create: { after: async () => void (await readRoute()) } } },
}));`,
  },
])(
  'calls a route when $file imports void/client',
  { timeout: 60_000 },
  async ({ file, source, extra }) => {
    root = await createPackageFixtureDir(packageRoot, 'void-client-at-startup-');
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'void-client-at-startup', type: 'module' }),
      'vite.config.ts':
        "import { voidPlugin } from 'void';\nexport default { plugins: [voidPlugin()] };\n",
      'void.config.ts': "export default { cloudflare: { compatibility_date: '2026-03-24' } };\n",
      'routes/hello.ts': 'export const GET = () => Response.json({ hello: true });\n',
      'routes/call.ts': `${readRoute}export const GET = async () => Response.json(await readRoute());\n`,
      [file]: `${readRoute}${source}\n`,
      ...extra,
    };
    for (const [name, contents] of Object.entries(files)) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), contents);
    }
    await mkdir(join(root, 'node_modules'), { recursive: true });
    await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
    await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });

    const app = await createTestApp({ root });
    try {
      const response = await app.fetch('https://app.test/call');
      expect(await response.text()).toBe('{"hello":true}');
    } finally {
      await app.dispose();
    }
  },
);
