import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { spawn } from 'cross-spawn';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';

const repository = join(import.meta.dirname, '../../../..');

// Run the app's tests as `vp test` runs them in the app's own terminal, not as part of this run.
const appTestEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !key.startsWith('VITEST') && key !== 'TEST' && key !== 'NODE_ENV',
  ),
);

async function runAppTests(
  root: string,
  args: Array<string> = [],
  env: Record<string, string> = {},
) {
  const child = spawn('vp', ['test', 'run', ...args], {
    cwd: root,
    env: { ...appTestEnv, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => (output += chunk));
  child.stderr?.on('data', (chunk: Buffer) => (output += chunk));
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  return { code, output };
}

async function writeTest(root: string, source: string, name = 'app.test.ts'): Promise<void> {
  await mkdir(join(root, 'tests'), { recursive: true });
  await writeFile(join(root, 'tests', name), source);
}

describe('vp test in a Void app', () => {
  let playground: IsolatedPlayground;

  beforeAll(async () => {
    playground = await createIsolatedPlayground(repository, 'playground/react-pages');
    await writeTest(
      playground.root,
      `import { Hono } from 'hono';
import { describe, expect, it } from 'vite-plus/test';
import * as schema from '@schema';
import { db } from 'void/db';
import { loader } from '../pages/index.server.ts';
import { GET } from '../routes/api/health.ts';

describe('app', () => {
  it('runs a route handler', async () => {
    const response = await new Hono().get('/api/health', GET).request('/api/health');
    expect(await response.json()).toEqual({ status: 'ok' });
  });

  it('imports a page loader', () => {
    expect(loader).toBeTypeOf('function');
  });

  it('imports the schema and void/db', () => {
    expect(Object.keys(schema)).toContain('users');
    expect(db).toBeDefined();
  });
});
`,
    );
  });

  afterAll(async () => {
    await playground?.cleanup();
  });

  it('runs the tests without starting the Worker or migrating the local database', async () => {
    const { code, output } = await runAppTests(playground.root);

    expect(code, output).toBe(0);
    expect(output).toContain('3 passed');
    expect(output).not.toMatch(/Applied \d+ migration/);
    expect(await pathExists(join(playground.root, '.void/v3'))).toBe(false);
  });

  it('runs them with nodejs_compat and in another mode', async () => {
    const configPath = join(playground.root, 'void.config.ts');
    const config = await readFile(configPath, 'utf8');
    const compatibilityDate = "compatibility_date: '2026-02-24',";
    expect(config).toContain(compatibilityDate);
    await writeFile(
      configPath,
      config.replace(
        compatibilityDate,
        `${compatibilityDate}\n    compatibility_flags: ['nodejs_compat'],`,
      ),
    );

    const { code, output } = await runAppTests(playground.root, ['--mode', 'staging']);

    expect(code, output).toBe(0);
    expect(output).toContain('3 passed');
  });

  it('runs the schema-aware void/db against migrated D1 from void/testing', async () => {
    await writeTest(
      playground.root,
      `import { afterAll, beforeAll, beforeEach, expect, it } from 'vite-plus/test';
import { users } from '@schema';
import { getUser } from 'void/auth';
import { db, getBookmark } from 'void/db';
import { createTestEnv, type TestEnv } from 'void/testing';

let t: TestEnv;
beforeAll(async () => {
  t = await createTestEnv();
});
beforeEach(() => t.reset());
afterAll(() => t.dispose());

it('writes and reads through the app schema', async () => {
  await t.run(() => db.insert(users).values({ name: 'Ada', email: 'ada@example.com' }));
  const rows = await t.run(async () => ({
    names: (await db.select().from(users)).map((row) => row.name),
    bookmark: getBookmark(),
  }));
  expect(rows.names).toEqual(['Ada']);
  expect(rows.bookmark).toBeTypeOf('string');
});

it('starts each test with empty tables', async () => {
  expect(await t.run(() => db.select().from(users))).toEqual([]);
});

it('sets the user for one run', async () => {
  const ada = {
    id: 'u1',
    name: 'Ada',
    email: 'ada@example.com',
    emailVerified: true,
    image: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  expect(await t.run(() => getUser()?.id, { user: ada })).toBe('u1');
  expect(await t.run(() => getUser())).toBeNull();
});
`,
      'testing.test.ts',
    );

    const { code, output } = await runAppTests(playground.root, ['tests/testing.test.ts']);

    expect(code, output).toBe(0);
    expect(output).toContain('3 passed');
    expect(await pathExists(join(playground.root, '.void/v3'))).toBe(false);
  });

  it('serves a fake database from void/testing without starting Miniflare', async () => {
    await writeTest(
      playground.root,
      `import { expect, it } from 'vite-plus/test';
import { users } from '@schema';
import { getUser } from 'void/auth';
import { db } from 'void/db';
import { createTestEnv } from 'void/testing';

it('reads the fake as a signed-in user', async () => {
  const statement = {
    bind: () => statement,
    raw: async () => [[1, 'Fake', 'fake@example.com', null]],
  };
  const DB = { prepare: () => statement, withSession: () => DB };
  await using t = await createTestEnv({ vars: { DB } });
  const user = {
    id: 'u1',
    name: 'Ada',
    email: 'ada@example.com',
    emailVerified: true,
    image: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const result = await t.run(
    async () => ({ user: getUser()?.id, rows: await db.select().from(users) }),
    { user },
  );
  expect(result).toEqual({
    user: 'u1',
    rows: [{ id: 1, name: 'Fake', email: 'fake@example.com', createdAt: null }],
  });
});
`,
      'fake-database.test.ts',
    );

    // Miniflare can't start with this path, so the test fails if Void tries to.
    const { code, output } = await runAppTests(playground.root, ['tests/fake-database.test.ts'], {
      MINIFLARE_WORKERD_PATH: join(playground.root, 'miniflare-must-not-start'),
    });

    expect(code, output).toBe(0);
    expect(output).toContain('1 passed');
  });
});

it('typechecks and serves a built Pages app through void/testing in vp test', async () => {
  const { root, cleanup } = await createIsolatedPlayground(repository, 'playground/react-pages');
  try {
    await writeTest(
      root,
      `import { expect, it } from 'vite-plus/test';
import { createTestApp, type TestApp, type TestAppLog, type TestAppOptions } from 'void/testing';

it('serves the home page and the health route', async () => {
  const options: TestAppOptions = { vars: { TEST_MODE: true } };
  await using app: TestApp = await createTestApp(options);
  const page: Response = await app.fetch('/');
  const logs: ReadonlyArray<TestAppLog> = app.logs;
  expect(page.status, JSON.stringify(logs)).toBe(200);
  expect(await page.text()).toContain('This is the React Pages playground.');
  expect(await (await app.fetch('/api/health')).json()).toEqual({ status: 'ok' });
  expect(app.env.TEST_MODE).toBe(true);
});
`,
    );
    await execFileAsync('vp', ['build'], { cwd: root, env: appTestEnv, stdio: 'pipe' });
    await writeFile(
      join(root, 'tsconfig.test.json'),
      JSON.stringify({ extends: './tsconfig.json', include: ['tests/app.test.ts'] }),
    );
    await execFileAsync(
      process.execPath,
      [join(repository, 'node_modules/tsrs/bin/tsrs'), '--project', 'tsconfig.test.json'],
      { cwd: root, env: appTestEnv, stdio: 'pipe' },
    );
    const { code, output } = await runAppTests(root);
    expect(code, output).toBe(0);
    expect(output).toContain('1 passed');
  } finally {
    await cleanup();
  }
}, 60_000);

describe('vp test with rooms in a Void app', () => {
  let playground: IsolatedPlayground;

  beforeAll(async () => {
    playground = await createIsolatedPlayground(repository, 'playground/websockets');
    await writeTest(
      playground.root,
      `import { afterAll, beforeAll, beforeEach, expect, it } from 'vite-plus/test';
import { createTestEnv, type TestEnv } from 'void/testing';

let t: TestEnv;
beforeAll(async () => {
  t = await createTestEnv({ rooms: true });
}, 60_000);
beforeEach(() => t.reset());
afterAll(() => t.dispose());

it('relays a chat message to everyone in the room', async () => {
  const room = t.room('/ws/chat/[room]', { params: { room: 'lobby' } });
  const ada = await room.connect();
  const grace = await room.connect();
  await ada.send({ type: 'chat.join', name: 'Ada' });
  await ada.send({ type: 'chat.message', text: 'hi' });

  expect(grace.received).toContainEqual(
    expect.objectContaining({ type: 'chat.message', name: 'Ada', text: 'hi' }),
  );
});

// onClose broadcasts while workerd still lists the closing socket, and send() throws on it.
it('tells the room when a member leaves', async () => {
  const room = t.room('/ws/chat/[room]', { params: { room: 'lobby' } });
  const ada = await room.connect();
  const grace = await room.connect();
  await ada.send({ type: 'chat.join', name: 'Ada' });
  await ada.close();

  expect(grace.received).toContainEqual(
    expect.objectContaining({ type: 'chat.system', text: 'Ada left lobby', activeConnections: 1 }),
  );
});
`,
      'rooms.test.ts',
    );
  });

  afterAll(async () => {
    await playground?.cleanup();
  });

  it('runs the app room as a Durable Object', async () => {
    const { code, output } = await runAppTests(playground.root);

    expect(code, output).toBe(0);
    // CI forces color, which splits the summary with escape codes.
    expect(stripVTControlCharacters(output)).toMatch(/2 passed/);
  }, 120_000);
});

describe('vp test in a framework app', () => {
  let playground: IsolatedPlayground;

  beforeAll(async () => {
    // Void turns on nodejs_compat for TanStack Start, React Router and vinext apps.
    playground = await createIsolatedPlayground(repository, 'playground/tanstack-start');
    await writeTest(
      playground.root,
      `import { expect, it } from 'vite-plus/test';
import * as schema from '@schema';

it('imports the schema', () => {
  expect(Object.keys(schema)).toContain('users');
});
`,
    );
  });

  afterAll(async () => {
    await playground?.cleanup();
  });

  it('runs the tests', async () => {
    const { code, output } = await runAppTests(playground.root);

    expect(code, output).toBe(0);
    expect(output).toContain('1 passed');
  });
});
