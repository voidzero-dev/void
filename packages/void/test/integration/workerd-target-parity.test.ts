/**
 * `vp dev` runs a `target: "workerd"` app on Miniflare. The build runs on standalone workerd,
 * which `vp preview` serves. KV, R2, queues, Workflows, static files and what a Worker learns
 * about its client come from different code on each side, and Cloudflare keeps only Miniflare in
 * step with its platform. This test is what tells when the two sides drift apart.
 *
 * Every request goes to both servers, and `differences()` names all that differs between the two
 * answers: the status, each header and the body. A test expects either no difference, or exactly
 * the differences listed in it, each with its reason.
 *
 * When a test fails after an update of Miniflare or workerd:
 *
 * - A listed difference is gone: delete it here, and from "Differences from `vite dev`" in
 *   `docs/integrations/workerd.md` when the guide names it.
 * - A new difference: decide whether the runtime should hide it, the dev server should warn about
 *   it, or the guide should name it. Then list it here with its reason. Do not drop the header or
 *   the field from the comparison instead.
 */
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground, StartedServer } from '../../../../test/integration-helpers.ts';
import { build, eventually, json, write } from '../helpers/workerd-server.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

/**
 * Files added to the copy of the app. The app's own routes use KV and R2 in the simplest way;
 * these routes use the options of `void/kv` and `void/storage`, and report what a Worker sees
 * of a request, whether it reaches an address, all that an instance of a Workflow says about
 * itself, and whether the batches of a queue ran at the same time.
 */
const FILES: Record<string, string> = {
  'routes/api/parity/kv.ts': `import { defineHandler } from 'void';
import { kv } from 'void/kv';

export const POST = defineHandler(async () => {
  await kv.put('options/tagged', { n: 1 }, { metadata: { tag: 'kept' } });
  await kv.put('options/expiring', 'soon', { ttl: 3600 });
  for (const name of ['a', 'b', 'c', 'd', 'e']) {
    await kv.put(\`options/page/\${name}\`, name);
  }
  const pages: Array<Array<string>> = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix: 'options/page/', limit: 2, cursor });
    pages.push(page.keys.map((key) => key.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  const listed = await kv.list({ prefix: 'options/' });
  const now = Date.now() / 1000;
  return {
    tagged: await kv.getWithMetadata('options/tagged'),
    missing: await kv.getWithMetadata('options/missing'),
    keys: listed.keys.map((key) => ({
      name: key.name,
      metadata: key.metadata ?? null,
      // In whole minutes, which both sides round to the same number.
      expiresInMinutes:
        key.expiration === undefined ? null : Math.round((key.expiration - now) / 60),
    })),
    pages,
  };
});
`,
  'routes/api/parity/r2.ts': `import { defineHandler } from 'void';
import { storage } from 'void/storage';

function summary(object: R2Object) {
  return {
    key: object.key,
    size: object.size,
    etag: object.etag,
    httpEtag: object.httpEtag,
    httpMetadata: object.httpMetadata,
    customMetadata: object.customMetadata,
    storageClass: object.storageClass,
  };
}

export const POST = defineHandler(async () => {
  const stored = await storage.put('options/letters.txt', 'abcdefghijklmnopqrstuvwxyz', {
    httpMetadata: { contentType: 'text/plain', cacheControl: 'max-age=60' },
    customMetadata: { owner: 'parity' },
  });
  for (const key of ['a.txt', 'b.txt', 'nested/c.txt', 'nested/d.txt', 'e.txt']) {
    await storage.put(\`options/list/\${key}\`, key);
  }
  const head = await storage.head('options/letters.txt');
  const middle = await storage.get('options/letters.txt', { range: { offset: 2, length: 5 } });
  const end = await storage.get('options/letters.txt', { range: { suffix: 4 } });
  const unchanged = await storage.get('options/letters.txt', {
    onlyIf: { etagDoesNotMatch: stored.etag },
  });
  const folder = await storage.list({ prefix: 'options/list/', delimiter: '/' });
  const pages: Array<Array<string>> = [];
  let cursor: string | undefined;
  do {
    const page = await storage.list({ prefix: 'options/list/', limit: 2, cursor });
    pages.push(page.objects.map((object) => object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  await storage.delete(['options/list/a.txt', 'options/list/b.txt']);
  const left = await storage.list({ prefix: 'options/list/' });
  return {
    stored: summary(stored),
    head: head && summary(head),
    missing: await storage.head('options/missing'),
    middle: middle && { range: middle.range, text: await middle.text() },
    end: end && { range: end.range, text: await end.text() },
    // R2 answers a condition that fails with the object and no body.
    unchangedHasBody: unchanged !== null && 'body' in unchanged,
    folder: {
      files: folder.objects.map((object) => object.key),
      folders: folder.delimitedPrefixes,
    },
    pages,
    left: left.objects.map((object) => object.key),
  };
});
`,
  'routes/api/parity/request.ts': `import { defineHandler } from 'void';

export const GET = defineHandler((c) => {
  const request = c.req.raw;
  return {
    url: request.url,
    headers: Object.fromEntries(request.headers),
    // The names only: in dev, the values describe the network of the machine that runs this.
    cf: Object.keys(request.cf ?? {}).sort(),
  };
});
`,
  'routes/api/parity/fetch.ts': `import { defineHandler } from 'void';

export const GET = defineHandler(async (c) => {
  try {
    const response = await fetch(c.req.query('url') ?? '');
    return { status: response.status, text: await response.text() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
});
`,
  'workflows/parity.ts': `import { defineWorkflow } from 'void/workflows';

export default defineWorkflow({
  async run(event, step) {
    const answer = await step.do('multiply', async () => 6 * 7);
    return { answer, name: event.workflowName, event: Object.keys(event).sort() };
  },
});
`,
  'routes/api/parity/workflow.ts': `import { defineHandler } from 'void';
import Parity from '../../../workflows/parity.ts';

export const POST = defineHandler(async (c) => {
  const instance = await Parity.create({ id: c.req.query('id') });
  return { id: instance.id };
});

export const GET = defineHandler(async (c) => {
  const instance = await Parity.get(c.req.query('id') ?? '');
  return instance.status();
});
`,
  // A batch has one message and takes a while, so batches that ran at the same time overlap.
  'queues/batches.ts': `import { defineQueue } from 'void';
import { kv } from 'void/kv';

export const maxBatchSize = 1;

export default defineQueue<{ id: string }>(async (batch) => {
  for (const message of batch.messages) {
    const start = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await kv.put(\`batch:\${message.body.id}\`, { start, end: Date.now() });
    message.ack();
  }
});
`,
  'routes/api/parity/batches.ts': `import { defineHandler } from 'void';
import { kv } from 'void/kv';
import { queues } from 'void/queues';

const ids = ['a', 'b', 'c'];

export const POST = defineHandler(async () => {
  await Promise.all(ids.map((id) => queues.batches.send({ id })));
  return { sent: ids.length };
});

export const GET = defineHandler(async () => {
  const runs: Array<{ start: number; end: number }> = [];
  for (const id of ids) {
    const run = await kv.get<{ start: number; end: number }>(\`batch:\${id}\`);
    if (run) {
      runs.push(run);
    }
  }
  return {
    done: runs.length,
    overlapped: runs.some((run) =>
      runs.some((other) => other !== run && other.start < run.end && run.start < other.end),
    ),
  };
});
`,
};

/** In place of the host and port of the server that answered, so both sides name the same. */
const SERVER = 'server.test';

/**
 * Headers of one answer or one connection, not of the app: the time of the answer, and what the
 * HTTP server of Vite, which both sides have in front, says about its connection.
 */
const CONNECTION_HEADERS = new Set(['connection', 'date', 'keep-alive']);

type Sent = {
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array<ArrayBuffer>;
};

type Answer = {
  status: number;
  headers: Record<string, string>;
  /** The body as text. A body that is not text is named by its length and digest. */
  body: string;
  /** The length of the body as it was sent. */
  length: number;
  /** The body, when it is JSON. */
  json: unknown;
};

/** One thing that the two answers to a request do not have in common. */
type Difference = { dev: unknown; workerd: unknown };

/** A body that is not text, as an `Answer` names it. */
function digest(bytes: Uint8Array): string {
  return `${bytes.length} bytes, sha256 ${createHash('sha256').update(bytes).digest('hex')}`;
}

function md5(content: string | Uint8Array): string {
  return createHash('md5').update(content).digest('hex');
}

async function send(server: StartedServer, request: Sent): Promise<Answer> {
  const response = await fetch(`${server.base}${request.path}`, {
    method: request.method ?? 'GET',
    headers: request.headers,
    body: request.body,
    redirect: 'manual',
  });
  const bytes = new Uint8Array(await response.arrayBuffer());
  // Not a longer port that begins with the digits of this one.
  const address = new RegExp(String.raw`127\.0\.0\.1:${server.port}(?!\d)`, 'g');
  const own = (text: string) => text.replaceAll(address, SERVER);
  const headers: Record<string, string> = {};
  // A header that comes more than once, as `Set-Cookie` does, keeps every value.
  for (const [name, value] of response.headers) {
    headers[name] = name in headers ? `${headers[name]}\n${own(value)}` : own(value);
  }
  let body: string;
  try {
    body = own(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    body = digest(bytes);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // Not JSON.
  }
  return { status: response.status, headers, body, length: bytes.length, json: parsed };
}

/** Where two JSON values differ, by the path of each place. Arrays count as one value. */
function jsonDifferences(dev: unknown, workerd: unknown, path: string): Record<string, Difference> {
  if (isDeepStrictEqual(dev, workerd)) {
    return {};
  }
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  if (!isObject(dev) || !isObject(workerd)) {
    return { [path]: { dev, workerd } };
  }
  return Object.assign(
    {},
    ...[...new Set([...Object.keys(dev), ...Object.keys(workerd)])].map((key) =>
      jsonDifferences(dev[key], workerd[key], `${path}.${key}`),
    ),
  ) as Record<string, Difference>;
}

/**
 * All that differs between the answers of the two servers to one request: `status`, a header by
 * its name, and `body`. Two JSON bodies are compared value by value, as `body.<path>`.
 */
function differences(dev: Answer, workerd: Answer): Record<string, Difference> {
  const found: Record<string, Difference> = {};
  if (dev.status !== workerd.status) {
    found.status = { dev: dev.status, workerd: workerd.status };
  }
  for (const name of new Set([...Object.keys(dev.headers), ...Object.keys(workerd.headers)])) {
    if (
      CONNECTION_HEADERS.has(name) ||
      // The length of two bodies that differ says nothing more than the bodies do.
      (name === 'content-length' && dev.length !== workerd.length)
    ) {
      continue;
    }
    if (dev.headers[name] !== workerd.headers[name]) {
      found[name] = { dev: dev.headers[name], workerd: workerd.headers[name] };
    }
  }
  if (dev.body !== workerd.body) {
    Object.assign(
      found,
      dev.json !== undefined && workerd.json !== undefined
        ? jsonDifferences(dev.json, workerd.json, 'body')
        : { body: { dev: dev.body, workerd: workerd.body } },
    );
  }
  return found;
}

describe('vp dev and vp preview of target workerd', () => {
  let playground: IsolatedPlayground;
  /** `vp dev`: the source on Miniflare, behind Vite's dev server. */
  let dev: StartedServer;
  /** `vp preview`: the build on standalone workerd, behind Vite's preview server. */
  let workerd: StartedServer;
  const servers: Array<StartedServer['child']> = [];

  function serve(script: 'dev' | 'preview', timeoutMs: number): Promise<StartedServer> {
    return startServer((port) => {
      const child = spawnFixtureServer(playground.root, script, port);
      servers.push(child);
      return child;
    }, timeoutMs);
  }

  /** The answers of both servers to one request. */
  async function both(request: Sent): Promise<{ dev: Answer; workerd: Answer }> {
    return { dev: await send(dev, request), workerd: await send(workerd, request) };
  }

  /** What differs between the answers of both servers to one request. */
  async function compare(request: Sent): Promise<Record<string, Difference>> {
    const answers = await both(request);
    return differences(answers.dev, answers.workerd);
  }

  /**
   * Asks both servers again until `done` accepts the JSON of each answer: a queue and a Workflow
   * do their work after the request that started it. Returns the last two answers.
   */
  function bothEventually(
    request: Sent,
    done: (json: Record<string, unknown>) => boolean,
  ): Promise<{ dev: Answer; workerd: Answer }> {
    const settled = (answer: Answer) =>
      typeof answer.json === 'object' &&
      answer.json !== null &&
      done(answer.json as Record<string, unknown>);
    return eventually(
      () => both(request),
      (answers) => settled(answers.dev) && settled(answers.workerd),
    );
  }

  /** Expects both servers to give one answer to a request, and returns it. */
  async function same(request: Sent): Promise<Answer> {
    const answers = await both(request);
    expect(
      differences(answers.dev, answers.workerd),
      `${request.method ?? 'GET'} ${request.path}`,
    ).toEqual({});
    return answers.workerd;
  }

  beforeAll(async () => {
    playground = await createIsolatedPlayground(ROOT, 'playground/workerd-app');
    await Promise.all(
      Object.entries(FILES).map(([path, content]) => write(playground.root, path, content)),
    );
    const built = await build(playground.root);
    expect(built.status, built.output).toBe(0);
    // Both run in the one copy, as they do for a developer. Each keeps its own data: dev in
    // `.void/v3/`, workerd in `.void/workerd/.cloudflare/`. Both start with none.
    [dev, workerd] = await Promise.all([serve('dev', 60_000), serve('preview', 30_000)]);
  });

  afterAll(async () => {
    // Also after a failed start or test, so no server outlives the run.
    await Promise.all(servers.map((child) => killChild(child)));
    await playground?.cleanup();
  });

  it('answer API requests the same: valid and invalid input, and what no route serves', async () => {
    expect((await same({ path: '/api/health' })).json).toEqual({
      status: 'ok',
      app: 'workerd-app',
    });
    expect((await same({ method: 'HEAD', path: '/api/health' })).status).toBe(200);
    expect((await same({ path: '/api/echo/alice?q=1' })).json).toEqual({
      name: 'alice',
      query: '1',
    });

    // Input that the schema of a route refuses, and a body that is not JSON.
    expect((await same({ path: '/api/echo/alice?q=1&q=2' })).status).toBe(400);
    expect((await same({ method: 'PUT', path: '/api/kv/invalid', ...json({ n: 1 }) })).status).toBe(
      400,
    );
    expect(
      (
        await same({
          method: 'PUT',
          path: '/api/kv/invalid',
          headers: { 'content-type': 'application/json' },
          body: '{not json',
        })
      ).status,
    ).toBe(400);

    expect((await same({ path: '/api/does-not-exist' })).status).toBe(404);
    expect((await same({ method: 'POST', path: '/api/health' })).status).toBe(404);
    expect((await same({ path: '/__void/ready' })).json).toEqual({ ready: true });
  });

  it('count the same in a Durable Object', async () => {
    const count = async (method: 'GET' | 'POST', name: string) =>
      (await same({ method, path: `/api/counter/${name}` })).json;
    expect(await count('GET', 'parity-a')).toEqual({ name: 'parity-a', count: 0 });
    expect(await count('POST', 'parity-a')).toEqual({ name: 'parity-a', count: 1 });
    expect(await count('POST', 'parity-a')).toEqual({ name: 'parity-a', count: 2 });
    expect(await count('POST', 'parity-b')).toEqual({ name: 'parity-b', count: 1 });
    expect(await count('GET', 'parity-a')).toEqual({ name: 'parity-a', count: 2 });
  });

  it('put, get, list and delete the same in KV', async () => {
    const alpha = { text: 'hello', n: 1 };
    expect((await same({ path: '/api/kv/alpha' })).json).toEqual({ key: 'alpha', found: false });
    expect((await same({ method: 'PUT', path: '/api/kv/alpha', ...json(alpha) })).json).toEqual({
      key: 'alpha',
      stored: true,
    });
    await same({ method: 'PUT', path: '/api/kv/beta', ...json({ text: 'world', n: 2 }) });
    expect((await same({ path: '/api/kv/alpha' })).json).toEqual({
      key: 'alpha',
      found: true,
      value: alpha,
    });
    // The list has every key of the namespace, also those of the other tests.
    expect((await same({ path: '/api/kv' })).json).toEqual({
      keys: expect.arrayContaining(['alpha', 'beta']),
    });

    expect((await same({ method: 'DELETE', path: '/api/kv/beta' })).json).toEqual({
      key: 'beta',
      deleted: true,
    });
    expect((await same({ path: '/api/kv/beta' })).status).toBe(404);
    const listed = (await same({ path: '/api/kv' })).json as { keys: Array<string> };
    expect(listed.keys).toContain('alpha');
    expect(listed.keys).not.toContain('beta');
  });

  it('agree on the options of void/kv: metadata, an expiry, a prefix and a list in pages', async () => {
    expect((await same({ method: 'POST', path: '/api/parity/kv' })).json).toEqual({
      tagged: { value: { n: 1 }, metadata: { tag: 'kept' } },
      missing: { value: null, metadata: null },
      keys: [
        { name: 'options/expiring', metadata: null, expiresInMinutes: 60 },
        ...['a', 'b', 'c', 'd', 'e'].map((name) => ({
          name: `options/page/${name}`,
          metadata: null,
          expiresInMinutes: null,
        })),
        { name: 'options/tagged', metadata: { tag: 'kept' }, expiresInMinutes: null },
      ],
      pages: [
        ['options/page/a', 'options/page/b'],
        ['options/page/c', 'options/page/d'],
        ['options/page/e'],
      ],
    });
  });

  it('put, get, list and delete the same in R2, with metadata, the ETag and a binary object', async () => {
    const text = 'r2 object body 7f3a9c';
    // Larger than one chunk, and not text.
    const binary = Uint8Array.from({ length: 70_000 }, (_, index) => (index * 31 + 7) % 251);

    expect((await same({ path: '/api/files/a.txt' })).json).toEqual({ key: 'a.txt', found: false });
    expect(
      (
        await same({
          method: 'PUT',
          path: '/api/files/a.txt',
          headers: { 'content-type': 'text/plain' },
          body: text,
        })
      ).json,
    ).toEqual({ key: 'a.txt', size: text.length, etag: md5(text) });
    expect(
      (
        await same({
          method: 'PUT',
          path: '/api/files/b.bin',
          headers: { 'content-type': 'application/octet-stream' },
          body: binary,
        })
      ).json,
    ).toEqual({ key: 'b.bin', size: binary.length, etag: md5(binary) });

    // The route answers with the content type and the custom metadata that it stored, and with
    // the ETag of R2.
    const read = await same({ path: '/api/files/a.txt' });
    expect(read.body).toBe(text);
    expect(read.headers).toMatchObject({
      'content-type': 'text/plain',
      etag: `"${md5(text)}"`,
      'x-stored-by': 'workerd-app',
    });
    const readBinary = await same({ path: '/api/files/b.bin' });
    expect(readBinary.body).toBe(digest(binary));
    expect(readBinary.headers.etag).toBe(`"${md5(binary)}"`);
    expect((await same({ path: '/api/files' })).json).toEqual({
      objects: expect.arrayContaining([
        { key: 'a.txt', size: text.length },
        { key: 'b.bin', size: binary.length },
      ]),
    });

    expect((await same({ method: 'DELETE', path: '/api/files/a.txt' })).json).toEqual({
      key: 'a.txt',
      deleted: true,
    });
    expect((await same({ path: '/api/files/a.txt' })).status).toBe(404);
    const listed = (await same({ path: '/api/files' })).json as {
      objects: Array<{ key: string }>;
    };
    expect(listed.objects.map((object) => object.key)).toContain('b.bin');
    expect(listed.objects.map((object) => object.key)).not.toContain('a.txt');
  });

  it('agree on the options of void/storage, apart from the storage class of an object', async () => {
    const answers = await both({ method: 'POST', path: '/api/parity/r2' });
    const letters = {
      key: 'options/letters.txt',
      size: 26,
      etag: md5('abcdefghijklmnopqrstuvwxyz'),
      httpEtag: `"${md5('abcdefghijklmnopqrstuvwxyz')}"`,
      httpMetadata: { contentType: 'text/plain', cacheControl: 'max-age=60' },
      customMetadata: { owner: 'parity' },
      storageClass: 'Standard',
    };
    expect(answers.workerd.json).toEqual({
      stored: letters,
      head: letters,
      missing: null,
      middle: { range: { offset: 2, length: 5 }, text: 'cdefg' },
      end: { range: { offset: 22, length: 4 }, text: 'wxyz' },
      unchangedHasBody: false,
      folder: {
        files: ['options/list/a.txt', 'options/list/b.txt', 'options/list/e.txt'],
        folders: ['options/list/nested/'],
      },
      pages: [
        ['options/list/a.txt', 'options/list/b.txt'],
        ['options/list/e.txt', 'options/list/nested/c.txt'],
        ['options/list/nested/d.txt'],
      ],
      left: ['options/list/e.txt', 'options/list/nested/c.txt', 'options/list/nested/d.txt'],
    });
    // workerd names the storage class of an object, and Miniflare leaves it empty.
    expect(differences(answers.dev, answers.workerd)).toEqual({
      'body.stored.storageClass': { dev: '', workerd: 'Standard' },
      'body.head.storageClass': { dev: '', workerd: 'Standard' },
    });
  });

  it('render the same page and the same 404 page, each with the scripts of its side', async () => {
    const answers = await both({ path: '/' });
    for (const answer of [answers.dev, answers.workerd]) {
      expect(answer.status).toBe(200);
      expect(answer.body).toContain('<title>Void on workerd</title>');
      expect(answer.body).toContain('<h1 id="ssr-title">Void on workerd</h1>');
      // React inserts <!-- --> comment nodes between text siblings
      expect(answer.body).toContain('<p id="ssr-answer">loader-answer:<!-- -->42</p>');
    }
    expect(differences(answers.dev, answers.workerd)).toEqual({
      // The documents, beyond what the lines above find in both: dev loads the modules of the
      // source and Vite's client, and a build the files that it wrote.
      body: expect.anything(),
      // A build names itself, so an open tab can tell that a newer build answers. Dev has none.
      'x-voidpages-build': { dev: undefined, workerd: expect.stringMatching(/^[0-9a-f]+$/) },
    });

    const missing = await same({ path: '/does-not-exist' });
    expect(missing.status).toBe(404);
    expect(missing.headers['content-type']).toContain('text/html');
  });

  it('serve the same static files, in dev with the headers of Vite', async () => {
    for (const [path, type] of [
      ['/hello.txt', 'text/plain'],
      ['/app.css', 'text/css'],
    ]) {
      for (const method of ['GET', 'HEAD']) {
        const answers = await both({ method, path });
        expect(answers.workerd.status, `${method} ${path}`).toBe(200);
        if (method === 'GET') {
          expect(answers.workerd.body).toBe(
            await readFile(join(playground.root, 'public', path), 'utf8'),
          );
        }
        // The status, the body and its length are the same. Vite's dev server reads a file of
        // `public/` in dev, and the asset service of the runtime reads it in a build. So these
        // four headers differ for `target: "cloudflare"` too: the preview of such a build sends
        // the values of workerd, with an ETag of another form.
        expect(differences(answers.dev, answers.workerd), `${method} ${path}`).toEqual({
          'cache-control': { dev: 'no-cache', workerd: 'public, max-age=0, must-revalidate' },
          'content-type': { dev: type, workerd: `${type}; charset=utf-8` },
          // A weak validator from the size and the time of the file in dev, a strong one on workerd.
          etag: { dev: expect.stringMatching(/^W\/"/), workerd: expect.stringMatching(/^"/) },
          'last-modified': { dev: expect.any(String), workerd: undefined },
        });
      }
    }

    // Not checked, as it depends on the file system: on one that ignores case, as macOS has by
    // default, workerd also serves this file as `/HELLO.TXT`. Dev answers 404 there.

    // Each side knows the validator that it sent.
    for (const server of [dev, workerd]) {
      const { etag } = (await send(server, { path: '/hello.txt' })).headers;
      const again = await send(server, { path: '/hello.txt', headers: { 'if-none-match': etag } });
      expect(again.status).toBe(304);
      expect(again.body).toBe('');
    }
  });

  it('answer a Range request for a static file with a part in dev, and with the whole file on workerd', async () => {
    const file = join(playground.root, 'public/hello.txt');
    const whole = await readFile(file, 'utf8');
    const answers = await both({ path: '/hello.txt', headers: { range: 'bytes=0-4' } });
    // Vite's dev server serves a range. The asset service of workerd sends the whole file, as
    // Miniflare does in the preview of a build for `target: "cloudflare"`.
    expect(answers.dev).toMatchObject({
      status: 206,
      body: whole.slice(0, 5),
      headers: { 'content-range': `bytes 0-4/${(await stat(file)).size}` },
    });
    expect(answers.workerd).toMatchObject({ status: 200, body: whole });
    expect(answers.workerd.headers).not.toHaveProperty('content-range');
    expect(answers.workerd.headers).not.toHaveProperty('accept-ranges');
  });

  it('show the Worker the same request, but less about the client on workerd', async () => {
    expect(
      await compare({
        path: '/api/parity/request?x=1',
        headers: { 'accept-encoding': 'gzip', cookie: 'a=1; b=2', 'x-test': 'kept' },
      }),
    ).toEqual({
      // Miniflare describes the client as Cloudflare's network does: where it is, how it
      // connected, and its address in a header. workerd names the address of the client in
      // `request.cf`, and nothing else.
      'body.cf': { dev: expect.arrayContaining(['colo', 'country']), workerd: ['clientIp'] },
      'body.headers.cf-connecting-ip': { dev: '127.0.0.1', workerd: undefined },
      // Miniflare sets the value that a Worker gets on Cloudflare, whatever the client sent.
      // workerd passes the header of the client on.
      'body.headers.accept-encoding': { dev: 'br, gzip', workerd: 'gzip' },
      // From what is in front of the runtime, not from the runtime: the Cloudflare plugin of the
      // dev server adds the host, and the preview opens a connection for each request.
      'body.headers.x-forwarded-host': { dev: SERVER, workerd: undefined },
      'body.headers.connection': { dev: 'keep-alive', workerd: 'close' },
    });

    // The rest is the same, the URL and the headers of the client included.
    const seen = (
      await send(workerd, { path: '/api/parity/request?x=1', headers: { 'x-test': 'kept' } })
    ).json as { url: string; headers: Record<string, string> };
    expect(seen.url).toBe(`http://${SERVER}/api/parity/request?x=1`);
    expect(seen.headers).toMatchObject({ host: SERVER, 'x-test': 'kept' });
  });

  it('take the scheme of a URL from X-Forwarded-Proto, which a proxy that ends TLS sends', async () => {
    // workerd itself ignores the header and gives the Worker an `http:` URL. The Worker of a
    // build reads the header as the dev server does, so behind such a proxy the app sees the
    // `https:` URL of the client, and `routing.alwaysUseHttps` does not redirect it again.
    for (const [proto, scheme] of [
      ['https', 'https'],
      ['https, http', 'https'],
      ['http', 'http'],
    ]) {
      const answers = await both({
        path: '/api/parity/request?x=1',
        headers: { 'x-forwarded-proto': proto },
      });
      const url = `${scheme}://${SERVER}/api/parity/request?x=1`;
      expect(answers.dev.json, proto).toMatchObject({ url });
      expect(answers.workerd.json, proto).toMatchObject({ url });
    }
  });

  it('let the Worker fetch from this machine in dev, and not on workerd', async () => {
    const local = createServer((_request, response) => {
      response.end('reached');
    });
    local.listen(0, '127.0.0.1');
    await once(local, 'listening');
    try {
      const { port } = local.address() as AddressInfo;
      const url = `http://127.0.0.1:${port}/`;
      const answers = await both({ path: `/api/parity/fetch?url=${encodeURIComponent(url)}` });
      expect(answers.dev.json).toEqual({ status: 200, text: 'reached' });
      // workerd refuses loopback and private addresses to a Worker that it runs from a Wrangler
      // config, as it runs a build.
      expect(answers.workerd.json).toEqual({
        error: `Network connection failed: connecting to 127.0.0.1:${port} is not allowed`,
      });
    } finally {
      local.close();
    }
  });

  it('deliver a job to the consumer of its queue the same, and again when it asks for a retry', async () => {
    expect((await same({ path: '/api/jobs/parity-first' })).json).toEqual({
      id: 'parity-first',
      done: false,
    });
    for (const [id, query] of [
      ['parity-first', ''],
      ['parity-again', '?retryAfter=1'],
    ]) {
      expect((await same({ method: 'POST', path: `/api/jobs/${id}${query}` })).json).toEqual({
        id,
        queued: true,
      });
    }
    for (const [id, attempts] of [
      ['parity-first', 1],
      // The consumer asked for a retry of this job at its first delivery.
      ['parity-again', 2],
    ] as const) {
      const answers = await bothEventually({ path: `/api/jobs/${id}` }, (job) => job.done === true);
      expect(answers.workerd.json, id).toEqual({
        id,
        done: true,
        attempts,
        processedAt: expect.any(Number),
      });
      // Each side processed the job at a time of its own, which can be the same millisecond.
      const { 'body.processedAt': _processedAt, ...others } = differences(
        answers.dev,
        answers.workerd,
      );
      expect(others, id).toEqual({});
    }
  });

  it('deliver the batches of a queue one at a time in dev, and at the same time on workerd', async () => {
    expect((await same({ method: 'POST', path: '/api/parity/batches' })).json).toEqual({ sent: 3 });
    const answers = await bothEventually(
      { path: '/api/parity/batches' },
      (batches) => batches.done === 3,
    );
    expect(answers.workerd.json).toEqual({ done: 3, overlapped: true });
    // Miniflare delivers a batch once the consumer has finished the one before. workerd delivers
    // the batches of a queue without `maxConcurrency` as they come, so a consumer runs more than
    // once at a time, as it can on Cloudflare.
    expect(differences(answers.dev, answers.workerd)).toEqual({
      'body.overlapped': { dev: false, workerd: true },
    });
  });

  it('run a Workflow to the same end, under another name', async () => {
    const path = '/api/parity/workflow?id=parity-1';
    expect((await same({ method: 'POST', path })).json).toEqual({ id: 'parity-1' });
    const answers = await bothEventually({ path }, (instance) => instance.status === 'complete');
    expect(answers.workerd.json).toEqual({
      status: 'complete',
      output: {
        answer: 42,
        name: 'WORKFLOW_PARITY',
        event: ['instanceId', 'payload', 'timestamp', 'workflowName'],
      },
    });
    expect(differences(answers.dev, answers.workerd)).toEqual({
      // A Workflow sees its name. Dev names it as a build for Cloudflare does, after the Worker
      // and the file. A build for workerd names it after its binding, so that workerd keeps
      // its instances in one place when the app gets another name.
      'body.output.name': {
        dev: expect.stringMatching(/^playground-workerd-app-.+_parity$/),
        workerd: 'WORKFLOW_PARITY',
      },
      // Miniflare adds the output of each step to what an instance says about itself.
      'body.__LOCAL_DEV_STEP_OUTPUTS': { dev: [42], workerd: undefined },
    });
  });

  it('run a cron job in dev when its trigger is called, and on workerd when its minute begins', async () => {
    const heartbeats = async (server: StartedServer) =>
      (await send(server, { path: '/api/counter/heartbeat' })).json;
    // No schedule runs in dev.
    expect(await heartbeats(dev)).toEqual({ name: 'heartbeat', count: 0 });
    const answers = await both({
      method: 'POST',
      path: '/__void/scheduled',
      headers: {
        'content-type': 'application/json',
        'x-void-dev-trigger': (
          await readFile(join(playground.root, '.void/dev-trigger-token'), 'utf8')
        ).trim(),
      },
      body: JSON.stringify({ cron: '* * * * *', scheduledTime: Date.now() }),
    });
    // A job runs in dev when this trigger of the dev server is called.
    expect(answers.dev).toMatchObject({ status: 200, json: { ok: true } });
    expect(await heartbeats(dev)).toEqual({ name: 'heartbeat', count: 1 });
    // A build refuses the trigger of the dev server. workerd runs each job when its minute
    // begins, which `workerd-target-events.test.ts` waits for.
    expect(answers.workerd).toMatchObject({ status: 401, json: { error: 'unauthorized' } });
  });
});
