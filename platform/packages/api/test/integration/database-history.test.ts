import { createHash } from 'node:crypto';
import { copyFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vite-plus/test';
import app from '../../src/index.ts';
import { settleStoppedDatabaseRestores } from '../../src/migrations/database-restore.ts';
import {
  cfError,
  cfSuccess,
  clearTables,
  createTestProject,
  createTestUser,
  mockCfApi,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

// Runs random deploys, migrations, renames, restores and rollbacks on a project that has two D1
// databases, and compares the platform with a model that knows what each database really has.
// VOID_HISTORY_SEEDS=300 runs more sequences than the suite does, and VOID_HISTORY_FIRST_SEED
// repeats one.
const SEEDS = Number(process.env.VOID_HISTORY_SEEDS ?? 8);
const FIRST_SEED = Number(process.env.VOID_HISTORY_FIRST_SEED ?? 1);
const STEPS = 25;

let env: TestEnv;
let folder: string;

beforeAll(async () => {
  env = await setupEnv();
  folder = await mkdtemp(join(tmpdir(), 'void-database-history-'));
});
afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
  await teardownEnv();
});
beforeEach(() => clearTables(env.db));
afterEach(() => {
  vi.restoreAllMocks();
});

/** A migration of the model. Its name can change, and the one of the other database can have it. */
type Migration = { readonly id: string; name: string };

type ModelDatabase = {
  readonly binding: string;
  readonly cfId: string;
  sqlite: DatabaseSync;
  /** The migration files of the app that uses this database. */
  readonly files: Array<Migration>;
  /**
   * Every name that a migration of it ever had. A new one never gets such a name, because no
   * database could tell them apart. A renamed one can, as in a swap.
   */
  readonly usedNames: Set<string>;
  /** What the database has. */
  has: Set<Migration>;
  restored: boolean;
};

type ModelDeployment = {
  readonly id: string;
  readonly database: ModelDatabase;
  readonly files: ReadonlyArray<Migration>;
  /** What was applied while it was live. */
  readonly ran: Set<Migration>;
};

/** A small seeded generator (mulberry32), so a failing sequence can run again. */
function seededRandom(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d_2b_79_f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    chance: (probability: number) => next() < probability,
    pick: <Item>(items: ReadonlyArray<Item>): Item => items[Math.floor(next() * items.length)],
  };
}

const namesOf = (migrations: Iterable<Migration>) =>
  Array.from(migrations, ({ name }) => name).sort();
const without = (from: Iterable<Migration>, other: Iterable<Migration>) => {
  const removed = new Set(other);
  return [...from].filter((migration) => !removed.has(migration));
};
const sqlFor = ({ id }: Migration) => `INSERT INTO ran VALUES ('${id}')`;

async function runSequence(seed: number, log: Array<string>) {
  const { chance, pick } = seededRandom(seed);
  const user = await createTestUser(env.db, 'history', 'github', undefined, 'custom');
  const project = await createTestProject(env.db, user.id, 'history');

  let files = 0;
  const databases = ['DB', 'OTHER_DB'].map((binding): ModelDatabase => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec('CREATE TABLE ran (id TEXT)');
    return {
      binding,
      cfId: `d1-${binding}`,
      sqlite,
      files: [],
      usedNames: new Set(),
      has: new Set(),
      restored: false,
    };
  });
  const deployments: Array<ModelDeployment> = [];
  const points: Array<{ bookmark: string; database: ModelDatabase; has: Set<Migration> }> = [];
  let live: ModelDeployment | undefined;
  /** After how many more queries to D1 a restore stops, and whether D1 still runs the last one. */
  let stop: { queries: number; runsLast: boolean } | undefined;
  /** The build that the simulated Worker runs. */
  let building: { database: ModelDatabase; files: ReadonlyArray<Migration>; fail: boolean };

  const databaseAt = (url: string) =>
    databases.find(({ cfId }) => url.includes(`/d1/database/${cfId}/`))!;
  const savePoint = (database: ModelDatabase): string => {
    const bookmark = `0000-${seed.toString(16).padStart(4, '0')}${(++files).toString(16).padStart(4, '0')}`;
    database.sqlite.exec(`VACUUM INTO '${join(folder, bookmark)}'`);
    points.push({ bookmark, database, has: new Set(database.has) });
    return bookmark;
  };
  mockCfApi({
    createD1: () => cfSuccess({ uuid: building.database.cfId, name: building.database.binding }),
    queryD1: (url, init) => {
      if (stop && --stop.queries < (stop.runsLast ? 0 : 1)) {
        return cfError('stopped', 403);
      }
      const stopped = stop?.queries === 0;
      const { sqlite } = databaseAt(url);
      const { sql, params } = JSON.parse(String(init?.body)) as {
        sql: string;
        params?: Array<string>;
      };
      try {
        if (!stopped && (params || /^\s*SELECT/i.test(sql))) {
          return cfSuccess([{ results: sqlite.prepare(sql).all(...(params ?? [])) }]);
        }
        sqlite.exec(sql);
        return stopped ? cfError('stopped', 403) : cfSuccess([{ results: [] }]);
      } catch (error) {
        return cfError((error as Error).message, 400);
      }
    },
    readD1Bookmark: (url) => cfSuccess({ bookmark: savePoint(databaseAt(url)) }),
    restoreD1: (url) => {
      const database = databaseAt(url);
      const bookmark = new URL(url).searchParams.get('bookmark')!;
      const previous = savePoint(database);
      const restored = join(folder, `restored-${seed}-${++files}`);
      copyFileSync(join(folder, bookmark), restored);
      database.sqlite.close();
      database.sqlite = new DatabaseSync(restored);
      return cfSuccess({ previous_bookmark: previous });
    },
  });
  const listHash = () =>
    `sha256:${createHash('sha256')
      .update(JSON.stringify(building.files.map(({ id }) => id)))
      .digest('hex')}`;
  const migrationManifest = () => ({
    dialect: 'sqlite',
    pending: building.files.length,
    protocolVersion: 2,
    classifierVersion: 1,
    migrationListHash: listHash(),
    stability: 'stable',
    names: building.files.map(({ name }) => name),
  });
  vi.spyOn(env.DISPATCH, 'get').mockImplementation(
    () =>
      ({
        fetch: async (request: Request) => {
          const path = new URL(request.url).pathname;
          if (path === '/__void/ready') {
            return Response.json({ ready: true });
          }
          if (path === '/__void/migrate/capabilities') {
            return Response.json({
              ...migrationManifest(),
              destructiveValidation: 'passed',
              endpoints: {
                app: '/__void/migrate/app',
                reconcile: '/__void/migrate/app/attempt/:attemptId',
              },
            });
          }
          const { sqlite } = building.database;
          sqlite.exec(
            'CREATE TABLE IF NOT EXISTS _void_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)',
          );
          const applied = new Set(
            sqlite
              .prepare('SELECT name FROM _void_migrations')
              .all()
              .map(({ name }) => name),
          );
          const pending = building.files.filter(({ name }) => !applied.has(name));
          for (const migration of pending) {
            sqlite.exec(
              `${sqlFor(migration)}; INSERT INTO _void_migrations VALUES ('${migration.name}', '2026')`,
            );
          }
          return Response.json({
            ok: !building.fail,
            protocolVersion: 2,
            confirmedApplied: pending.map(({ name }) => name),
            confirmedSkipped: building.files
              .filter((migration) => !pending.includes(migration))
              .map(({ name }) => name),
            ...(building.fail && { error: 'the next migration failed' }),
            migrations: [],
          });
        },
      }) as unknown as Fetcher,
  );

  const send = async (method: 'GET' | 'POST', path: string, body?: object) => {
    const response = await app.fetch(
      new Request(`http://localhost/projects/${project.id}${path}`, {
        method,
        headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
        ...(body && { body: JSON.stringify(body) }),
      }),
      env,
    );
    return { status: response.status, text: await response.text() };
  };

  const deploy = async () => {
    const database = chance(0.7) && live ? live.database : pick(databases);
    if (chance(0.6)) {
      const number = database.files.length + 1;
      const taken = new Set(database.files.map(({ name }) => name));
      const names = [`${number}.sql`, `${number}-new.sql`, `${seed}-${files}.sql`];
      database.files.push({
        id: `${database.binding}-${number}`,
        name: names.find((name) => !taken.has(name) && !database.usedNames.has(name))!,
      });
    }
    building = { database, files: [...database.files], fail: chance(0.1) };
    const skip = chance(0.2);
    log.push(
      `deploy ${database.binding} [${namesOf(building.files)}]${skip ? ' without migrations' : building.fail ? ' and fail' : ''}`,
    );
    const { text } = await send('POST', '/deploy', {
      manifest: {
        version: 4,
        assetManifestVersion: 2,
        type: 'void',
        bindings: { d1: [database.binding] },
        ...(building.files.length > 0 && { migrations: migrationManifest() }),
        ...(skip && { migrationMode: 'skip' }),
      },
      assetManifest: {},
      workerFiles: { 'index.js': btoa(`export default { fetch() {} } // ${++files}`) },
    });
    const last = JSON.parse(text.trim().split('\n').at(-1)!) as {
      event: string;
      deployment: string;
      message?: string;
    };
    const migrates = !skip && building.files.length > 0;
    if (migrates) {
      database.has = new Set([...database.has, ...building.files]);
    }
    if (migrates && building.fail) {
      expect(last).toMatchObject({ event: 'error', message: expect.stringContaining('failed') });
      return;
    }
    expect(last).toMatchObject({ event: 'done' });
    live = {
      id: last.deployment,
      database,
      files: building.files,
      ran: new Set(migrates ? building.files : []),
    };
    deployments.push(live);
  };

  const migrate = async (current: ModelDeployment) => {
    const { database } = current;
    const pending = without(database.files, database.has);
    log.push(`migrate ${database.binding} [${namesOf(pending)}]`);
    const { status, text } = await send('POST', '/migrations/apply', {
      migrations: pending.map((migration) => ({ name: migration.name, sql: sqlFor(migration) })),
      expectedApplied: namesOf(database.has),
      database: database.binding,
    });
    expect({ status, text }).toMatchObject({ status: 200 });
    for (const migration of pending) {
      database.has.add(migration);
      current.ran.add(migration);
    }
  };

  const rename = async ({ database }: ModelDeployment) => {
    const applied = [...database.has];
    if (applied.length === 0) {
      return;
    }
    const migration = pick(applied);
    const taken = new Set(database.files.map(({ name }) => name));
    const free = [...database.usedNames].filter((name) => !taken.has(name));
    const to = free.length > 0 && chance(0.6) ? pick(free) : `renamed-${seed}-${++files}.sql`;
    log.push(`rename ${database.binding} ${migration.name} to ${to}`);
    const { status, text } = await send('POST', '/migrations/rename', {
      renames: [{ from: migration.name, to }],
    });
    expect({ status, text }).toMatchObject({ status: 200 });
    database.usedNames.add(migration.name);
    database.usedNames.add(to);
    migration.name = to;
  };

  const restore = async ({ database }: ModelDeployment) => {
    if (points.length === 0) {
      return;
    }
    const point = pick(chance(0.5) ? points.slice(-3) : points);
    log.push(
      `restore ${point.bookmark} of ${point.database.binding} while ${database.binding} is live`,
    );
    const stops = point.database === database && chance(0.3);
    if (stops) {
      stop = { queries: pick([4, 5, 6, 7]), runsLast: chance(0.7) };
      log.push(`stop the restore at query ${stop.queries}`);
    }
    const { status, text } = await send('POST', '/database/restore', { bookmark: point.bookmark });
    const stopped = stop && stop.queries <= 0;
    stop = undefined;
    if (point.database !== database) {
      expect({ status, text }).toMatchObject({
        status: 409,
        text: expect.stringContaining('bookmark_of_another_database'),
      });
      return;
    }
    expect({ status, text }).toMatchObject({ status: 200 });
    database.has = new Set(point.has);
    database.restored = true;
    if (stopped) {
      expect(JSON.parse(text)).toMatchObject({
        migrationsError: expect.stringContaining('stopped'),
      });
      await settleStoppedDatabaseRestores(env.db, env);
    } else {
      expect(JSON.parse(text)).toMatchObject({ applied: namesOf(database.has) });
    }
  };

  const rollback = async () => {
    const { text: listed } = await send('GET', '/deployments');
    const { deployments: rows } = JSON.parse(listed) as {
      deployments: Array<{ id: string; retained: boolean; applied_migrations: string | null }>;
    };
    const candidates = rows.filter(({ id, retained }) => retained && id !== live?.id);
    if (candidates.length === 0) {
      return;
    }
    const row = pick(candidates);
    const target = deployments.find(({ id }) => id === row.id)!;
    const { database } = target;
    log.push(`roll back to ${target.id} on ${database.binding} [${namesOf(target.files)}]`);
    const unreverted = namesOf(without(database.has, target.ran));
    const missing = database.restored ? namesOf(without(target.files, database.has)) : [];

    // What every CLI shows before it asks, from the two lists of the answer.
    const appliedIn = (id: string | undefined) =>
      JSON.parse(
        rows.find((other) => other.id === id)?.applied_migrations ?? '[]',
      ) as Array<string>;
    const known = new Set(appliedIn(target.id));
    expect(
      appliedIn(live?.id)
        .filter((name) => !known.has(name))
        .sort(),
    ).toEqual(unreverted);

    let answer = await send('POST', '/rollback', { deploymentId: target.id });
    const confirmed: Record<string, Array<string>> = {};
    if (missing.length > 0) {
      const body = JSON.parse(answer.text) as { missingMigrations: Array<string> };
      expect([answer.status, body.missingMigrations?.sort()]).toEqual([409, missing]);
      confirmed.allowMissingMigrations = body.missingMigrations;
      answer = await send('POST', '/rollback', { deploymentId: target.id, ...confirmed });
    }
    if (unreverted.length > 0) {
      const body = JSON.parse(answer.text) as { destructiveMigrations: Array<string> };
      expect([answer.status, body.destructiveMigrations?.sort()]).toEqual([400, unreverted]);
      confirmed.allowDestructive = unreverted;
      answer = await send('POST', '/rollback', { deploymentId: target.id, ...confirmed });
    }
    expect(answer).toMatchObject({ status: 200 });
    live = target;
  };

  for (let step = 0; step < STEPS; step++) {
    if (!live || chance(0.3)) {
      await deploy();
    } else {
      await pick([migrate, rename, rename, restore, restore, rollback, rollback])(live);
    }
    for (const { sqlite, has } of databases) {
      const read = (query: string) => {
        try {
          return sqlite
            .prepare(query)
            .all()
            .map(({ value }) => value);
        } catch {
          return [];
        }
      };
      expect(read('SELECT name AS value FROM _void_migrations ORDER BY name')).toEqual(
        namesOf(has),
      );
      expect(read('SELECT id AS value FROM ran ORDER BY id')).toEqual(
        Array.from(has, ({ id }) => id).sort(),
      );
    }
  }
}

it.each(Array.from({ length: SEEDS }, (_, index) => FIRST_SEED + index))(
  'agrees with what two databases really have in random sequence %i',
  async (seed) => {
    const log: Array<string> = [];
    try {
      await runSequence(seed, log);
    } catch (error) {
      (error as Error).message = `Seed ${seed}:\n${log.join('\n')}\n\n${(error as Error).message}`;
      throw error;
    }
  },
  60_000,
);
