import { mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { spawn } from 'cross-spawn';
import { describe, expect, it, onTestFinished } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createPackageFixtureDir,
  killChild,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';

const packageRoot = join(import.meta.dirname, '../..');
const vp = join(packageRoot, 'node_modules/vite-plus/bin/vp');

/** A page that names the nonce it renders with. */
const page = `export const GET = (c) =>
  c.html('<script nonce="' + (c.get('secureHeadersNonce') ?? 'none') + '">1</script>');
`;

const FILES = {
  'vite.config.ts':
    "import { voidPlugin } from 'void';\nexport default { plugins: [voidPlugin()] };\n",
  'routes/index.ts': "export const GET = () => 'home';\n",
  'routes/new.ts': page,
  'routes/people/[name].ts': page,
  'routes/empty/[status].ts': `export const GET = (c) =>
  new Response(null, { status: Number(c.req.param('status')), headers: { 'content-type': 'text/html' } });
`,
  'public/note.html': '<p>note</p>\n',
  'middleware/02.rewrite.ts': `import { defineMiddleware } from 'void';
export default defineMiddleware((c, next) => (c.req.path === '/old' ? c.rewrite('/new') : next()));
`,
};

const routing = {
  rewrites: { '/~:name': '/people/:name' },
  fallbacks: { '/gone/*': '/new' },
};

/** Hono's middleware from the guide. */
const secureHeaders = `import { NONCE, secureHeaders } from 'hono/secure-headers';
export default secureHeaders({ contentSecurityPolicy: { scriptSrc: ["'self'", NONCE] } });
`;

/** The guide's middleware for an app that writes its own header. */
const ownHeader = `import { defineMiddleware } from 'void';
export default defineMiddleware(async (c, next) => {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  c.set('secureHeadersNonce', nonce);
  c.header('Content-Security-Policy', "script-src 'self' 'nonce-" + nonce + "'");
  await next();
});
`;

/** An app that has `csp` and turns it off for the pages that write their own. */
const ownPolicy = `import { defineMiddleware } from 'void';
export default defineMiddleware(async (c, next) => {
  if (!c.req.path.startsWith('/people/')) return next();
  c.set('secureHeadersNonce', 'own-' + c.req.path.slice(8));
  await next();
  c.header('Content-Security-Policy', "script-src 'nonce-" + c.get('secureHeadersNonce') + "'");
  c.set('csp', false);
});
`;

/** Sends a page without a policy, or its own response in place of that page. */
const replacing = `import { defineMiddleware } from 'void';
const html = { 'content-type': 'text/html' };
export default defineMiddleware(async (c, next) => {
  const [, sent, page] = c.req.path.split('/');
  if (sent === 'note') {
    await next();
    c.res = new Response(c.res.body, c.res);
    return;
  }
  if (sent === 'people' || sent === 'empty') c.set('csp', false);
  if (!page || !['forwards', 'empties', 'answers', 'denies'].includes(sent)) return next();
  const forwarded = await c.rewrite(page === 'ada' ? '/people/ada' : '/empty/' + page);
  if (sent === 'forwards') return forwarded;
  // As a proxy does, which has no body for HEAD.
  if (sent === 'empties') return new Response(null, { headers: html });
  c.res = forwarded;
  c.res = c.req.method === 'HEAD'
    ? new Response(null, { status: sent === 'denies' ? 403 : 200, headers: html })
    : c.html('<p>own</p>', sent === 'denies' ? 403 : 200);
});
`;

async function serve(
  mode: 'dev' | 'cloudflare' | 'node',
  middleware: string,
  config: Record<string, unknown> = {},
): Promise<string> {
  const root = await createPackageFixtureDir(packageRoot, 'void-csp-rewrites-');
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  for (const [file, source] of Object.entries({
    ...FILES,
    'package.json': JSON.stringify({ name: 'csp-rewrites', type: 'module' }),
    'void.config.ts': `export default ${JSON.stringify({
      ...(mode === 'node' ? { target: 'node' } : {}),
      routing,
      ...config,
    })};\n`,
    'middleware/01.csp.ts': middleware,
  })) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), source);
  }
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  // A Node build imports its server from the app. Behind a Windows junction, pnpm's relative links
  // don't resolve, so link the package itself.
  await mkdir(join(root, 'node_modules/@hono'));
  await symlink(
    await realpath(join(packageRoot, '../../playground/node-app/node_modules/@hono/node-server')),
    join(root, 'node_modules/@hono/node-server'),
    'junction',
  );
  if (mode !== 'dev') {
    await execFileAsync(process.execPath, [vp, 'build'], { cwd: root, stdio: 'pipe' });
  }
  let child: ReturnType<typeof spawn> | undefined;
  const { base } = await startServer((port) => {
    const args =
      mode === 'node'
        ? ['dist/ssr/index.js']
        : [
            vp,
            mode === 'dev' ? 'dev' : 'preview',
            '--host',
            '127.0.0.1',
            '--port',
            String(port),
            '--strictPort',
          ];
    child = spawnTestServer(process.execPath, args, {
      cwd: root,
      env: { ...process.env, PORT: String(port), VOID_INSPECTOR_PORT: 'false' },
    });
    return child;
  }, 30_000);
  onTestFinished(async () => {
    if (child) {
      await killChild(child);
    }
  });
  return base;
}

async function policyOf(base: string, path: string) {
  const response = await fetch(base + path, { headers: { accept: 'text/html' } });
  expect(response.status, path).toBe(200);
  return {
    policy: response.headers.get('content-security-policy'),
    nonce: /nonce="([^"]*)"/.exec(await response.text())?.[1],
  };
}

describe.each(['dev', 'cloudflare', 'node'] as const)(
  'the policy of a rewritten page (%s)',
  (mode) => {
    it.each([
      ['secureHeaders', secureHeaders],
      ['a header the app writes', ownHeader],
    ])(
      'allows the scripts of the page: %s',
      async (_name, middleware) => {
        const base = await serve(mode, middleware);
        for (const path of ['/new', '/old', '/gone/away', '/~ada']) {
          const { policy, nonce } = await policyOf(base, path);
          expect(nonce, path).not.toBe('none');
          expect(policy?.match(/'nonce-[^']+'/g), path).toEqual([`'nonce-${nonce}'`]);
        }
      },
      120_000,
    );

    it('is the one set for the destination, also when that has no Void policy', async () => {
      const base = await serve(mode, ownPolicy, {
        csp: { directives: { frameAncestors: ["'none'"] } },
      });
      for (const path of ['/people/ada', '/~ada']) {
        expect(await policyOf(base, path), path).toEqual({
          policy: "script-src 'nonce-own-ada'",
          nonce: 'own-ada',
        });
        const head = await fetch(base + path, { method: 'HEAD' });
        expect(head.headers.get('content-security-policy'), path).toBe(
          "script-src 'nonce-own-ada'",
        );
      }
      for (const path of ['/new', '/old', '/gone/away']) {
        const { policy, nonce } = await policyOf(base, path);
        expect(policy, path).toContain("frame-ancestors 'none'");
        expect(policy?.match(/'nonce-[^']+'/g), path).toEqual([
          `'nonce-${nonce}'`,
          `'nonce-${nonce}'`,
        ]);
      }
    }, 120_000);

    it('is there for a response in place of a page without one, also when both are empty', async () => {
      const base = await serve(mode, replacing, { csp: true });
      const expected: Record<string, unknown> = {};
      const sent: Record<string, unknown> = {};
      for (const method of ['GET', 'HEAD']) {
        for (const [page, status] of [
          ['ada', 200],
          ['204', 204],
          ['304', 304],
        ] as const) {
          for (const [answer, answerStatus, policy] of [
            ['forwards', status, false],
            ['empties', 200, true],
            ['answers', 200, true],
            ['denies', 403, true],
          ] as const) {
            const visit = `${method} /${answer}/${page}`;
            const response = await fetch(`${base}/${answer}/${page}`, { method });
            expected[visit] = [answerStatus, policy];
            sent[visit] = [response.status, response.headers.has('content-security-policy')];
          }
        }
      }
      expect(sent).toEqual(expected);
      if (mode !== 'dev') {
        // Middleware that copies the response of a file keeps the file's own headers.
        const [get, head] = await Promise.all(
          ['GET', 'HEAD'].map(async (method) => {
            const { headers } = await fetch(`${base}/note`, { method });
            return ['cache-control', 'etag'].map((name) => headers.get(name));
          }),
        );
        expect(get[0]).toBeTruthy();
        expect(head).toEqual(get);
      }
    }, 120_000);
  },
);
