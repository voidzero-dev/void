import { once } from 'node:events';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import type { spawn } from 'cross-spawn';
import { createServer } from 'pglite-server';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground, StartedServer } from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const PLAYGROUND = 'playground/astro';
let DEV_BASE: string;

type WranglerFixtureConfig = {
  compatibility_flags?: Array<string>;
  d1_databases?: Array<{ binding: string }>;
  kv_namespaces?: Array<{ binding: string }>;
};

async function readWranglerConfig(root: string): Promise<WranglerFixtureConfig> {
  return JSON.parse(
    await readFile(join(root, '.void-wrangler.jsonc'), 'utf8'),
  ) as WranglerFixtureConfig;
}

it('builds the Astro Worker from the config that void init sets up', async () => {
  const playground = await createIsolatedPlayground(ROOT, PLAYGROUND);
  const { root } = playground;
  const init = async () => {
    const cli = join(ROOT, 'packages/void/dist/cli/cli.mjs');
    await execFileAsync(process.execPath, [cli, 'init', '--deploy', 'none', '--no-install'], {
      cwd: root,
      stdio: 'pipe',
    });
    return await Promise.all(
      ['astro.config.mjs', 'package.json'].map((file) => readFile(join(root, file), 'utf8')),
    );
  };
  try {
    await writeFile(
      join(root, 'astro.config.mjs'),
      "import { defineConfig } from 'astro/config';\n\nexport default defineConfig({});\n",
    );
    // A new app asks for Astro with a caret range, and has no adapter yet.
    const read = async (file: string) =>
      JSON.parse(await readFile(join(root, file), 'utf8')) as Record<string, unknown>;
    const astro = String((await read('node_modules/astro/package.json')).version);
    const dependencies = { astro: `^${astro}` };
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ ...(await read('package.json')), dependencies }, null, 2),
    );
    const setup = await init();
    expect(setup[0].match(/voidPlugin\(\)/g)).toHaveLength(1);
    expect(await init()).toEqual(setup);
    await execFileAsync(
      process.execPath,
      [join(root, 'node_modules/astro/bin/astro.mjs'), 'build'],
      {
        cwd: root,
        stdio: 'pipe',
        env: { ...process.env, ASTRO_DISABLE_UPDATE_CHECK: 'true', VOID_INSPECTOR_PORT: 'false' },
      },
    );
    expect(await pathExists(join(root, 'dist/server/entry.mjs'))).toBe(true);
    // The Worker has the bindings of void.config.ts only if the adapter reads the generated file.
    const worker = JSON.parse(
      await readFile(join(root, 'dist/server/wrangler.json'), 'utf8'),
    ) as WranglerFixtureConfig;
    expect(worker.d1_databases?.map((database) => database.binding)).toContain('DB');
    expect(worker.kv_namespaces?.map((namespace) => namespace.binding)).toContain('KV');
  } finally {
    await playground.cleanup();
  }
});

describe('playground/astro dev', async () => {
  const sourceGitignorePath = join(ROOT, PLAYGROUND, '.gitignore');
  const sourceGitignore = await readFile(sourceGitignorePath, 'utf8');
  let playground: IsolatedPlayground;
  let child: ReturnType<typeof spawn> | undefined;

  const startDev = async () => {
    const server = await startServer((port) => {
      child = spawnTestServer(
        process.execPath,
        [
          join(playground.root, 'node_modules/astro/bin/astro.mjs'),
          'dev',
          '--host',
          '127.0.0.1',
          '--port',
          String(port),
        ],
        {
          cwd: playground.root,
          env: {
            ...process.env,
            ASTRO_DEV_BACKGROUND: 'false',
            ASTRO_DISABLE_UPDATE_CHECK: 'true',
            VOID_INSPECTOR_PORT: 'false',
          },
        },
      );
      return child;
    }, 20_000);
    DEV_BASE = server.base;
  };

  beforeAll(async () => {
    playground = await createIsolatedPlayground(ROOT, PLAYGROUND);
    await writeFile(
      join(playground.root, 'src/pages/flags.astro'),
      [
        '---',
        "import { defineFlags } from 'void/flags';",
        "const value = await defineFlags({ checkout: false }).getBoolean('checkout');",
        '---',
        '<p>checkout={String(value)}</p>',
      ].join('\n'),
    );
    // Dev must generate the inferred binding config itself in a fresh fixture.
    await rm(join(playground.root, '.void-wrangler.jsonc'), { force: true });
    await startDev();
  });

  afterAll(async () => {
    try {
      if (child) {
        await killChild(child);
      }
    } finally {
      await playground?.cleanup();
      expect(await readFile(sourceGitignorePath, 'utf8')).toBe(sourceGitignore);
    }
  });

  it('syncs wrangler config with compat flag and inferred bindings', async () => {
    const wranglerConfig = await readWranglerConfig(playground.root);

    expect(wranglerConfig.compatibility_flags?.includes('nodejs_als')).toBe(true);
    expect(wranglerConfig.d1_databases?.some((b) => b.binding === 'DB')).toBe(true);
    expect(wranglerConfig.kv_namespaces?.some((b) => b.binding === 'KV')).toBe(true);
    expect(await pathExists(join(playground.root, 'wrangler.jsonc'))).toBe(false);
  });

  it('renders home page with SSR', async () => {
    const response = await fetch(`${DEV_BASE}/`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('Astro + Void');
  });

  it('renders the declared Boolean fallback in Astro dev', async () => {
    const response = await fetch(DEV_BASE + '/flags');
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('checkout=false');
  });

  it('navigates to smoke route from home page', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(DEV_BASE);
      await page.click('a[href="/smoke"]');
      await page.waitForURL('**/smoke');
      const d1User = await page.textContent('[data-testid="d1-user"]');
      const kvValue = await page.textContent('[data-testid="kv-value"]');
      expect(d1User).toBe('Alice');
      expect(kvValue).toBe('ok');
    } finally {
      await browser.close();
    }
  });

  // An app without middleware gets Void's dev middleware, which answers the trigger.
  it('runs a cron through the dev trigger endpoint', async () => {
    const token = (await readFile(join(playground.root, '.void/dev-trigger-token'), 'utf8')).trim();
    const response = await fetch(`${DEV_BASE}/__void/scheduled`, {
      method: 'POST',
      headers: { 'x-void-dev-trigger': token },
      body: JSON.stringify({ cron: '0 * * * *', scheduledTime: Date.now() }),
    });
    const result = { status: response.status, body: await response.text() };
    expect(result).toEqual({ status: 200, body: '{"ok":true}' });
  });
});

// The entry that Astro's adapter guide shows for an app with a Worker entry of its own.
const OWN_WORKER_ENTRY = `import { handle } from '@astrojs/cloudflare/handler';

export default {
  fetch(request, env, ctx) {
    return handle(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
`;

// Astro owns its Worker entry; Void runs it in a request scope for PostgreSQL. An app's own Worker
// entry reaches Astro through the adapter's handle(), which gets the same request scope and dev
// triggers.
describe.each([
  ["the adapter's Worker entry", undefined],
  ['its own Worker entry that calls handle()', OWN_WORKER_ENTRY],
])('playground/astro with PostgreSQL and %s', (_entry, ownWorkerEntry) => {
  const USERS = [
    { id: 1, name: 'Ada', email: 'ada@example.com' },
    { id: 2, name: 'Linus', email: 'linus@example.com' },
  ];
  let pglite: PGlite;
  let pgServer: ReturnType<typeof createServer>;
  let playground: IsolatedPlayground;
  let child: ReturnType<typeof spawn> | undefined;
  let dev: StartedServer;
  let connections = 0;
  const USER_MIDDLEWARE = `import { defineMiddleware } from 'astro:middleware';

export const onRequest = defineMiddleware((_context, next) => next());
`;

  function start(script: 'dev' | 'preview'): Promise<StartedServer> {
    const root = playground.root;
    return startServer((port) => {
      child = spawnTestServer(
        process.execPath,
        [
          join(root, 'node_modules/astro/bin/astro.mjs'),
          script,
          '--host',
          '127.0.0.1',
          '--port',
          String(port),
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            ASTRO_DEV_BACKGROUND: 'false',
            ASTRO_PREVIEW_BACKGROUND: 'false',
            // Astro's update check writes .astro/settings.json in a fresh project, and the watcher
            // can report that one write twice; the second restarts the dev server mid-request.
            ASTRO_DISABLE_UPDATE_CHECK: 'true',
            VOID_INSPECTOR_PORT: 'false',
          },
        },
      );
      return child;
    }, 30_000);
  }

  // Runs every query of a request on one connection, a query built at module load included.
  async function expectOneConnectionPerRequest({ base, output }: StartedServer): Promise<void> {
    const before = connections;
    const response = await fetch(`${base}/api/user-counts`);
    const result = {
      status: response.status,
      body: await response.text(),
      connections: connections - before,
    };
    expect(result, output().slice(-4000)).toEqual({
      status: 200,
      body: '[2,2,2,2]',
      connections: 1,
    });
  }

  beforeAll(async () => {
    pglite = new PGlite();
    await pglite.exec(
      'CREATE TABLE users (id SERIAL PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL);',
    );
    for (const user of USERS) {
      await pglite.query('INSERT INTO users (name, email) VALUES ($1, $2)', [
        user.name,
        user.email,
      ]);
    }
    pgServer = createServer(pglite);
    pgServer.on('connection', () => connections++);
    pgServer.listen(0, '127.0.0.1');
    await once(pgServer, 'listening');
    const { port } = pgServer.address() as AddressInfo;

    playground = await createIsolatedPlayground(ROOT, PLAYGROUND);
    const root = playground.root;
    const configPath = join(root, 'void.config.ts');
    let config = (await readFile(configPath, 'utf8'))
      .replace('defineConfig({', "defineConfig({\n  database: 'pg',")
      .replace(
        "compatibility_flags: ['nodejs_als']",
        "compatibility_flags: ['nodejs_compat', 'nodejs_als']",
      );
    if (ownWorkerEntry) {
      expect(config).toContain("name: 'playground-astro',");
      config = config.replace(
        "name: 'playground-astro',",
        "name: 'playground-astro',\n    main: './src/worker.ts',",
      );
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(join(root, 'src/worker.ts'), ownWorkerEntry);
    }
    await writeFile(configPath, config);
    await rm(join(root, 'db/migrations'), { recursive: true, force: true });
    await writeFile(
      join(root, 'db/schema.ts'),
      `import { pgTable, serial, text } from 'void/schema-pg';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull(),
});
`,
    );
    await mkdir(join(root, 'src/pages/api'), { recursive: true });
    await writeFile(
      join(root, 'src/pages/api/users.ts'),
      `import { users } from '@schema';
import { db } from 'void/db';

export const prerender = false;

export async function GET() {
  return Response.json(await db.select().from(users));
}
`,
    );
    await writeFile(
      join(root, 'src/pages/api/user-counts.ts'),
      `import { users } from '@schema';
import { db } from 'void/db';

export const prerender = false;

// Built when the module loads, run by every request.
const allUsers = db.select().from(users);

export async function GET() {
  const results = await Promise.all([allUsers, allUsers, allUsers, allUsers]);
  return Response.json(results.map((rows) => rows.length));
}
`,
    );
    // The import the jobs guide shows. The package entry is Void's Vite plugin, which workerd
    // cannot load; the dev trigger dispatch imports every cron with the Worker entry.
    await writeFile(
      join(root, 'crons/tick.ts'),
      `import { defineScheduled } from 'void';

export const cron = '*/5 * * * *';

export default defineScheduled(async () => {});
`,
    );
    await writeFile(
      join(root, '.env'),
      `DATABASE_URL=postgresql://postgres@127.0.0.1:${port}/postgres\n`,
    );
    // An app's own middleware must not hide the dev trigger endpoints.
    await writeFile(join(root, 'src/middleware.ts'), USER_MIDDLEWARE);

    dev = await start('dev');
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
    if (pgServer) {
      pgServer.close();
      await once(pgServer, 'close');
    }
    await pglite?.close();
    await playground?.cleanup();
  });

  it('queries PostgreSQL through void/db from an API route in dev', async () => {
    const response = await fetch(`${dev.base}/api/users`);
    const result = { status: response.status, body: await response.text() };
    expect(result, dev.output().slice(-4000)).toEqual({
      status: 200,
      body: JSON.stringify(USERS),
    });
  });

  it('runs every query of a request on one connection in dev', async () => {
    for (const _request of [1, 2]) {
      await expectOneConnectionPerRequest(dev);
    }
  });

  it('runs a cron that imports defineScheduled from void in dev', async () => {
    const token = (await readFile(join(playground.root, '.void/dev-trigger-token'), 'utf8')).trim();
    const response = await fetch(`${dev.base}/__void/scheduled`, {
      method: 'POST',
      headers: { 'x-void-dev-trigger': token },
      body: JSON.stringify({ cron: '*/5 * * * *', scheduledTime: Date.now() }),
    });
    const result = { status: response.status, body: await response.text() };
    expect(result, dev.output().slice(-4000)).toEqual({ status: 200, body: '{"ok":true}' });
    expect(await readFile(join(playground.root, 'src/middleware.ts'), 'utf8')).toBe(
      USER_MIDDLEWARE,
    );
  });

  it('runs every query of a request on one connection in the built Worker', async () => {
    // Stop dev so the build and preview run on their own.
    await killChild(dev.child);
    child = undefined;
    await execFileAsync(
      process.execPath,
      [join(playground.root, 'node_modules/astro/bin/astro.mjs'), 'build'],
      {
        cwd: playground.root,
        stdio: 'pipe',
        env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
      },
    );
    // A plain build moves Wrangler's deploy config aside; `astro preview` puts it back.
    expect(await pathExists(join(playground.root, '.wrangler/deploy/config.json'))).toBe(false);
    const server = await start('preview');
    try {
      for (const _request of [1, 2]) {
        await expectOneConnectionPerRequest(server);
      }
    } finally {
      await killChild(server.child);
      child = undefined;
    }
  });
});

describe('playground/astro build', () => {
  // Astro copies a private value (from .env or the build shell) into a module that reads Vite's env
  // object as a whole and has the variable's name anywhere in its text. Each name occurs in
  // `void/env`: STRIPE_KEY in its documentation, the others in its code.
  const LOCAL_ENV = {
    STRIPE_KEY: 'sk_local_stripe_canary',
    registry: 'sk_local_registry_canary',
    getClientEnvValues: 'sk_local_function_canary',
  };
  // Set only in the build shell, as a CI secret would be.
  const SHELL_ENV = { keepResults: 'sk_shell_results_canary' };
  const ORIGIN = 'https://build.example.com';
  const DEFINED = 'https://define.example.com';
  let playground: IsolatedPlayground;
  const astro = () => join(playground.root, 'node_modules/astro/bin/astro.mjs');
  const env = () => ({
    ...process.env,
    ASTRO_DISABLE_UPDATE_CHECK: 'true',
    ASTRO_PREVIEW_BACKGROUND: 'false',
    VOID_INSPECTOR_PORT: 'false',
  });

  beforeAll(async () => {
    playground = await createIsolatedPlayground(ROOT, PLAYGROUND);
    const root = playground.root;
    await writeFile(
      join(root, '.env'),
      Object.entries(LOCAL_ENV)
        .map(([name, value]) => `${name}=${value}\n`)
        .join(''),
    );
    // Astro's own prefix is PUBLIC_, so the build has VITE_ values only when the app adds it.
    // Vite also puts each define of an `import.meta.env.*` key in the env object, over its value.
    const config = await readFile(join(root, 'astro.config.mjs'), 'utf8');
    expect(config).toContain('vite: {');
    await writeFile(
      join(root, 'astro.config.mjs'),
      config.replace(
        'vite: {',
        `vite: {
    envPrefix: ['PUBLIC_', 'VITE_'],
    define: {
      'import.meta.env.VITE_DEFINED': ${JSON.stringify(JSON.stringify(DEFINED))},
      'import.meta.env.VITE_OVERRIDDEN': ${JSON.stringify(JSON.stringify(DEFINED))},
    },`,
      ),
    );
    await mkdir(join(root, 'src/pages/api'), { recursive: true });
    await writeFile(
      join(root, 'src/pages/api/env.ts'),
      `import { env } from 'void/env';

export const prerender = false;

export const GET = () =>
  Response.json({
    stripeKey: env.STRIPE_KEY,
    origin: env.VITE_ORIGIN,
    defined: env.VITE_DEFINED,
    overridden: env.VITE_OVERRIDDEN,
  });
`,
    );
    await execFileAsync(process.execPath, [astro(), 'build'], {
      cwd: root,
      stdio: 'pipe',
      env: { ...env(), ...SHELL_ENV, VITE_ORIGIN: ORIGIN, VITE_OVERRIDDEN: ORIGIN },
    });
  });

  afterAll(async () => {
    await playground?.cleanup();
  });

  it('keeps private .env and build-shell values out of the build output', async () => {
    // A canary that `void/env` no longer names would pass without testing anything.
    const envModule = await readFile(fileURLToPath(import.meta.resolve('#self/env')), 'utf8');
    for (const name of Object.keys({ ...LOCAL_ENV, ...SHELL_ENV })) {
      expect(envModule, name).toContain(name);
    }
    const dist = join(playground.root, 'dist');
    // Local development reads .dev.vars, and a deploy leaves it out of the upload.
    const candidates = (await readdir(dist, { recursive: true, encoding: 'utf8' })).filter(
      (file) => !file.endsWith('.dev.vars'),
    );
    const isFile = await Promise.all(
      candidates.map(async (file) => (await stat(join(dist, file))).isFile()),
    );
    const files = candidates.filter((_, index) => isFile[index]);
    expect(files.some((file) => file.endsWith('.mjs'))).toBe(true);
    const contents = await Promise.all(files.map((file) => readFile(join(dist, file), 'utf8')));
    const found = files.flatMap((file, index) => {
      const content = contents[index];
      return Object.entries({ ...LOCAL_ENV, ...SHELL_ENV })
        .filter(([, value]) => content.includes(value))
        .map(([name]) => `${name} in ${file}`);
    });
    expect(found).toEqual([]);
  });

  it('serves .env values from the Worker env and public values as Vite defines them', async () => {
    const server = await startServer(
      (port) =>
        spawnTestServer(
          process.execPath,
          [astro(), 'preview', '--host', '127.0.0.1', '--port', String(port)],
          { cwd: playground.root, env: env() },
        ),
      20_000,
    );
    try {
      const response = await fetch(`${server.base}/api/env`);
      expect(await response.json(), server.output().slice(-4000)).toEqual({
        stripeKey: LOCAL_ENV.STRIPE_KEY,
        origin: ORIGIN,
        defined: DEFINED,
        overridden: DEFINED,
      });
    } finally {
      await killChild(server.child);
    }
  });
});
