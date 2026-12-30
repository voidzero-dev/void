import { mkdir, readFile, readdir, realpath, symlink, writeFile } from 'node:fs/promises';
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
  // The app doesn't depend on these packages. Give it the copies that Void uses.
  for (const dependency of ['drizzle-orm', '@cloudflare/sandbox', '@void/isr']) {
    await mkdir(dirname(join(root, 'node_modules', dependency)), { recursive: true });
    await symlink(
      await realpath(join(workspaceRoot, 'packages/void/node_modules', dependency)),
      join(root, 'node_modules', dependency),
      'junction',
    );
  }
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
import type { D1Database, DurableObjectNamespace, Fetcher, IncomingRequestCfProperties } from 'void/cloudflare';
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

type RequestCf = NonNullable<Request['cf']>;
// A request to another server has options in cf, and an incoming one has metadata.
export const outgoing: RequestCf = { cacheTtl: 30 };
export const incoming = (metadata: IncomingRequestCfProperties): RequestCf => metadata;
export const country = (request: Request) => request.cf?.country;
// @ts-expect-error the country is unknown, not any
export const wrongCountry = (request: Request): number | undefined => request.cf?.country;
// @ts-expect-error cf is typed, not any
export const wrongCf = (request: Request): string | undefined => request.cf;
export const rebuild = (request: Request) => new Request(request, { cf: { cacheTtl: 30 } });
export const cached = fetch('https://example.com', { cf: { cacheTtl: 60 } });
// @ts-expect-error the options are typed, not any
export const wrong = fetch('https://example.com', { cf: { cacheTtl: 'long' } });
`;

/**
 * Uses Cloudflare's types the way an app could when every Void entry loaded them as globals. The
 * expected errors are the ones that such an app had.
 */
const publicTypesCode = `
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import * as Sandbox from '@cloudflare/sandbox';
import { D1PreparedQuery, SQLiteD1Session } from 'drizzle-orm/d1';
import { defineHandler, defineQueue } from 'void';
import type { CfProperties, Container, D1Database, DurableObjectNamespace, DurableObjectState, ExportedHandler, Fetcher, IncomingRequestCfProperties, MessageBatch, Queue, RequestInit as WorkerRequestInit } from 'void/cloudflare';
import { DirectoryBackup, DirectoryBackupGateway, Files, S3Gateway, S3Mount } from 'void/sandbox';

// Service bindings
export const forward = defineHandler(async (c) => {
  await c.env.JOBS_API.fetch(c.req.raw);
  await c.env.JOBS_API.fetch(new URL('/index.html', c.req.url), c.req.raw);
  await c.env.JOBS_API.fetch('https://example.com', { cache: 'force-cache', cf: { cacheTtl: 60 } });
  await fetch(new URL('/index.html', c.req.url), c.req.raw);
  await c.env.JOBS_API.fetch(new Request(c.req.raw, { headers: new Headers() }), { encodeResponseBody: 'manual' });
  // @ts-expect-error a number of seconds
  await c.env.JOBS_API.fetch('https://example.com', { cf: { cacheTtl: 'long' } });
  // @ts-expect-error one of two words
  await c.env.JOBS_API.fetch('https://example.com', { encodeResponseBody: 'later' });
  // @ts-expect-error not an option
  await c.env.JOBS_API.fetch('https://example.com', { missing: true });
  // @ts-expect-error not a cache mode
  await c.env.JOBS_API.fetch('https://example.com', { cache: 'sometimes' });
  // A route has the same cf as every other request.
  const cf: CfProperties | undefined = c.req.raw.cf;
  // @ts-expect-error cf is typed, not any
  void (c.req.raw.cf satisfies string | undefined);
  await fetch('https://example.com', { cf });
  const metadata = c.req.raw.cf as IncomingRequestCfProperties | undefined;
  const country: string | undefined = metadata?.country;
  // @ts-expect-error the country is typed
  void (metadata?.country satisfies number | undefined);
  void country;
  const response = await c.env.JOBS_API.fetch(c.req.raw);
  // @ts-expect-error the response is typed
  void response.missing;
  return response;
});
export const init = (value: WorkerRequestInit<{ mine: 1 }>) => value.cf?.mine;
// @ts-expect-error the cf options are the ones that the type names
export const wrongInit = (value: WorkerRequestInit<{ mine: 1 }>) => value.cf?.other;
class Accounts extends WorkerEntrypoint { login(name: string) { return name.length; } }
export const login = async (accounts: Fetcher<Accounts>): Promise<number> => await accounts.login('a');
// @ts-expect-error the argument is typed
export const wrongLogin = (accounts: Fetcher<Accounts>) => accounts.login(1);

// D1
export async function prepared(query: D1PreparedQuery, session: SQLiteD1Session<any, any>, parameters: Parameters<typeof session.prepareQuery>) {
  const changes: number = (await query.run()).meta.changes;
  // @ts-expect-error the result is typed
  void (await query.run()).missing;
  // @ts-expect-error a number
  const wrong: string = (await query.run()).meta.changes;
  // @ts-expect-error the result is typed
  void (await session.prepareQuery(...parameters).run()).missing;
  // @ts-expect-error a number
  const alsoWrong: string = (await session.prepareQuery(...parameters).run()).meta.changes;
  return [changes, wrong, alsoWrong];
}
export const rows = async (database: D1Database) => {
  const { results, meta } = await database.withSession('first-primary').prepare('select 1').bind(1).all<{ id: number }>();
  // @ts-expect-error the row is typed
  void results[0]?.missing;
  return [results[0]?.id, meta.rows_read];
};

// Sandbox
export const files = (value: Files): Sandbox.Files => value;
export const originalFiles = (value: Sandbox.Files): Files => value;
export const backup = (value: Sandbox.DirectoryBackup): DirectoryBackup => value;
export const mount = (value: S3Mount): Sandbox.S3Mount => value;
export const gateways: [typeof Sandbox.S3Gateway, typeof Sandbox.DirectoryBackupGateway] = [S3Gateway, DirectoryBackupGateway];
export const open = (container: Container) => new Files(container).readFile('/a');
// @ts-expect-error a container has exec()
new Files({ exec: 1 });

// Handlers
export const handler: ExportedHandler<{}, { id: number }, { tenant: string }> = {
  fetch(request, _env, ctx) {
    ctx.waitUntil(Promise.resolve());
    const tenant: string | undefined = request.cf?.hostMetadata?.tenant;
    const country: string | undefined = request.cf?.country;
    // @ts-expect-error the metadata is typed
    void request.cf?.hostMetadata?.missing;
    // @ts-expect-error the country is typed
    const wrong: number | undefined = request.cf?.country;
    return Response.json([tenant, country, wrong, request.headers.get('a')]);
  },
  queue(batch) {
    for (const message of batch.messages) {
      const id: number = message.body.id;
      // @ts-expect-error the body is typed
      void message.body.missing;
      message.retry({ delaySeconds: id });
    }
  },
  scheduled(controller) { void controller.cron.length; },
  async email(message) { await message.forward('a@example.com', new Headers()); },
};
export const run = (request: Request) => handler.fetch?.(request as never, {}, {} as never);
export const plain: ExportedHandler = { fetch: (request) => fetch(request) };

// Durable Objects
export class Room extends DurableObject {
  join(name: string) { return this.ctx.storage.sql.exec<{ n: number }>('select 1 as n').one().n + name.length; }
  override async fetch(request: Request) { return new Response(request.body); }
  override async alarm() { await this.ctx.storage.setAlarm(Date.now()); }
}
export const room = async (rooms: DurableObjectNamespace<Room>, request: Request): Promise<number> => {
  const stub = rooms.get(rooms.idFromName('a'), { locationHint: 'weur' });
  await stub.fetch(request);
  await stub.fetch(new URL('/index.html', request.url), request);
  // @ts-expect-error the argument is typed
  void stub.join(1);
  // @ts-expect-error the hint is typed
  rooms.get(rooms.idFromName('a'), { locationHint: 'moon' });
  return await stub.join('a');
};
export const state = async (ctx: DurableObjectState) => {
  const value = await ctx.storage.get<number>('a');
  // @ts-expect-error a number
  const wrong: string | undefined = value;
  return [ctx.id.toString(), wrong];
};

// Queues
export const send = async (queue: Queue<{ id: number }>) => {
  await queue.send({ id: 1 }, { delaySeconds: 1 });
  await queue.sendBatch([{ body: { id: 1 } }]);
  // @ts-expect-error the body is typed
  await queue.send({ id: 'a' });
};
export const receive = (batch: MessageBatch<{ id: number }>) => batch.messages.map((message) => message.body.id);
export const consumer = defineQueue<{ id: number }>(async (batch) => {
  for (const message of batch.messages) {
    // @ts-expect-error the body is typed
    void message.body.missing;
    message.ack();
  }
});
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
import type { DurableObjectNamespace, Fetcher, Queue, Request, Workflow } from 'void/cloudflare';
import type { Accounts, Room } from './rooms.ts';
export const kv = () => env.KV;
export const upload = () => storage.head('x');
export const boxes = () => sandbox;
export const country = defineHandler((c) => c.req.raw.cf);
export const copy = (request: Request<unknown, { tenant: string }>) => request.clone();
export const jobs = (queue: Queue<{ id: 1 }>) => queue;
export const rooms = (namespace: DurableObjectNamespace<Room>) => namespace;
export const join = (namespace: DurableObjectNamespace<Room>) => namespace.getByName('x').join();
export const login = (accounts: Fetcher<Accounts>) => accounts.login();
export const start = (workflow: Workflow<{ id: string }>) => workflow.create();
`;

/** Uses the declarations of `libraryCode` in another app. */
const libraryUserCode = `
import type { DurableObjectNamespace, KVNamespace, Queue, Request } from 'void/cloudflare';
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
export const tenant = (request: Request<unknown, { tenant: string }>): string | undefined =>
  library.copy(request).cf?.tenant;
// @ts-expect-error the namespace is typed, not any
void library.kv().missing;
// @ts-expect-error the object is typed, not any
void library.upload().missing;
`;

/** Passes what Cloudflare's types hand out to the classes that the app has from another library. */
const sharedTypesCode = `
import type * as Cloudflare from 'void/cloudflare';
type ImageOptions = NonNullable<Parameters<Cloudflare.ImageTransformationResult['response']>[0]>;
export const headers = (options: ImageOptions) => new Headers(options.headers);
export const image = (result: Cloudflare.ImageTransformationResult, headers: Headers) =>
  [result.response({ headers }), result.response({ headers: { a: 'b' } })];
// @ts-expect-error the headers are typed, not any
export const wrongHeaders = (options: ImageOptions): number | undefined => options.headers;
export const respond = (body: Cloudflare.BodyInit, init: Cloudflare.ResponseInit) =>
  [new Response(body, init), new Request('https://example.com', { body, headers: init.headers })];
// @ts-expect-error the body is typed, not any
export const wrongBody = (body: Cloudflare.BodyInit): number => body;
// @ts-expect-error the options are typed, not any
export const wrongInit = (init: Cloudflare.ResponseInit) => init.missing;
export const upgrade = (init: Cloudflare.ResponseInit): Cloudflare.WebSocket | null | undefined => init.webSocket;
export const request = (value: Cloudflare.Request, init: Cloudflare.RequestInit) => new Request(value, init);
// The caller names the type of cf.
interface Tenant { tenant: string }
type TenantRequest = Cloudflare.Request<unknown, Tenant>;
export const tenantField = (cf: Tenant): Pick<TenantRequest, 'cf'> => ({ cf });
export const tenant = (value: TenantRequest): string | undefined => value.cf?.tenant;
// @ts-expect-error the tenant has no such field
export const wrongTenant = (value: TenantRequest) => value.cf?.tennant;
// instanceof has to remove the class from the other branch.
export const narrowed = (
  a: Cloudflare.RequestInfo | URL,
  b: TenantRequest | string,
  c: Cloudflare.Request<unknown, Cloudflare.IncomingRequestCfProperties> | string,
  d: Cloudflare.Response | string,
  e: Cloudflare.Headers | string,
  f: Cloudflare.ReadableStream<Uint8Array> | string,
  g: Cloudflare.Blob | string,
  h: Cloudflare.WebSocket | string,
) => [
  a instanceof Request ? a.url : a instanceof URL ? a.href : a.toUpperCase(),
  b instanceof Request ? b.cf?.tenant : b.toUpperCase(),
  c instanceof Request ? c.cf?.country : c.toUpperCase(),
  d instanceof Response ? d.status : d.toUpperCase(),
  e instanceof Headers ? e.get('a') : e.toUpperCase(),
  f instanceof ReadableStream ? f.locked : f.toUpperCase(),
  g instanceof Blob ? g.size : g.toUpperCase(),
  h instanceof WebSocket ? h.readyState : h.toUpperCase(),
];
const takesGlobal = (value: Request) => value.url;
const takesCloudflare = (value: Cloudflare.Request) => value.url;
export const pass = (value: Cloudflare.Request, incoming: Cloudflare.Request<unknown, Cloudflare.IncomingRequestCfProperties>, stub: Cloudflare.DurableObjectStub, api: Cloudflare.Fetcher) =>
  [value, incoming].map((each) => [fetch(each), stub.fetch(each), api.fetch(each), takesGlobal(each), takesCloudflare(each), new Request(each)]);
export const passGlobal = (value: Request, stub: Cloudflare.DurableObjectStub, api: Cloudflare.Fetcher) =>
  [fetch(value), stub.fetch(value), api.fetch(value), takesCloudflare(value), takesGlobal(value)];
export const same = (a: Cloudflare.Response, b: Cloudflare.ReadableStream, c: Cloudflare.Blob): [Response, ReadableStream, Blob] => [a, b, c];
export const back = (a: Response, b: ReadableStream, c: Blob): [Cloudflare.Response, Cloudflare.ReadableStream, Cloudflare.Blob] => [a, b, c];
`;

const clonedRequestCode = `
import type { Request as CloudflareRequest } from 'void/cloudflare';
interface Tenant { tenant: string }
export const tenant = (value: CloudflareRequest<unknown, Tenant>): string | undefined => value.clone().cf?.tenant;
// @ts-expect-error a copy has the same cf
export const wrong = (value: CloudflareRequest<unknown, Tenant>) => value.clone().cf?.tennant;
`;

/** Classes that only Cloudflare has, which extend a stream that browsers have too. */
const streamTypesCode = `
import type { DigestStream, FixedLengthStream, IdentityTransformStream } from 'void/cloudflare';
export const write = async (fixed: FixedLengthStream, digest: DigestStream, identity: IdentityTransformStream) => {
  const bytes = new Uint8Array(1);
  await fixed.writable.getWriter().write(bytes);
  // @ts-expect-error bytes, not a string
  await fixed.writable.getWriter().write('abc');
  await digest.getWriter().write(bytes);
  // @ts-expect-error bytes, not a string
  await digest.getWriter().write('abc');
  await identity.writable.getWriter().write(bytes);
  // @ts-expect-error bytes, not a string
  await identity.writable.getWriter().write('abc');
};
export const read = (fixed: FixedLengthStream, identity: IdentityTransformStream): Array<ReadableStream<Uint8Array>> => [fixed.readable, identity.readable];
// @ts-expect-error a stream of bytes
export const wrongFixed = (fixed: FixedLengthStream): ReadableStream<string> => fixed.readable;
// @ts-expect-error a stream of bytes
export const wrongIdentity = (identity: IdentityTransformStream): ReadableStream<string> => identity.readable;
export const pipe = (body: ReadableStream<Uint8Array>, identity: IdentityTransformStream, digest: DigestStream) =>
  [new Response(body.pipeThrough(identity)), body.pipeTo(digest)];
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

// `exactOptionalPropertyTypes` tells a field that is absent from one that is undefined.
const strictFlagsCode = `
import { handleFrameworkIsr, handleIsr, listIsrHosts } from '@void/isr/runtime';
import { defineHandler } from 'void';
import type { ExecutionContext, Fetcher, KVNamespace, RequestInit as WorkerInit } from 'void/cloudflare';

export const forward = defineHandler((c) =>
  c.env.JOBS_API.fetch(new URL('/index.html', c.req.url), c.req.raw),
);
export const send = (api: Fetcher, init: RequestInit) => api.fetch('https://example.com', init);
export const convert = (init: RequestInit): WorkerInit => init;
export const cached = (api: Fetcher) => api.fetch('https://example.com', { cf: { cacheTtl: 60 } });
// @ts-expect-error cf is still checked
export const wrong = (api: Fetcher) => api.fetch('https://example.com', { cf: { cacheTtl: 'a' } });

const options = { revalidate: 60, deploymentId: 'one' };
export const page = (request: Request, env: { ISR_CACHE: KVNamespace }, ctx: ExecutionContext) =>
  handleIsr(request, env, ctx, options, () => fetch(request));
export const framework = (request: Request, env: { ISR_CACHE?: KVNamespace }, ctx: ExecutionContext) =>
  handleFrameworkIsr(request, env, ctx, options, () => fetch(request));
export const hosts = (store: KVNamespace) => listIsrHosts(store, 'one');
`;

describe("Cloudflare's types in an app", () => {
  it("leaves the browser's own types alone", async () => {
    expect(await typecheck('app', app)).toEqual([]);
  });

  it.each([
    ['7', typescript7],
    ['6', typescript6],
  ])(
    'resolves Worker classes without package imports on TypeScript %s',
    async (version, compiler) => {
      const source = `
      import { WorkerEntrypoint, env } from 'cloudflare:workers';
      declare global { namespace Cloudflare { interface Env { OK: string } } }
      export class Api extends WorkerEntrypoint {
        run() {
          this.ctx.waitUntil(Promise.resolve());
          return env.OK;
        }
      }
      // @ts-expect-error undeclared bindings must still be rejected
      env.NOT_REAL;
    `;
      expect(
        await typecheck(
          `no-package-imports-${version}`,
          { 'app.ts': source },
          { module: 'ESNext', moduleResolution: 'Bundler', resolvePackageJsonImports: false },
          compiler,
        ),
      ).toEqual([]);
    },
  );

  it('lets an app dispose of RPC results and Workflow subscriptions', async () => {
    expect(
      await typecheck('dispose', disposableCode, {
        lib: [...baseOptions.lib, 'ESNext.Disposable'],
      }),
    ).toEqual([]);
  });

  it.each([
    ['7', true, typescript7],
    ['7', false, typescript7],
    ['6', true, typescript6],
  ])(
    'types what an app could do with the global types, with TypeScript %s and skipLibCheck %s',
    async (version, skipLibCheck, compiler) => {
      const globals = join(workspaceRoot, 'node_modules/@cloudflare/workers-types');
      const results = await Promise.all(
        [['void/env'], ['void/env', globals]].map(async (types, index) => {
          const name = `public-types-${version}-${skipLibCheck}-${index}`;
          const errors = await typecheck(
            name,
            { 'app.ts': publicTypesCode, 'bindings.d.ts': bindings },
            { skipLibCheck, types },
            compiler,
          );
          return errors.filter((error) => error.includes(`.tmp-${name}/`));
        }),
      );
      expect(results).toEqual([[], []]);
    },
  );

  it.each([
    ['7', typescript7],
    ['6', typescript6],
  ])(
    'passes requests and a KV namespace on under every strict flag, with TypeScript %s',
    async (version, compiler) => {
      const globals = join(workspaceRoot, 'node_modules/@cloudflare/workers-types');
      const results = await Promise.all(
        [['void/env'], ['void/env', globals]].map((types, index) =>
          typecheck(
            `strict-flags-${version}-${index}`,
            { 'app.ts': strictFlagsCode, 'bindings.d.ts': bindings },
            {
              types,
              exactOptionalPropertyTypes: true,
              noUncheckedIndexedAccess: true,
              noPropertyAccessFromIndexSignature: true,
              verbatimModuleSyntax: true,
            },
            compiler,
          ),
        ),
      );
      expect(results).toEqual([[], []]);
    },
  );

  it.each([
    ['7', typescript7],
    ['6', typescript6],
  ])(
    "fits the app's own Headers, Request and Response, with TypeScript %s",
    async (version, compiler) => {
      const node = join(workspaceRoot, 'node_modules/@types/node');
      const setups = {
        browser: {},
        'browser-and-node': { types: ['void/env', node] },
        node: { lib: ['ES2022'], types: ['void/env', node] },
        'browser-and-cloudflare': {
          types: ['void/env', join(workspaceRoot, 'node_modules/@cloudflare/workers-types')],
        },
      };
      const results = await Promise.all(
        Object.entries(setups).map(async ([setup, options]) => [
          setup,
          await typecheck(
            `shared-types-${version}-${setup}`,
            {
              'app.ts': sharedTypesCode,
              'streams.ts': streamTypesCode,
              // With both libraries, `clone()` is the browser's, which doesn't know the type of `cf`.
              ...(setup !== 'browser-and-cloudflare' && { 'clone.ts': clonedRequestCode }),
            },
            options,
            compiler,
          ),
        ]),
      );
      expect(Object.fromEntries(results)).toEqual({
        browser: [],
        'browser-and-node': [],
        node: [],
        'browser-and-cloudflare': [],
      });
    },
  );

  it('makes only the D1 types that Drizzle uses global', async () => {
    const errors = await typecheck('globals', {
      'server.ts': `import type {} from 'void';\nimport type {} from 'void/db';\nexport type Named = [D1Database, D1PreparedStatement, D1Response, D1Result, D1ExecResult, KVNamespace];\n`,
    });
    expect(errors.map((error) => error.match(/'(\w+)'/)?.[1])).toEqual([
      'D1ExecResult',
      'KVNamespace',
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

  // `void/cloudflare` has only types, so an import of a value from it fails at run time.
  it("refuses to use the namespace behind 'cloudflare:workers' as a value", async () => {
    const errors = await typecheck('namespace-value', {
      'server.ts': `import { CloudflareWorkersModule } from 'void/cloudflare';
export class Room extends CloudflareWorkersModule.DurableObject {}
export type Named = CloudflareWorkersModule.DurableObject;
`,
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/\(2,.*TS1362/);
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
    return stdout
      .split('\n')
      .filter(
        (line) =>
          line.includes('error TS') &&
          (!line.split('(')[0]?.includes('node_modules/') ||
            /Cannot find (?:name|namespace) /.test(line)),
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
