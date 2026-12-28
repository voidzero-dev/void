import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { generateBindingTypes } from '../../src/codegen/binding-types.ts';
import { prepareProject } from '../../src/codegen/prepare.ts';
import { scanWorkflowModules } from '../../src/workflows/scan.ts';

const workspaceRoot = join(import.meta.dirname, '..', '..', '..', '..');
const typescript7 = join(workspaceRoot, 'node_modules/tsrs/bin/tsrs');
/** The catalog's TypeScript 6, which svelte-check, vue-tsc and Angular still use. */
const typescript6 = createRequire(join(workspaceRoot, 'playground/sveltekit/package.json')).resolve(
  'typescript/lib/tsc.js',
);
let playground: IsolatedPlayground;

beforeAll(async () => {
  playground = await createIsolatedPlayground(workspaceRoot, 'playground/react-pages');
});

afterAll(async () => {
  await playground?.cleanup();
});

const baseOptions = {
  target: 'ES2022',
  lib: ['ES2022', 'DOM', 'DOM.Iterable'],
  module: 'NodeNext',
  moduleResolution: 'NodeNext',
  strict: true,
  noEmit: true,
  jsx: 'react-jsx',
};

/** Type-check files as a consumer of the built packages, and return the errors. */
async function typecheck(
  name: string,
  files: Record<string, string>,
  compilerOptions: Record<string, unknown> = {},
  compiler = typescript7,
): Promise<Array<string>> {
  // Nested in the app, so that `void` resolves to the package the app has installed.
  const root = join(playground.root, `.tmp-${name}`);
  for (const [file, source] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), source);
  }
  // The app doesn't depend on Drizzle. Give it the copy that Void uses.
  await mkdir(join(root, 'node_modules'));
  await symlink(
    join(workspaceRoot, 'packages/void/node_modules/drizzle-orm'),
    join(root, 'node_modules/drizzle-orm'),
    'junction',
  );
  await writeFile(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        ...baseOptions,
        skipLibCheck: true,
        types: ['void/env'],
        ...compilerOptions,
      },
      files: Object.keys(files),
    }),
  );
  const { error, stdout, stderr } = await spawnAsync(
    process.execPath,
    [compiler, '--project', root, '--pretty', 'false'],
    { encoding: 'utf8', timeout: 60_000 },
  );
  expect(error).toBeUndefined();
  expect(stderr).toBe('');
  return stdout.split('\n').filter((line) => line.includes('error TS'));
}

const browserCode = `
import type { Props } from './index.server.ts';
export function mount(host: HTMLElement, props: Props) {
  const title = document.createElement('h1');
  title.append(props.title);
  host.append(title);
  host.prepend(document.createElement('hr'));
}
`;

const serverCode = `
import { defineHandler } from 'void';
import type { InferProps } from 'void';
export type Props = InferProps<typeof loader>;
export const loader = defineHandler(async (c) => {
  const { results } = await c.env.DB.prepare('select title from posts').all<{ title: string }>();
  // @ts-expect-error rows are typed
  void results[0]?.missing;
  return { title: results[0]?.title ?? '' };
});
export const download = defineHandler(async (c) => {
  const object = await c.env.STORAGE.get('file');
  if (!object) return c.notFound();
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  return new Response(object.body, { headers });
});
export const upload = defineHandler(async (c) => {
  await c.env.STORAGE.put('file', c.req.raw.body);
  await c.env.KV.put('file', c.req.raw.body!);
  c.executionCtx.waitUntil(c.env.KV.delete('old'));
  return c.env.JOBS_API.fetch(c.req.raw);
});
`;

const workerCode = `
import { DurableObject, WorkerEntrypoint, env } from 'cloudflare:workers';
import { EmailMessage } from 'cloudflare:email';
import type { D1Database, DurableObjectNamespace, Fetcher } from 'void/cloudflare';
import { createDb, db, getBookmark, sql } from 'void/db';
import { drizzle } from 'drizzle-orm/d1';

export class Counter extends DurableObject {
  add(by: number) { this.ctx.storage.sql.exec('select 1'); return by; }
}
export class Api extends WorkerEntrypoint {
  hello() { return 'hello'; }
}
export const call = (counters: DurableObjectNamespace<Counter>, api: Fetcher<Api>) =>
  [counters.get(counters.newUniqueId()).add(1), api.hello()];
export const message = new EmailMessage('a@example.com', 'b@example.com', 'hello');

export const query = (database: D1Database) => createDb(database);
query(env.DB);
// @ts-expect-error a bucket is not a database
query(env.STORAGE);
// @ts-expect-error undeclared methods are errors, not any
env.DB.missing();

const result = await db.run(sql\`select 1\`);
export const changes: number = result.meta.changes;
// @ts-expect-error the result is typed, not any
void result.missing;
const [batched] = await db.batch([db.run(sql\`select 1\`)]);
// @ts-expect-error the result is typed, not any
void batched.missing;

const direct = drizzle(env.DB);
getBookmark(direct);
const directResult = await direct.run(sql\`select 1\`);
export const directChanges: number = directResult.meta.changes;
// @ts-expect-error the result is typed, not any
void directResult.missing;
// @ts-expect-error a string is not a database
drizzle('nope');

export const country = (request: Request) => request.cf?.country;
// @ts-expect-error the country is typed, not any
export const wrongCountry = (request: Request): number | undefined => request.cf?.country;
export const cached = fetch('https://example.com', { cf: { cacheTtl: 60 } });
// @ts-expect-error the options are typed, not any
export const wrong = fetch('https://example.com', { cf: { cacheTtl: 'long' } });
`;

/** Calls that return an object with a `dispose` method. */
const disposableCode = {
  'rooms.ts': `
import { DurableObject, RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';
export class Session extends RpcTarget { name() { return 'a'; } }
export class Accounts extends WorkerEntrypoint { login() { return new Session(); } }
export class Room extends DurableObject { join() { return new Session(); } }
`,
  'dispose.ts': `
import type { DurableObjectNamespace, Fetcher, Workflow } from 'void/cloudflare';
import type { Accounts, Room } from './rooms.ts';
export async function run(accounts: Fetcher<Accounts>, rooms: DurableObjectNamespace<Room>, flow: Workflow) {
  using session = await accounts.login();
  (await rooms.getByName('x').join())[Symbol.dispose]();
  using updates = await (await flow.get('x')).subscribe();
  // @ts-expect-error the session is typed, not any
  void session.missing;
  return [await session.name(), updates];
}
`,
};

/** Passes Void's bindings to functions that take Cloudflare's global types. */
const globalTypesCode = `
import { WorkerEntrypoint, env } from 'cloudflare:workers';
import { defineScheduled } from 'void/handler';
import type * as Cloudflare from 'void/cloudflare';
import type { Accounts, Room } from './rooms.ts';
const track = (ctx: ExecutionContext) => ctx.waitUntil(Promise.resolve());
export const job = defineScheduled((_controller, _env, ctx) => track(ctx));
export class Tracker extends WorkerEntrypoint { go() { track(this.ctx); } }
const page = (assets: Fetcher) => assets.fetch('https://example.com/index.html');
export const home = () => page(env.ASSETS);
const join = (rooms: DurableObjectNamespace<Room>) => rooms.getByName('x').join();
const login = (accounts: Fetcher<Accounts>) => accounts.login();
const start = (workflow: Workflow) => workflow.create();
export const all = (
  rooms: Cloudflare.DurableObjectNamespace<Room>,
  accounts: Cloudflare.Fetcher<Accounts>,
  workflow: Cloudflare.Workflow,
) => [join(rooms), login(accounts), start(workflow)];
// TypeScript can't finish comparing two copies of these.
export const state = (value: Cloudflare.DurableObjectState): DurableObjectState => value;
export const loader = (value: Cloudflare.WorkerLoader): WorkerLoader => value;
export const handler = (value: ExportedHandler): Cloudflare.ExportedHandler => value;
// @ts-expect-error the types are the app's own, not any
export const wrong = (value: Cloudflare.KVNamespace): R2Bucket => value;
`;

/** Exports without a type of their own, so TypeScript writes one into the declarations. */
const libraryCode = `
import { env } from 'cloudflare:workers';
import { defineHandler } from 'void';
import { sandbox } from 'void/sandbox';
import { storage } from 'void/storage';
import type { DurableObjectNamespace, Fetcher, Queue, Workflow } from 'void/cloudflare';
import type { Accounts, Room } from './rooms.ts';
export const kv = () => env.KV;
export const upload = () => storage.head('x');
export const boxes = () => sandbox;
export const country = defineHandler((c) => c.req.raw.cf);
export const jobs = (queue: Queue<{ id: 1 }>) => queue;
export const rooms = (namespace: DurableObjectNamespace<Room>) => namespace;
export const join = (namespace: DurableObjectNamespace<Room>) => namespace.getByName('x').join();
export const login = (accounts: Fetcher<Accounts>) => accounts.login();
export const start = (workflow: Workflow<{ id: string }>) => workflow.create();
`;

/** Uses the declarations of `libraryCode` in another app. */
const libraryUserCode = `
import type { DurableObjectNamespace, KVNamespace, Queue } from 'void/cloudflare';
import * as library from './dist/library.js';
import type { Room } from './dist/rooms.js';
export const kv: KVNamespace = library.kv();
export const jobs = (queue: Queue<{ id: 1 }>): Queue<{ id: 1 }> => library.jobs(queue);
export const rooms = (namespace: DurableObjectNamespace<Room>): DurableObjectNamespace<Room> =>
  library.rooms(namespace);
export const join = async (namespace: DurableObjectNamespace<Room>) => {
  using session = await library.join(namespace);
  // @ts-expect-error the session is typed, not any
  void session.missing;
  return await session.name();
};
// @ts-expect-error the namespace is typed, not any
void library.kv().missing;
// @ts-expect-error the object is typed, not any
void library.upload().missing;
`;

const bindings = generateBindingTypes({
  cloudflare: { services: [{ binding: 'JOBS_API' }] },
})!;

/** One binding of each kind that the `cloudflare` config takes. */
const everyBinding = {
  ...Object.fromEntries(
    [
      'kv_namespaces',
      'd1_databases',
      'r2_buckets',
      'services',
      'workflows',
      'hyperdrive',
      'vectorize',
      'analytics_engine_datasets',
      'dispatch_namespaces',
      'mtls_certificates',
      'secrets_store_secrets',
      'worker_loaders',
      'vpc_services',
      'ai_search_namespaces',
      'ai_search',
      'agent_memory',
      'artifacts',
      'pipelines',
      'k2',
    ].map((kind) => [kind, [{ binding: `MY_${kind.toUpperCase()}` }]]),
  ),
  ...Object.fromEntries(
    ['ai', 'browser', 'analytics', 'images', 'stream', 'media', 'version_metadata'].map((kind) => [
      kind,
      { binding: `MY_${kind.toUpperCase()}` },
    ]),
  ),
  send_email: [{ name: 'MY_EMAIL' }],
  ratelimits: [{ name: 'MY_RATE_LIMITER' }],
  queues: { producers: [{ binding: 'MY_QUEUE', queue: 'jobs' }] },
  durable_objects: { bindings: [{ name: 'MY_ROOM', class_name: 'Room' }] },
};

const app = {
  'client.ts': browserCode,
  'index.server.ts': serverCode,
  'worker.ts': workerCode,
  'bindings.d.ts': bindings,
};

describe("Cloudflare's types in an app", () => {
  it("leaves the browser's own types alone", async () => {
    expect(await typecheck('app', app)).toEqual([]);
  });

  it('lets an app dispose of RPC results and Workflow subscriptions', async () => {
    expect(
      await typecheck('dispose', disposableCode, {
        lib: [...baseOptions.lib, 'ESNext.Disposable'],
      }),
    ).toEqual([]);
  });

  it('makes only the D1 types that Drizzle uses global', async () => {
    const errors = await typecheck('globals', {
      'server.ts': `import type {} from 'void';\nimport type {} from 'void/db';\nexport type Named = [D1Database, D1Result, KVNamespace, ExecutionContext];\n`,
    });
    expect(errors.map((error) => error.match(/'(\w+)'/)?.[1])).toEqual([
      'KVNamespace',
      'ExecutionContext',
    ]);
  });

  it.each([
    ["with the browser's types", ['ES2022', 'DOM', 'DOM.Iterable', 'ESNext.Disposable']],
    ["without the browser's types", ['ES2022', 'ESNext.Disposable']],
  ])("passes Void's values to Cloudflare's global types %s", async (name, lib) => {
    const errors = await typecheck(
      `global-types-${name.replaceAll(/\W/g, '-')}`,
      { ...disposableCode, 'bindings.d.ts': bindings, 'global-types.ts': globalTypesCode },
      {
        lib,
        types: ['void/env', join(workspaceRoot, 'node_modules/@cloudflare/workers-types')],
      },
    );
    expect(errors).toEqual([]);
  });

  it('types an app whose global types come from an older @cloudflare/workers-types', async () => {
    const globals = await readFile(
      join(workspaceRoot, 'node_modules/@cloudflare/workers-types/index.d.ts'),
      'utf8',
    );
    const errors = await typecheck('older-globals', {
      'worker-configuration.d.ts': globals.replaceAll(/\bWorkerLoader\b/g, 'EarlierName'),
      'worker.ts': `
import type { KVNamespace as Store, WorkerLoader } from 'void/cloudflare';
export const store = (value: Store): KVNamespace => value;
export const load = (loader: WorkerLoader) => loader.get('name', () => { throw new Error(); });
// @ts-expect-error Void has the type that the older version lacks
export const wrong = (loader: WorkerLoader) => loader.missing;
`,
    });
    expect(errors).toEqual([]);
  });

  it('gives an app the globals when it lists @cloudflare/workers-types', async () => {
    const { 'client.ts': _browserCode, ...server } = app;
    const errors = await typecheck(
      'opted-in',
      {
        ...server,
        'globals.ts': `
import { DurableObject } from 'cloudflare:workers';
// The globals and the module have to come from the same declarations.
export class Runner extends DurableObject {
  get container(): Container | undefined { return this.ctx.container; }
}
export const rewriter = new HTMLRewriter();
export const query = (database: D1Database, request: Request) => [database, request.cf];
export function upgrade() {
  const { 0: client, 1: socket } = new WebSocketPair();
  socket.accept();
  return new Response(null, { status: 101, webSocket: client });
}
`,
      },
      { types: ['void/env', join(workspaceRoot, 'node_modules/@cloudflare/workers-types')] },
    );
    expect(errors).toEqual([]);
  });

  it("types an app without the browser's types", async () => {
    const errors = await typecheck(
      'no-browser-types',
      {
        'worker.ts': `
import { env } from 'cloudflare:workers';
export async function load() {
  const response = await env.ASSETS.fetch('https://example.com');
  const object = await env.STORAGE.get('file');
  const reader = object!.body.getReader();
  // @ts-expect-error the response is typed, not any
  void response.missing;
  // @ts-expect-error the stream is typed, not any
  void reader.missing;
  return response.status;
}
`,
      },
      { lib: ['ES2022'] },
    );
    expect(errors).toEqual([]);
  });

  it("types an app without the browser's types that lists @cloudflare/workers-types", async () => {
    const errors = await typecheck(
      'opted-in-no-browser-types',
      {
        'server.ts': `
import { defineHandler } from 'void';
export const GET = defineHandler((c) => {
  // @ts-expect-error the request is typed, not any
  void c.req.raw.missing;
  return Response.json(c.req.raw.cf);
});
`,
      },
      {
        lib: ['ES2022'],
        types: ['void/env', join(workspaceRoot, 'node_modules/@cloudflare/workers-types')],
      },
    );
    expect(errors).toEqual([]);
  });

  it.each([
    ['7', typescript7],
    ['6', typescript6],
  ])(
    'writes declarations that another app can use, with TypeScript %s',
    async (version, compiler) => {
      const library = `library-${version}`;
      const lib = ['ES2022', 'DOM', 'DOM.Iterable', 'ESNext.Disposable'];
      const globals = join(workspaceRoot, 'node_modules/@cloudflare/workers-types');
      expect(
        await typecheck(
          library,
          { 'rooms.ts': disposableCode['rooms.ts'], 'library.ts': libraryCode },
          {
            lib,
            noEmit: false,
            composite: true,
            emitDeclarationOnly: true,
            outDir: 'dist',
            rewriteRelativeImportExtensions: true,
          },
          compiler,
        ),
      ).toEqual([]);
      const read = (file: string) =>
        readFile(join(playground.root, `.tmp-${library}`, 'dist', file), 'utf8');
      const files = {
        'dist/library.d.ts': await read('library.d.ts'),
        'dist/rooms.d.ts': await read('rooms.d.ts'),
        'app.ts': libraryUserCode,
      };
      // An app that has Cloudflare's global types gets those, and not a copy of them.
      const [without, withGlobals] = await Promise.all(
        [['void/env'], ['void/env', globals]].map((types, index) =>
          typecheck(`library-user-${version}-${index}`, files, { lib, types }, compiler),
        ),
      );
      expect(without).toEqual([]);
      expect(withGlobals).toEqual([]);
    },
  );

  it('refuses to use a Cloudflare class as a value', async () => {
    const errors = await typecheck('values', {
      'server.ts': `import { HTMLRewriter } from 'void/cloudflare';\nexport const rewriter = new HTMLRewriter();\n`,
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('TS2693');
  });
});

// With skipLibCheck, a declaration that names an unknown type turns it into `any` in every app.
describe('shipped declarations', () => {
  /**
   * Errors in Void's own declarations, and every type that its dependencies name and an app can't
   * find. Other errors in a dependency aren't ours to fix.
   */
  async function checkDeclarations(
    name: string,
    files: Array<string>,
    compilerOptions: Record<string, unknown>,
  ): Promise<Array<string>> {
    const root = join(playground.root, `.tmp-${name}`);
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { ...baseOptions, skipLibCheck: false, ...compilerOptions },
        files,
      }),
    );
    const { stdout } = await spawnAsync(
      process.execPath,
      [join(workspaceRoot, 'node_modules/tsrs/bin/tsrs'), '--project', root, '--pretty', 'false'],
      { encoding: 'utf8' },
    );
    return stdout.split('\n').filter(
      (line) =>
        line.includes('error TS') &&
        (!line.split('(')[0]?.includes('node_modules/') ||
          (/Cannot find (?:name|namespace) /.test(line) &&
            // Drizzle's internal session class names more D1 types. Apps don't see them.
            !line.includes('/drizzle-orm/d1/session.d.ts'))),
    );
  }

  it('resolve every type they name', async () => {
    const packages = await readdir(join(workspaceRoot, 'packages'));
    const files = (
      await Promise.all(
        packages.map(async (name) => {
          const dist = join(workspaceRoot, 'packages', name, 'dist');
          const names = await readdir(dist, { recursive: true }).catch(() => []);
          return names.filter((file) => /\.d\.m?ts$/.test(file)).map((file) => join(dist, file));
        }),
      )
    ).flat();
    expect(files.length).toBeGreaterThan(100);
    expect(await checkDeclarations('declarations', files, { types: ['node'] })).toEqual([]);
  });

  it('resolve every type in the files that `void prepare` writes', async () => {
    const app = await createIsolatedPlayground(workspaceRoot, 'playground/kitchen-sink');
    try {
      await mkdir(join(app.root, 'workflows'));
      await writeFile(
        join(app.root, 'workflows/welcome.ts'),
        `import { defineWorkflow } from 'void/workflows';\nexport default defineWorkflow({ async run() {} });\n`,
      );
      await prepareProject(app.root);
      const generated = join(app.root, '.void');
      await writeFile(
        join(generated, 'bindings.d.ts'),
        generateBindingTypes({ cloudflare: everyBinding }, scanWorkflowModules(app.root), true)!,
      );
      const names = (await readdir(generated)).filter((name) => name.endsWith('.d.ts')).sort();
      expect(names).toEqual(['bindings.d.ts', 'db.d.ts', 'env.d.ts', 'queues.d.ts', 'routes.d.ts']);
      await writeFile(
        join(generated, 'tsconfig.check.json'),
        JSON.stringify({
          extends: '../tsconfig.json',
          compilerOptions: { skipLibCheck: false },
          include: [],
          files: names,
        }),
      );
      const { stdout } = await spawnAsync(
        process.execPath,
        [
          join(workspaceRoot, 'node_modules/tsrs/bin/tsrs'),
          '--project',
          join(generated, 'tsconfig.check.json'),
          '--pretty',
          'false',
        ],
        { encoding: 'utf8' },
      );
      expect(stdout.split('\n').filter((line) => line.split('(')[0]?.includes('.void/'))).toEqual(
        [],
      );
    } finally {
      await app.cleanup();
    }
  });

  it.each([
    ["with the browser's types", {}],
    ["without the browser's types", { lib: ['ES2022'] }],
    ["with only Node's types", { lib: ['ES2022'], types: ['node'] }],
  ])("resolve Cloudflare's types %s", async (name, compilerOptions) => {
    const dist = join(workspaceRoot, 'packages/void/dist');
    const files = ['cloudflare.d.mts', 'cloudflare-own.d.mts', 'cloudflare-modules.d.ts'].map(
      (file) => join(dist, file),
    );
    expect(
      await checkDeclarations(name.replaceAll(/\W/g, '-'), files, {
        types: [],
        ...compilerOptions,
      }),
    ).toEqual([]);
  });
});
