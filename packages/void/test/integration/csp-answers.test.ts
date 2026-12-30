import { mkdir, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { dirname, join } from 'node:path';
import type { spawn } from 'cross-spawn';
import { describe, expect, it, onTestFinished } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import { renderVoidConfig } from '../../src/config-write.ts';

const repository = join(import.meta.dirname, '../../../..');

/** Long enough for `compress()`. */
const TEXT = 'compressible '.repeat(200);
const page = `export default function Page() { return <p>${TEXT}</p>; }\n`;

const fixed = [
  ['fixed-body', 'Object.seal(response.body);'],
  ['fixed-frozen-body', 'Object.freeze(response.body);'],
  ['fixed-response', 'Object.seal(response);'],
  ['fixed-frozen-response', 'Object.freeze(response);'],
] as const;

const FILES = {
  'middleware/01.compress.ts':
    "import { compress } from 'hono/compress';\nexport default compress();\n",
  'middleware/02.csp.ts': `import { defineMiddleware } from 'void';
export default defineMiddleware(async (c, next) => {
  const { path } = c.req;
  if (path.startsWith('/code/')) return c.rewrite(path.slice(5));
  if (path === '/open' || path.startsWith('/fixed-')) c.set('csp', false);
  if (path === '/stored' && c.req.header('x-embed')) c.set('csp', false);
  await next();
  if (path === '/open-late') c.set('csp', false);
  if (path === '/prepared' && c.req.method === 'HEAD') c.set('csp', false);
});
`,
  'pages/welcome.tsx': page,
  'pages/open.tsx': page,
  'pages/stored.tsx': page,
  'routes/html.ts': `export const GET = (c) => c.html('<p>${TEXT}</p>');\n`,
  'routes/open-late.ts': `export const GET = (c) => c.html('<p>${TEXT}</p>');\n`,
  'routes/response.ts': `export const GET = () =>
  new Response('<p>${TEXT}</p>', { headers: { 'content-type': 'text/html' } });
`,
  // Nothing can add a property to these.
  ...Object.fromEntries(
    fixed.map(([name, code]) => [
      `routes/${name}.ts`,
      `export const GET = (c) => {
  const response = c.html('<p>${TEXT}</p>');
  ${code}
  return response;
};
`,
    ]),
  ),
  'routes/prepared.ts': `const prepared = new Response('<p>prepared</p>', { headers: { 'content-type': 'text/html' } });
export const GET = () => prepared;
`,
  'routes/data.ts': `export const GET = () => ({ text: '${TEXT}' });\n`,
  'routes/broken.ts': "export const GET = () => { throw new Error('broken'); };\n",
  'public/note.html': `<p>${TEXT}</p>\n`,
};

/** What each path answers with, and whether \`csp\` gives it a policy. */
const ANSWERS = {
  welcome: { status: 200, policy: true },
  open: { status: 200, policy: false },
  html: { status: 200, policy: true },
  'open-late': { status: 200, policy: false },
  response: { status: 200, policy: true },
  data: { status: 200, policy: false },
  broken: { status: 500, policy: true },
  note: { status: 200, policy: false },
  'fixed-body': { status: 200, policy: false },
  'fixed-frozen-body': { status: 200, policy: false },
  'fixed-response': { status: 200, policy: false },
  'fixed-frozen-response': { status: 200, policy: false },
  missing: { status: 404, policy: true },
};
const names = Object.keys(ANSWERS) as Array<keyof typeof ANSWERS>;

/** The ways to a path: its own URL, a routing rule, a fallback rule, and `c.rewrite()`. */
const PREFIXES = ['', '/rule', '/gone', '/code'];

async function serveBuild(
  target: 'node' | 'cloudflare',
  routing: { revalidate?: number } = {},
): Promise<string> {
  const { root, cleanup } = await createIsolatedPlayground(repository, 'playground/node-app');
  onTestFinished(cleanup);
  await rm(join(root, 'pages'), { recursive: true });
  const config = renderVoidConfig({
    target,
    csp: true,
    routing: {
      ...routing,
      rewrites: { '/rule/:name': '/:name' },
      fallbacks: Object.fromEntries(names.map((name) => [`/gone/${name}`, `/${name}`])),
    },
    ...(target === 'cloudflare' && {
      cloudflare: { kv_namespaces: [{ binding: 'ISR_CACHE', id: 'a'.repeat(32) }] },
    }),
  });
  for (const [file, source] of Object.entries({ ...FILES, 'void.config.ts': config })) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), source);
  }
  await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
  let child: ReturnType<typeof spawn> | undefined;
  onTestFinished(async () => {
    if (child) {
      await killChild(child);
    }
  });
  const { base } = await startServer((port) => {
    child =
      target === 'node'
        ? spawnTestServer(process.execPath, ['dist/ssr/index.js'], {
            cwd: root,
            env: { ...process.env, PORT: String(port) },
          })
        : spawnFixtureServer(root, 'preview', port);
    return child;
  }, 30_000);
  return base;
}

/** The status and headers of an answer. `fetch()` would decode the body and hide its encoding. */
function ask(
  url: string,
  method: string,
  headers: Record<string, string>,
): Promise<{ status: number | undefined; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { method, headers }, (response) => {
      response.resume();
      response.on('end', () => {
        const {
          connection: _connection,
          // Hono's `compress()` leaves it out of HEAD when the app sent no body.
          'content-encoding': _contentEncoding,
          'content-length': _contentLength,
          date: _date,
          'keep-alive': _keepAlive,
          'transfer-encoding': _transferEncoding,
          ...rest
        } = response.headers;
        const policy = rest['content-security-policy'];
        resolve({
          status: response.statusCode,
          headers: {
            ...rest,
            ...(policy && {
              'content-security-policy': String(policy).replaceAll(/'nonce-[^']+'/g, "'nonce-…'"),
            }),
          },
        });
      });
    });
    request.on('error', reject);
    request.end();
  });
}

describe.each(['node', 'cloudflare'] as const)('csp on a %s build', (target) => {
  it('gives HEAD the headers of GET, on every way to each kind of answer', async () => {
    const base = await serveBuild(target);
    const wrong: Array<unknown> = [];
    // `@hono/node-server` can't read the headers of a sealed response, with or without Void.
    const asked = names.filter((name) => target !== 'node' || !/^fixed-.*response$/.test(name));
    for (const prefix of PREFIXES) {
      for (const name of asked) {
        for (const encoding of ['identity', 'gzip']) {
          const headers = { accept: 'text/html', 'accept-encoding': encoding };
          const get = await ask(`${base}${prefix}/${name}`, 'GET', headers);
          const head = await ask(`${base}${prefix}/${name}`, 'HEAD', headers);
          const { status, policy } = ANSWERS[name];
          const visit = `${prefix}/${name} ${encoding}`;
          const hasPolicy = get.headers['content-security-policy'] !== undefined;
          if (get.status !== status || hasPolicy !== policy) {
            wrong.push({ visit, status: get.status, hasPolicy });
          }
          if (
            JSON.stringify(Object.entries(head).flat()) !==
            JSON.stringify(Object.entries(get).flat())
          ) {
            wrong.push({ visit, get, head });
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  }, 120_000);
});

it('sends the policy again after a request without it got the same response', async () => {
  const base = await serveBuild('node');
  const head = await ask(`${base}/prepared`, 'HEAD', {});
  expect(head.headers['content-security-policy']).toBeUndefined();
  const get = await ask(`${base}/prepared`, 'GET', {});
  expect(get.headers['content-security-policy']).toContain("'nonce-…'");
}, 120_000);

it('never sends a stored page with the nonce of another request', async () => {
  const base = await serveBuild('cloudflare', { revalidate: 60 });
  const open = async (path: string, headers: Record<string, string>) => {
    const response = await fetch(base + path, { headers: { accept: 'text/html', ...headers } });
    const policy = response.headers.get('content-security-policy');
    return {
      cache: response.headers.get('x-isr-cache'),
      allowed: policy === null ? null : /'nonce-([^']+)'/.exec(policy)?.[1],
      used: /nonce="([^"]+)"/.exec(await response.text())?.[1],
    };
  };
  const embed = { 'x-embed': '1' };
  for (const prefix of ['', '/rule', '/code']) {
    const path = `${prefix}/stored`;
    // Without a policy, any nonce in the page does nothing, so its copy can be shared.
    expect((await open(path, embed)).allowed, path).toBeNull();
    await expect.poll(async () => (await open(path, embed)).cache, { message: path }).toBe('HIT');
    for (let visit = 0; visit < 2; visit++) {
      const { allowed, used } = await open(path, {});
      expect(allowed, path).toBeTruthy();
      expect(used, path).toBe(allowed);
    }
    expect(await open(path, embed), path).toMatchObject({ allowed: null, cache: 'HIT' });
  }
}, 120_000);
