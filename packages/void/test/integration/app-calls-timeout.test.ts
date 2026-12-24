/**
 * `callApp()`'s timeout on a built Worker (record 0105). The dashboard's `callApp('inbox')` binding
 * reaches a stand-in inbox Worker's `VoidAppCall` entrypoint, as a native deploy's service binding
 * would, so the call runs through workerd's own service binding and its signal handling.
 */
import { cpSync, copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';

const packageRoot = join(import.meta.dirname, '../..');
const INBOX = 'inbox-stand-in';

/** What the dashboard's `/api/call` reports about its call to the inbox. */
type CallReport =
  | { status: number; location: string | null; body: string; ms: number }
  | { error: string; code: string | null; ms: number };

/**
 * Calls the inbox and reads the whole body, or with `pass` returns the inbox's response as its
 * own. `path` picks the inbox route. `request` sends a `Request` input instead of the path:
 * `plain`, `expired` with a signal that already timed out, or carrying its own
 * `AbortSignal.timeout(<ms>)`. `signal=<ms>` passes
 * `AbortSignal.timeout(<ms>)` in `init`. `upload` sends a body that trickles out over 6 seconds. `redirect`
 * passes that redirect mode in `init`.
 */
const callRoute = `import { defineHandler } from 'void';
import { callApp } from 'void/apps';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function trickle() {
  const encoder = new TextEncoder();
  return new ReadableStream({
    async start(controller) {
      for (let chunk = 0; chunk < 7; chunk++) {
        controller.enqueue(encoder.encode(String(chunk)));
        await wait(1000);
      }
      controller.close();
    },
  });
}
export const GET = defineHandler(async (c) => {
  const query = new URL(c.req.url).searchParams;
  const path = query.get('path');
  const request = query.get('request');
  const init = {};
  if (query.has('signal')) init.signal = AbortSignal.timeout(Number(query.get('signal')));
  if (query.has('redirect')) init.redirect = query.get('redirect');
  if (query.has('upload')) Object.assign(init, { method: 'POST', body: trickle(), duplex: 'half' });
  const input = request === null
    ? path
    : new Request('https://inbox.invalid' + path, request === 'plain' ? {} : {
        signal: request === 'expired'
          ? AbortSignal.abort(new DOMException('Too late.', 'TimeoutError'))
          : AbortSignal.timeout(Number(request)),
      });
  const started = Date.now();
  try {
    const response = await callApp('inbox', input, init);
    if (query.has('pass')) return response;
    const body = await response.text();
    return c.json({ status: response.status, location: response.headers.get('location'), body, ms: Date.now() - started });
  } catch (error) {
    return c.json({ error: error.name, code: error.code ?? null, ms: Date.now() - started });
  }
});
`;

/** The inbox: a body that trickles out past 5 seconds, late headers, or an upload it reads first. */
const inboxWorker = {
  name: INBOX,
  compatibilityDate: '2026-03-24',
  manifest: {
    mainModule: 'index.js',
    modules: {
      'index.js': {
        type: 'esm',
        contents: `import { WorkerEntrypoint } from 'cloudflare:workers';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export class VoidAppCall extends WorkerEntrypoint {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/slow-body') {
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        async start(controller) {
          for (let chunk = 0; chunk < 7; chunk++) {
            controller.enqueue(encoder.encode(String(chunk)));
            await wait(1000);
          }
          controller.close();
        },
      });
      return new Response(body);
    }
    if (url.pathname === '/moved') {
      return new Response(null, { status: 302, headers: { Location: '/late' } });
    }
    if (url.pathname === '/upload') {
      // Reads the whole upload before it answers, as most routes do.
      const body = await request.text();
      return new Response('got ' + body);
    }
    const delay = Number(url.searchParams.get('headers-after') ?? '0');
    await wait(delay);
    return new Response('late');
  }
}
export default { fetch: () => new Response('inbox') };`,
      },
    },
  },
};

let root: string;
let projectDir: string;
let server: ReturnType<typeof createTestServer>;
let dashboardUrl: URL;

beforeAll(async () => {
  root = await createPackageFixtureDir(packageRoot, 'app-calls-timeout-');
  const files: Record<string, string> = {
    'package.json': '{"name":"dashboard","type":"module"}',
    'vite.config.ts':
      "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
    'void.config.ts': `export default {
      cloudflare: { compatibility_date: '2026-03-24' },
      apps: { inbox: { project: ${JSON.stringify(INBOX)} } },
    };`,
    'routes/api/call.ts': callRoute,
  };
  await Promise.all(
    Object.entries(files).map(async ([name, source]) => {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), source);
    }),
  );
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });

  projectDir = mkdtempSync(join(tmpdir(), 'app-calls-timeout-'));
  const worker = JSON.parse(readFileSync(getWorkerConfigPath(root), 'utf8')) as {
    env?: Record<string, unknown>;
  };
  // The binding the build emits, pointed at the stand-in inbox.
  worker.env = {
    ...worker.env,
    [appCallBindingName('inbox')]: {
      type: 'worker',
      worker: INBOX,
      exportName: 'VoidAppCall',
      props: { caller: 'dashboard' },
    },
  };
  cpSync(getWorkerDir(root), getWorkerDir(projectDir), { recursive: true });
  copyFileSync(getRootConfigPath(root), getRootConfigPath(projectDir));
  writeFileSync(getWorkerConfigPath(projectDir), JSON.stringify(worker));
  server = createTestServer();
  await server.update({ workers: [{ projectDir }, { miniflareConfig: inboxWorker as never }] });
  ({ url: dashboardUrl } = await server.listen());
}, 120_000);

afterAll(async () => {
  await server?.close();
  await Promise.all(
    [root, projectDir].map((dir) => dir && rm(dir, { recursive: true, force: true })),
  );
});

async function call(query: string): Promise<CallReport> {
  const response = await fetch(new URL(`/api/call?${query}`, dashboardUrl));
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(text) as CallReport;
}

describe("callApp()'s timeout on a built Worker", () => {
  it('reads a body that streams past the default 5 seconds when the headers came at once', async () => {
    const report = await call('path=/slow-body');
    expect(report).toMatchObject({ status: 200, body: '0123456' });
    expect(report.ms).toBeGreaterThan(5000);
  }, 20_000);

  it('throws timeout when the headers take past 5 seconds', async () => {
    const report = await call(`path=${encodeURIComponent('/late?headers-after=6500')}`);
    expect(report).toMatchObject({ error: 'AppCallError', code: 'timeout' });
    expect(report.ms).toBeGreaterThanOrEqual(4900);
    expect(report.ms).toBeLessThan(6500);
  }, 20_000);

  it("honors a Request input's own signal", async () => {
    const report = await call(`path=${encodeURIComponent('/late?headers-after=2000')}&request=200`);
    expect(report).toMatchObject({ error: 'AppCallError', code: 'timeout' });
    expect(report.ms).toBeLessThan(2000);
  }, 20_000);

  it.each(['200', 'expired'])(
    "honors a Request input's own signal (%s) when init has a longer one",
    async (request) => {
      const report = await call(
        `path=${encodeURIComponent('/late?headers-after=2000')}&request=${request}&signal=20000`,
      );
      expect(report).toMatchObject({ error: 'AppCallError', code: 'timeout' });
      expect(report.ms).toBeLessThan(2000);
    },
    20_000,
  );

  it('gives a Request input without its own timeout the default on the headers', async () => {
    const report = await call(
      `path=${encodeURIComponent('/late?headers-after=6500')}&request=plain`,
    );
    expect(report).toMatchObject({ error: 'AppCallError', code: 'timeout' });
    expect(report.ms).toBeGreaterThanOrEqual(4900);
    expect(report.ms).toBeLessThan(6500);
  }, 20_000);

  it('lets a signal in init outlast the default for a Request input', async () => {
    const report = await call(
      `path=${encodeURIComponent('/late?headers-after=6500')}&request=plain&signal=20000`,
    );
    expect(report).toMatchObject({ status: 200, body: 'late' });
  }, 20_000);

  // `redirect: 'follow'` is what a `Request` says by default.
  it.each(['', '&redirect=follow', '&request=plain'])(
    "returns the inbox's redirect without following it (%s)",
    async (options) => {
      expect(await call(`path=/moved${options}`)).toMatchObject({
        status: 302,
        location: '/late',
        body: '',
      });
    },
    20_000,
  );

  it('passes a body that streams past 5 seconds straight through as the response', async () => {
    const response = await fetch(new URL('/api/call?path=/slow-body&pass=1', dashboardUrl));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('0123456');
  }, 20_000);

  it('times out an upload the inbox reads for over 5 seconds before answering, unless init has a longer signal', async () => {
    const [unsignaled, signaled] = await Promise.all([
      call('path=/upload&upload=1'),
      call('path=/upload&upload=1&signal=20000'),
    ]);
    expect(unsignaled).toMatchObject({ error: 'AppCallError', code: 'timeout' });
    expect(signaled).toMatchObject({ status: 200, body: 'got 0123456' });
  }, 20_000);
});
