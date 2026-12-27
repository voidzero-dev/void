import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { generateBindingTypes } from '../../src/codegen/binding-types.ts';

const workspaceRoot = join(import.meta.dirname, '..', '..', '..', '..');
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
  const { stdout, stderr } = await spawnAsync(
    process.execPath,
    [join(workspaceRoot, 'node_modules/tsrs/bin/tsrs'), '--project', root, '--pretty', 'false'],
    { encoding: 'utf8' },
  );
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
import type { D1Database, DurableObjectNamespace, Fetcher, IncomingRequestCfProperties, RequestInitCfProperties } from 'void/cloudflare';
import { createDb, db, getBookmark, sql } from 'void/db';
import type { DrizzleD1Database } from 'void/db';
import { drizzle } from 'drizzle-orm/d1';
import type { DrizzleD1Database as DrizzleOwnDatabase } from 'drizzle-orm/d1';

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

// Drizzle's own type and Void's are interchangeable.
export const own: DrizzleOwnDatabase = db;
export const ours: DrizzleD1Database = drizzle(env.DB);
getBookmark(drizzle(env.DB));

export const country = (request: Request) =>
  (request as Request & { cf?: IncomingRequestCfProperties }).cf?.country;
export const cached = fetch('https://example.com', {
  cf: { cacheTtl: 60 },
} as RequestInit & { cf: RequestInitCfProperties });
`;

const bindings = generateBindingTypes({
  cloudflare: { services: [{ binding: 'JOBS_API' }] },
})!;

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

  it('adds no globals', async () => {
    const errors = await typecheck('globals', {
      'server.ts': `import type {} from 'void';\nimport type {} from 'void/db';\nexport type Named = [D1Database, KVNamespace, ExecutionContext];\n`,
    });
    expect(errors.map((error) => error.match(/'(\w+)'/)?.[1])).toEqual([
      'D1Database',
      'KVNamespace',
      'ExecutionContext',
    ]);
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

  it('refuses to use a Cloudflare class as a value', async () => {
    const errors = await typecheck('values', {
      'server.ts': `import { HTMLRewriter } from 'void/cloudflare';\nexport const rewriter = new HTMLRewriter();\n`,
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('TS1362');
  });
});

// With skipLibCheck, a declaration that names an unknown type turns it into `any` in every app.
describe('shipped declarations', () => {
  /** Errors in Void's own declarations. Those of its dependencies aren't ours to fix. */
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
        (line) => line.includes('error TS') && !line.split('(')[0]?.includes('node_modules/'),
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

  it.each([
    ["with the browser's types", {}],
    ["without the browser's types", { lib: ['ES2022'] }],
    ["with only Node's types", { lib: ['ES2022'], types: ['node'] }],
  ])("resolve Cloudflare's types %s", async (name, compilerOptions) => {
    const dist = join(workspaceRoot, 'packages/void/dist');
    const files = [join(dist, 'cloudflare.d.mts'), join(dist, 'cloudflare-modules.d.ts')];
    expect(
      await checkDeclarations(name.replaceAll(/\W/g, '-'), files, {
        types: [],
        ...compilerOptions,
      }),
    ).toEqual([]);
  });
});
