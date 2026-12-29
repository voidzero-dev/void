import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import type { PGlite } from '@electric-sql/pglite';
import { createServer as createPostgresServer } from 'pglite-server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { createTestPostgres } from '../../../../test/postgres.ts';

const packageRoot = join(import.meta.dirname, '../..');
const cli = join(packageRoot, 'dist/cli/cli.mjs');

const OLD = ['0001_create.sql', '0002_insert.sql'];
const NEW = ['20000101000001_create.sql', '20000101000002_insert.sql'];
const UNFINISHED = 'Do not deploy or migrate from this checkout';

type RenamePair = { from: string; to: string };

/** A local PostgreSQL database that checkouts share. `hold` runs before each UPDATE. */
class SharedDatabase {
  hold: (() => Promise<void>) | undefined;
  private constructor(
    private readonly postgres: PGlite,
    private readonly server: ReturnType<typeof createPostgresServer>,
  ) {}

  static async start(): Promise<SharedDatabase> {
    const postgres = await createTestPostgres();
    const execProtocol = postgres.execProtocolRaw.bind(postgres);
    const server = createPostgresServer(postgres, { logLevel: 0 });
    const database = new SharedDatabase(postgres, server);
    postgres.execProtocolRaw = async (message, options) => {
      if (new TextDecoder().decode(message).includes('UPDATE _void_migrations')) {
        await database.hold?.();
      }
      return execProtocol(message, options);
    };
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return database;
  }

  get url(): string {
    const { port } = this.server.address() as AddressInfo;
    return `postgresql://postgres@127.0.0.1:${port}/postgres`;
  }

  async reset(records: Array<string>): Promise<void> {
    this.hold = undefined;
    await this.postgres.exec(
      'DROP TABLE IF EXISTS _void_migrations, notes;' +
        'CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES (1);' +
        'CREATE TABLE _void_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT now());',
    );
    for (const name of records) {
      await this.postgres.query('INSERT INTO _void_migrations (name) VALUES ($1)', [name]);
    }
  }

  /** PostgreSQL does this when a connection closes. PGlite has one session for all connections. */
  async rollBack(): Promise<void> {
    await this.postgres.exec('ROLLBACK');
  }

  async records(): Promise<Array<string>> {
    const { rows } = await this.postgres.query<{ name: string }>(
      'SELECT name FROM _void_migrations ORDER BY name',
    );
    return rows.map(({ name }) => name);
  }

  /** How often the INSERT of the second migration ran. */
  async inserts(): Promise<number> {
    return (await this.postgres.query('SELECT * FROM notes')).rows.length;
  }

  async stop(): Promise<void> {
    this.server.close();
    await this.postgres.close();
  }
}

let shared: SharedDatabase;
let other: SharedDatabase;
let platform: Server;
let platformUrl: string;
let platformRecords: Set<string>;
/** Runs before the platform renames its records. A returned status answers instead. */
let beforePlatform: (() => Promise<number | void>) | undefined;
/** Runs between the rename on the platform and its answer. */
let beforeAnswer: (() => Promise<void>) | undefined;
let roots: Array<string> = [];
const children = new Set<ChildProcess>();

beforeAll(async () => {
  [shared, other] = await Promise.all([SharedDatabase.start(), SharedDatabase.start()]);
  platform = createHttpServer(async (request, response) => {
    const body = await text(request);
    response.setHeader('content-type', 'application/json');
    if (!request.url?.endsWith('/migrations/rename')) {
      response.end('{}');
      return;
    }
    const refused = await beforePlatform?.();
    if (refused) {
      response.statusCode = refused;
      response.end('{"error":"forbidden","message":"No access."}');
      return;
    }
    for (const { from, to } of (JSON.parse(body) as { renames: Array<RenamePair> }).renames) {
      if (platformRecords.delete(from)) {
        platformRecords.add(to);
      }
    }
    await beforeAnswer?.();
    response.end('{"ok":true}');
  });
  platform.listen(0, '127.0.0.1');
  await once(platform, 'listening');
  platformUrl = `http://127.0.0.1:${(platform.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  platform.closeAllConnections();
  platform.close();
  await Promise.all([shared.stop(), other.stop()]);
});

beforeEach(async () => {
  await shared.reset(OLD);
  platformRecords = new Set(OLD);
  beforePlatform = undefined;
  beforeAnswer = undefined;
});

afterEach(async () => {
  for (const child of children) {
    child.kill('SIGKILL');
  }
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  roots = [];
});

type Checkout = { root: string; linked: boolean };

async function checkOut({ linked }: { linked: boolean }): Promise<Checkout> {
  const root = await createPackageFixtureDir(packageRoot, 'db-rename-');
  roots.push(root);
  const meta = join(root, 'db/migrations/meta');
  await mkdir(meta, { recursive: true });
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await writeFile(join(root, 'void.json'), '{"database":"pg"}');
  await writeFile(join(root, '.env'), `DATABASE_URL="${shared.url}"\n`);
  await writeFile(
    join(root, 'db/migrations', OLD[0]),
    'CREATE TABLE IF NOT EXISTS notes (body TEXT);\n',
  );
  await writeFile(join(root, 'db/migrations', OLD[1]), 'INSERT INTO notes VALUES (1);\n');
  await writeFile(join(meta, '0001_snapshot.json'), '{"id":"1"}');
  await writeFile(join(meta, '0002_snapshot.json'), '{"id":"2"}');
  const entries = OLD.map((name, idx) => ({
    idx,
    version: '7',
    when: 1,
    tag: name.slice(0, -4),
    breakpoints: true,
  }));
  await writeFile(
    join(meta, '_journal.json'),
    JSON.stringify({ version: '7', dialect: 'postgresql', entries }),
  );
  if (linked) {
    await mkdir(join(root, '.void'));
    await writeFile(
      join(root, '.void/project.json'),
      JSON.stringify({ projectId: 'p1', slug: 'app', platformUrl }),
    );
    const id = createHash('sha256').update(platformUrl).digest('hex').slice(0, 20);
    const connection = {
      id,
      apiUrl: platformUrl,
      kind: 'connected',
      displayName: 'Test',
      applicationDomain: 'apps.example.test',
      lastUsedAt: new Date().toISOString(),
    };
    await mkdir(join(root, 'registry'));
    await writeFile(
      join(root, 'registry/registry.json'),
      JSON.stringify({ activeConnectionId: id, schemaVersion: 1, connections: [connection] }),
    );
  }
  return { root, linked };
}

/** The built CLI, with its output on one line. `stop` sends a signal to it right after that many files were moved. */
function start(
  { root, linked }: Checkout,
  args: Array<string>,
  stop?: { signal: NodeJS.Signals; afterMoves: number },
) {
  const child = spawn(
    process.execPath,
    [...(stop ? ['--import', stopAfterMoves(stop)] : []), cli, 'db', ...args],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: root,
        USERPROFILE: root,
        CI: '1',
        NO_COLOR: '1',
        VOID_PLATFORM_REGISTRY_DIR: join(root, 'registry'),
        ...(linked && { VOID_API_URL: platformUrl, VOID_TOKEN: 'test' }),
      },
    },
  );
  children.add(child);
  const output = Promise.all([text(child.stdout), text(child.stderr)]);
  const ended = once(child, 'close').then(async ([status]) => {
    children.delete(child);
    return {
      status: status as number | null,
      output: (await output).join('').replaceAll(/\s+/g, ' '),
    };
  });
  return { child, ended };
}

const run = (checkout: Checkout, ...args: Array<string>) => start(checkout, args).ended;

function stopAfterMoves({ signal, afterMoves }: { signal: string; afterMoves: number }): string {
  const source = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.renameSync;
    let moves = 0;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (/[\\\\/]migrations[\\\\/]/.test(to) && ++moves === ${afterMoves}) {
        process.kill(process.pid, '${signal}');
      }
    };
    syncBuiltinESMExports();`;
  return `data:text/javascript,${encodeURIComponent(source)}`;
}

async function migrationFiles({ root }: Checkout) {
  const directory = join(root, 'db/migrations');
  const journal = JSON.parse(await readFile(join(directory, 'meta/_journal.json'), 'utf8')) as {
    entries: Array<{ tag: string }>;
  };
  return {
    files: (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort(),
    meta: (await readdir(join(directory, 'meta'))).sort(),
    tags: journal.entries.map(({ tag }) => tag),
  };
}

async function expectRenamed(checkout: Checkout): Promise<void> {
  expect(await migrationFiles(checkout)).toEqual({
    files: NEW,
    meta: ['20000101000001_snapshot.json', '20000101000002_snapshot.json', '_journal.json'],
    tags: NEW.map((name) => name.slice(0, -4)),
  });
  expect(await shared.records()).toEqual(NEW);
  if (checkout.linked) {
    expect([...platformRecords].sort()).toEqual(NEW);
  }
}

/** Resolves once the command reached `step`, and holds it there. */
function reach(
  step: 'the platform' | 'the platform, before its answer' | 'the local database',
): Promise<void> {
  return new Promise((resolve) => {
    const hold = async (): Promise<void> => {
      resolve();
      await new Promise(() => {});
    };
    if (step === 'the platform') {
      beforePlatform = hold;
    } else if (step === 'the platform, before its answer') {
      beforeAnswer = hold;
    } else {
      shared.hold = hold;
    }
  });
}

describe('void db rename-migrations', { timeout: 60_000 }, () => {
  it('runs an INSERT once when the platform refuses and another checkout renamed the shared database', async () => {
    const [linked, local] = [await checkOut({ linked: true }), await checkOut({ linked: false })];
    let localRun: Awaited<ReturnType<typeof run>> | undefined;
    beforePlatform = async () => {
      localRun = await run(local, 'rename-migrations');
      return 403;
    };

    const refused = await run(linked, 'rename-migrations');

    expect(refused.status).toBe(1);
    expect(refused.output).toContain('This run changed nothing');
    expect(refused.output).not.toContain(UNFINISHED);
    expect((await migrationFiles(linked)).files).toEqual(OLD);
    expect(localRun?.status).toBe(0);
    expect((await run(local, 'migrate')).status).toBe(0);
    expect(await shared.inserts()).toBe(1);
    await expectRenamed(local);
  });

  it.each([
    { answer: 'fails', status: 500, sharedRecords: OLD, otherRecords: NEW },
    { answer: 'succeeds', status: undefined, sharedRecords: NEW, otherRecords: OLD },
  ])(
    'keeps to one database when DATABASE_URL changes before the platform $answer',
    async ({ status, sharedRecords, otherRecords }) => {
      const checkout = await checkOut({ linked: true });
      await other.reset(otherRecords);
      beforePlatform = async () => {
        await writeFile(join(checkout.root, '.env'), `DATABASE_URL="${other.url}"\n`);
        return status;
      };

      expect((await run(checkout, 'rename-migrations')).status).toBe(status ? 1 : 0);

      expect(await shared.records()).toEqual(sharedRecords);
      expect(await other.records()).toEqual(otherRecords);
    },
  );

  it('changes nothing when the local database cannot be reached', async () => {
    const checkout = await checkOut({ linked: true });
    await writeFile(join(checkout.root, '.env'), 'DATABASE_URL="postgresql://a@127.0.0.1:1/a"\n');

    const { status, output } = await run(checkout, 'rename-migrations');

    expect(status).toBe(1);
    expect(output).toContain('Could not open the local database. This run changed nothing.');
    expect([...platformRecords]).toEqual(OLD);
    expect((await migrationFiles(checkout)).files).toEqual(OLD);
  });

  const stops = [
    { linked: true, step: 'the platform' },
    { linked: true, step: 'the platform, before its answer' },
    { linked: true, step: 'the local database' },
    { linked: false, step: 'the local database' },
  ] as const;
  // Two snapshots, the journal, then two .sql files.
  const moves = [1, 2, 3, 4, 5];

  // Windows ends a process without telling it about the signal.
  describe.skipIf(process.platform === 'win32')('Ctrl+C', () => {
    it.each(stops)('at $step (linked: $linked): says what to do', async ({ linked, step }) => {
      const checkout = await checkOut({ linked });
      const reached = reach(step);
      const { child, ended } = start(checkout, ['rename-migrations']);
      await reached;
      child.kill('SIGINT');

      const { status, output } = await ended;
      expect(status).toBe(130);
      expect(output).toContain(UNFINISHED);
      expect(output).not.toContain('Renamed');

      await finishAfterStop(checkout);
    });

    it.each(
      [1, 3, 5].flatMap((afterMoves) => [
        { linked: true, afterMoves },
        { linked: false, afterMoves },
      ]),
    )(
      'after $afterMoves moved files (linked: $linked): says what to do',
      async ({ linked, afterMoves }) => {
        const checkout = await checkOut({ linked });
        const stop = { signal: 'SIGINT', afterMoves } as const;

        const { status, output } = await start(checkout, ['rename-migrations'], stop).ended;
        expect(status).toBe(130);
        expect(output).toContain(UNFINISHED);
        expect(output).not.toContain('Renamed');

        await finishAfterStop(checkout);
      },
    );
  });

  describe('a killed run', () => {
    it.each(stops)('at $step (linked: $linked): can be repeated', async ({ linked, step }) => {
      const checkout = await checkOut({ linked });
      const reached = reach(step);
      const { child, ended } = start(checkout, ['rename-migrations']);
      await reached;
      child.kill('SIGKILL');
      expect((await ended).status).not.toBe(0);

      await finishAfterStop(checkout);
    });

    it.each(moves)('after %i moved files: can be repeated', async (afterMoves) => {
      const checkout = await checkOut({ linked: true });
      const stop = { signal: 'SIGKILL', afterMoves } as const;
      expect((await start(checkout, ['rename-migrations'], stop).ended).status).not.toBe(0);

      await finishAfterStop(checkout);
    });
  });

  async function finishAfterStop(checkout: Checkout): Promise<void> {
    beforePlatform = undefined;
    beforeAnswer = undefined;
    shared.hold = undefined;
    await shared.rollBack();

    const { status, output } = await run(checkout, 'rename-migrations');
    expect(output).not.toContain(UNFINISHED);
    expect(status).toBe(0);
    await expectRenamed(checkout);
  }

  it('finishes when it runs twice at once in one checkout', async () => {
    const checkout = await checkOut({ linked: true });
    let waiting = 0;
    beforeAnswer = async () => {
      waiting++;
      while (waiting < 2) {
        await delay(10);
      }
    };

    await Promise.all([run(checkout, 'rename-migrations'), run(checkout, 'rename-migrations')]);

    beforeAnswer = undefined;
    expect((await run(checkout, 'rename-migrations')).status).toBe(0);
    await expectRenamed(checkout);
  });

  it('renames a second checkout after the first one finished', async () => {
    const [first, second] = [await checkOut({ linked: true }), await checkOut({ linked: true })];

    expect((await run(first, 'rename-migrations')).status).toBe(0);
    expect((await run(second, 'rename-migrations')).status).toBe(0);

    await expectRenamed(first);
    await expectRenamed(second);
    expect((await run(second, 'migrate')).status).toBe(0);
    expect(await shared.inserts()).toBe(1);
  });
});
