/**
 * A response that is still streaming belongs to the app call it answers (record 0105): `getCaller()`
 * returns the calling app, and `callApp()` counts towards the limit on nested calls. Two built
 * Workers run in one test server and call each other through their `VoidAppCall` entrypoints.
 */
import { copyFileSync, cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  getRootConfigPath,
  getWorkerConfigPath,
  getWorkerDir,
} from '@cloudflare/build-output-utils';
import { createTestServer } from '@cloudflare/test-server';
import { appCallBindingName } from '@void/deploy-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';

const packageRoot = join(import.meta.dirname, '../..');

/** The files both apps have. Each names the other, and lets it call. */
const sharedFiles = (other: string): Record<string, string> => ({
  'void.config.ts': `export default {
    cloudflare: { compatibility_date: '2026-03-24' },
    routing: { isr: false },
    apps: { ${other}: { project: '${other}-prod' } },
    callers: { ${other}: '${other}-prod' },
  };`,
  // Calls the other app, which calls back, until a call is too deep. Answers how many calls ran.
  'routes/api/hops.ts': `import { defineHandler } from 'void';
import { hops } from '../../src/hops';
export const allowApps = ['${other}'];
export const GET = defineHandler(async (c) => c.json(1 + (await hops())));
`,
  'src/hops.ts': `import { AppCallError, callApp } from 'void/apps';
export async function hops() {
  try {
    return await (await callApp('${other}', '/api/hops')).json();
  } catch (error) {
    if (error instanceof AppCallError && error.code === 'refused') return 0;
    throw error;
  }
}
`,
  // Two apps whose streams call each other. 'left' ends the chain when the limit doesn't.
  'routes/api/loop.ts': `import { defineHandler } from 'void';
import { AppCallError, callApp } from 'void/apps';
export const allowApps = ['${other}'];
export const GET = defineHandler((c) => {
  const left = Number(c.req.query('left'));
  const encoder = new TextEncoder();
  let pulls = 0;
  return new Response(new ReadableStream({
    async pull(controller) {
      if (pulls++ === 0) {
        controller.enqueue(encoder.encode('called '));
        return;
      }
      if (left > 0) {
        try {
          const response = await callApp('${other}', '/api/loop?left=' + (left - 1));
          controller.enqueue(encoder.encode(await response.text()));
        } catch (error) {
          if (!(error instanceof AppCallError)) throw error;
          controller.enqueue(encoder.encode(error.code));
        }
      }
      controller.close();
    },
  }, { highWaterMark: 0 }));
});
`,
});

const frontFiles: Record<string, string> = {
  ...sharedFiles('back'),
  // Reads one part of the back app's stream, then gives up on it.
  'routes/leave.ts': `import { defineHandler } from 'void';
import { callApp } from 'void/apps';
export const POST = defineHandler(async (c) => {
  const reader = (await callApp('back', '/api/long')).body.getReader();
  await reader.read();
  await reader.cancel();
  return c.body(null, 204);
});
`,
  // Passes the back app's response on as it is.
  'routes/call.ts': `import { defineHandler } from 'void';
import { callApp } from 'void/apps';
export const GET = defineHandler((c) =>
  callApp('back', c.req.query('path'), { method: c.req.query('method') }),
);
`,
};

const backFiles: Record<string, string> = {
  ...sharedFiles('front'),
  'routes/api/pull.ts': `import { defineHandler, getCaller } from 'void';
export const allowApps = ['front'];
export const GET = defineHandler((c) => {
  const encoding = c.req.query('encoding');
  return new Response(new ReadableStream({
    ...(encoding ? {} : { expectedLength: 5 }),
    pull(controller) {
      controller.enqueue(new TextEncoder().encode(getCaller()?.app ?? 'empty'));
      controller.close();
    },
  }, { highWaterMark: 0 }), { headers: encoding ? { 'Content-Encoding': encoding } : {} });
});
`,
  // What a stream sees each time it runs: who called, and how many calls in a row it can start. It
  // waits for `/api/release`, which the test calls once it has read the first part of the body.
  'src/note.ts': `import { getCaller } from 'void';
import { hops } from './hops';
export const released = new Set();
export async function note(id) {
  while (!released.has(id)) await scheduler.wait(5);
  return JSON.stringify({ caller: getCaller()?.app ?? null, hops: await hops() }) + '\\n';
}
`,
  'src/streams.ts': `import { eventStream } from 'void/sse';
import { note } from './note';
const encoder = new TextEncoder();
const pull = (id) => {
  let pulls = 0;
  return async (controller) => {
    if (pulls === 3) return controller.close();
    controller.enqueue(encoder.encode(pulls++ === 0 ? 'start\\n' : await note(id)));
  };
};
async function* generate(id) {
  yield encoder.encode('start\\n');
  yield encoder.encode(await note(id));
  yield encoder.encode(await note(id));
}
export const streams = {
  pull: (id) => new Response(new ReadableStream({ pull: pull(id) })),
  'pull without a queue': (id) => new Response(new ReadableStream({ pull: pull(id) }, { highWaterMark: 0 })),
  'pull in a byte stream': (id) => new Response(new ReadableStream({ type: 'bytes', pull: pull(id) })),
  'an async generator': (id) => new Response(ReadableStream.from(generate(id))),
  start: (id) => new Response(new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode('start\\n'));
      for (let index = 0; index < 2; index++) {
        controller.enqueue(encoder.encode(await note(id)));
      }
      controller.close();
    },
  })),
  'void/sse': (id) => eventStream(async (stream) => {
    await stream.send({ data: 'start' });
    await stream.send({ data: JSON.parse(await note(id)) });
    await stream.send({ data: JSON.parse(await note(id)) });
  }),
};
`,
  'routes/api/stream.ts': `import { defineHandler } from 'void';
import { streams } from '../../src/streams';
export const allowApps = ['front'];
export const GET = defineHandler((c) => streams[c.req.query('kind')](c.req.query('id')));
`,
  'routes/api/release.ts': `import { defineHandler } from 'void';
import { released } from '../../src/note';
export const allowApps = ['front'];
export const GET = defineHandler((c) => {
  released.add(c.req.query('id'));
  return c.body(null, 204);
});
`,
  // An app call reaches a page only through a route.
  'routes/api/page.ts': `import { defineHandler } from 'void';
export const allowApps = ['front'];
export const GET = defineHandler((c) =>
  c.rewrite('/' + c.req.query('kind') + '?id=' + c.req.query('id')),
);
`,
  'pages/deferred.server.ts': `import { defer, defineHandler } from 'void';
import type { InferProps } from 'void';
import { note } from '../src/note';
export type Props = InferProps<typeof loader>;
export const loader = defineHandler((c) => ({
  streamed: defer(async () => 'note:' + btoa(await note(c.req.query('id')))),
}));
`,
  'pages/deferred.tsx': `import { Suspense, use } from 'react';
import type { Props } from './deferred.server.ts';
const Streamed = ({ streamed }: Pick<Props, 'streamed'>) => <p>{use(streamed)}</p>;
export default function DeferredPage({ streamed }: Props) {
  return <Suspense fallback={<p>waiting</p>}><Streamed streamed={streamed} /></Suspense>;
}
`,
  'pages/suspense.server.ts': `import { defineHandler } from 'void';
import { note } from '../src/note';
// The page reads this on the server only. Each call starts when React first renders its component.
const notes = new Map();
globalThis.renderNote = (component, id) => {
  const key = component + id;
  if (!notes.has(key)) notes.set(key, note(id).then((text) => 'note:' + btoa(text)));
  return notes.get(key);
};
export const loader = defineHandler((c) => ({ id: c.req.query('id') }));
`,
  // React renders the inner component only after it has streamed the shell. The heading is there
  // because React holds back a fallback that would be the page's only content.
  'pages/suspense.tsx': `import { Suspense, use } from 'react';
const renderNote = (component: string, id: string) =>
  (globalThis as any).renderNote(component, id) as Promise<string>;
const Inner = ({ id }: { id: string }) => <p>{use(renderNote('inner', id))}</p>;
const Outer = ({ id }: { id: string }) => (
  <>
    <p>{use(renderNote('outer', id))}</p>
    <Suspense fallback={<p>waiting</p>}><Inner id={id} /></Suspense>
  </>
);
export default function SuspensePage({ id }: { id: string }) {
  return (
    <main>
      <h1>Notes</h1>
      <Suspense fallback={<p>waiting</p>}><Outer id={id} /></Suspense>
    </main>
  );
}
`,
  'routes/api/json.ts': `import { defineHandler } from 'void';
export const allowApps = ['front'];
export const GET = defineHandler((c) => c.json({ greeting: 'héllo' }));
`,
  'routes/api/empty.ts': `import { defineHandler } from 'void';
export const allowApps = ['front'];
export const GET = defineHandler((c) => c.body(null, Number(c.req.query('status'))));
`,
  // Streams for up to 10 seconds, and says who the call was from when its reader leaves.
  'routes/api/long.ts': `import { defineHandler, getCaller } from 'void';
export const allowApps = ['front'];
let cancelledFor = null;
export const GET = defineHandler((c) => {
  if (c.req.query('cancelled')) return c.json(cancelledFor);
  let pulls = 0;
  return new Response(new ReadableStream({
    async pull(controller) {
      await scheduler.wait(20);
      controller.enqueue(new Uint8Array(1024));
      if (++pulls === 500) controller.close();
    },
    cancel() { cancelledFor = getCaller()?.app ?? 'nobody'; },
  }));
});
`,
};

type BuiltWorkerConfig = { name: string; env?: Record<string, unknown> };

const readWorker = (root: string) =>
  JSON.parse(readFileSync(getWorkerConfigPath(root), 'utf8')) as BuiltWorkerConfig;

const directories: Array<string> = [];
const server = createTestServer();
let frontUrl: URL;

async function write(root: string, files: Record<string, string>): Promise<void> {
  await Promise.all(
    Object.entries(files).map(async ([file, source]) => {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), source);
    }),
  );
}

const build = (root: string) => execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });

async function buildFront(): Promise<string> {
  const root = await createPackageFixtureDir(packageRoot, 'app-calls-streams-front-');
  directories.push(root);
  await write(root, {
    'package.json': JSON.stringify({ name: 'front', type: 'module' }),
    'vite.config.ts':
      "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
    ...frontFiles,
  });
  await mkdir(join(root, 'node_modules'), { recursive: true });
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await build(root);
  return root;
}

/** The playground brings its installed `@void/react` and React; its own app files go. */
async function buildBack(): Promise<string> {
  const { root, cleanup } = await createIsolatedPlayground(
    join(packageRoot, '../..'),
    'playground/react-pages',
  );
  cleanups.push(cleanup);
  await Promise.all(
    ['db', 'middleware', 'pages', 'public', 'routes', 'src'].map((path) =>
      rm(join(root, path), { recursive: true, force: true }),
    ),
  );
  await write(root, {
    'vite.config.ts': `import { voidReact } from '@void/react/plugin';
import { voidPlugin } from 'void';
export default { plugins: [voidPlugin(), voidReact()] };`,
    ...backFiles,
  });
  await build(root);
  return root;
}

const cleanups: Array<() => Promise<unknown>> = [];

/** A copy of a build for the test server, with the binding a native deploy gives it added. */
function serve(root: string, name: string, other: { app: string; worker: string }) {
  const projectDir = mkdtempSync(join(tmpdir(), 'app-calls-streams-'));
  directories.push(projectDir);
  const worker = readWorker(root);
  worker.env = {
    ...worker.env,
    [appCallBindingName(other.app)]: {
      type: 'worker',
      worker: other.worker,
      exportName: 'VoidAppCall',
      props: { caller: `${name}-prod` },
    },
  };
  cpSync(getWorkerDir(root), getWorkerDir(projectDir), { recursive: true });
  copyFileSync(getRootConfigPath(root), getRootConfigPath(projectDir));
  writeFileSync(getWorkerConfigPath(projectDir), JSON.stringify(worker));
  return { projectDir };
}

beforeAll(async () => {
  const [front, back] = await Promise.all([buildFront(), buildBack()]);
  await server.update({
    workers: [
      serve(front, 'front', { app: 'back', worker: readWorker(back).name }),
      serve(back, 'back', { app: 'front', worker: readWorker(front).name }),
    ],
  });
  ({ url: frontUrl } = await server.listen());
}, 180_000);

afterAll(async () => {
  await server.close();
  await Promise.all([
    ...directories.map((path) => rm(path, { recursive: true, force: true })),
    ...cleanups.map((cleanup) => cleanup()),
  ]);
});

/** The back app's response to the front app's call, as the front app's visitor gets it. */
function call(path: string, method: 'GET' | 'HEAD' = 'GET') {
  const url = new URL('/call', frontUrl);
  url.searchParams.set('path', path);
  url.searchParams.set('method', method);
  // Otherwise the server compresses the body, which hides its length and can hold back a part.
  return fetch(url, { method, headers: { 'accept-encoding': 'identity' } });
}

/** The body of `path`, which makes its calls only once `first` has arrived here. */
async function readStream(path: string, kind: string, first: string): Promise<string> {
  const id = crypto.randomUUID();
  const response = await call(`${path}?${new URLSearchParams({ kind, id }).toString()}`);
  expect(response.status).toBe(200);
  let text = '';
  let released = false;
  for await (const part of response.body!.pipeThrough(new TextDecoderStream())) {
    text += part;
    if (!released && text.includes(first)) {
      released = true;
      expect((await call(`/api/release?id=${id}`)).status).toBe(204);
    }
  }
  expect(released, text).toBe(true);
  return text;
}

// The front app's call is 1 deep and 4 is the limit, so three more calls in a row get through.
const KEPT = { caller: 'front', hops: 3 };

describe('a response that streams in an app call', () => {
  it.each([
    'pull',
    'pull without a queue',
    'pull in a byte stream',
    'an async generator',
    'start',
    'void/sse',
  ])('keeps its caller and depth: %s', async (kind) => {
    const lines = (await readStream('/api/stream', kind, 'start'))
      .split('\n')
      .map((line) => line.replace('data: ', ''))
      .filter(Boolean);
    expect(lines[0]).toContain('start');
    expect(lines.slice(1).map((line) => JSON.parse(line) as unknown)).toEqual([KEPT, KEPT]);
  });

  it.each([
    ['defer()', 'deferred', 1],
    ['<Suspense>', 'suspense', 2],
  ])('keeps its caller and depth: a page with %s', async (_name, page, count) => {
    const html = await readStream('/api/page', page, 'waiting');
    const notes = [...html.matchAll(/note:([\w+/=]+)/g)].map(
      ([, text]) => JSON.parse(atob(text)) as unknown,
    );
    expect(notes, html).toEqual(Array.from({ length: count }, () => KEPT));
  });

  it('stops two apps whose streams call each other at the limit', async () => {
    const text = await (await call('/api/loop?left=9')).text();
    expect(text).toBe('called called called called refused');
  });

  it.each(['', 'identity', 'gzip'])(
    'keeps the caller in pull with encoding "%s"',
    async (encoding) => {
      const response = await call('/api/pull?encoding=' + encoding);
      expect(await response.text()).toBe('front');
      if (!encoding) {
        expect(response.headers.get('content-length')).toBe('5');
      }
    },
  );

  it('keeps the Content-Length of a body whose length is known', async () => {
    const response = await call('/api/json');
    expect(response.headers.get('content-length')).toBe('21');
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({ greeting: 'héllo' });
    const head = await call('/api/json', 'HEAD');
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });

  it.each([204, 304])('answers %s without a body', async (status) => {
    const response = await call(`/api/empty?status=${status}`);
    expect(response.status).toBe(status);
    expect(await response.text()).toBe('');
  });

  it("runs the stream's cancel(), as the same caller, when the calling app gives up", async () => {
    const left = await fetch(new URL('/leave', frontUrl), { method: 'POST' });
    expect(left.status, await left.text()).toBe(204);
    await vi.waitFor(
      async () => expect(await (await call('/api/long?cancelled=1')).json()).toBe('front'),
      { timeout: 5000 },
    );
  });
});
