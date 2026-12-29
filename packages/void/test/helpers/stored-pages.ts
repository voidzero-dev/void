import { VoidHeader } from '@void/edge';
import { describe, expect, it, vi } from 'vite-plus/test';
import type { FileRoutingApp, FileRoutingServer } from './file-routing.ts';

/** A page whose text changes each time it renders. */
const rendered = (seconds: number, handler = '() => ({ id: crypto.randomUUID() })') => ({
  tsx: `export default function Page({ id }) { return <main>render {id}</main>; }\n`,
  server: `import { defineHandler } from 'void';
import { signedIn } from '%/src/signed-in.ts';
export const revalidate = ${seconds};
export const loader = defineHandler(${handler});
void signedIn;
`,
});

function page(path: string, seconds = 60, handler?: string): Record<string, string> {
  const { tsx, server } = rendered(seconds, handler);
  const up = '../'.repeat(path.split('/').length).slice(0, -1);
  return { [`pages/${path}.tsx`]: tsx, [`pages/${path}.server.ts`]: server.replace('%', up) };
}

/**
 * What a page or route can do to a header that middleware set, by the header. Middleware sets `X-Policy`
 * and the cookie to the visitor's name, and nothing for a visitor without one.
 */
const headerEdits: Record<string, { header: string; code: string; stored?: false }> = {
  keep: { header: 'X-Policy', code: '' },
  replace: { header: 'X-Policy', code: "c.header('X-Policy', 'page')" },
  repeat: { header: 'X-Policy', code: "c.header('X-Policy', 'ada')" },
  remove: { header: 'X-Policy', code: "c.header('X-Policy', undefined)" },
  // A `new Response()` has the same value as middleware. It takes none from middleware.
  own: { header: 'X-Policy', code: '' },
  extend: { header: 'X-Policy', code: "c.header('X-Policy', 'ada, page')", stored: false },
  append: {
    header: 'X-Policy',
    code: "c.header('X-Policy', 'page', { append: true })",
    stored: false,
  },
  prepend: {
    header: 'X-Policy',
    code: "c.header('X-Policy', ['page', c.res.headers.get('X-Policy')].filter(Boolean).join(', '))",
    stored: false,
  },
  'res-replace': { header: 'X-Policy', code: "c.res.headers.set('X-Policy', 'page')" },
  'res-remove': { header: 'X-Policy', code: "c.res.headers.delete('X-Policy')" },
  'res-append': {
    header: 'X-Policy',
    code: "c.res.headers.append('X-Policy', 'page')",
    stored: false,
  },
  'cookie-keep': { header: 'Set-Cookie', code: '', stored: false },
  'cookie-remove': { header: 'Set-Cookie', code: "c.header('Set-Cookie', undefined)" },
  'cookie-res-remove': { header: 'Set-Cookie', code: "c.res.headers.delete('Set-Cookie')" },
  'cache-keep': { header: 'Cache-Control', code: '' },
  'cache-replace': {
    header: 'Cache-Control',
    code: "c.header('Cache-Control', 'public, max-age=9')",
  },
  'cache-remove': { header: 'Cache-Control', code: "c.header('Cache-Control', undefined)" },
  'vary-keep': { header: 'Vary', code: '', stored: false },
  'vary-remove': { header: 'Vary', code: "c.header('Vary', undefined)" },
  'vary-replace': { header: 'Vary', code: "c.header('Vary', 'X-VoidPages')" },
};

const editHeaders = `(c) => {
  switch (c.req.param('edit')) {
${Object.entries(headerEdits)
  .map(([edit, { code }]) => `    case '${edit}': ${code}; break;`)
  .join('\n')}
  }
}`;

/**
 * What middleware can do to the response of a page, by the name in its URL. `stored` is false when the
 * visitor's response has another body than the page, or can't be shared.
 */
const responseEdits: Record<
  string,
  { code: string; imports?: string; stored?: false; isEarly?: true }
> = {
  none: { code: 'await next();' },
  // Before `next()`.
  'response-before': { code: "c.res = c.text('early'); await next();", isEarly: true },
  'response-headers-before': { code: "c.res.headers.set('X-Edit', name); await next();" },
  'body-before': {
    code: "c.res = new Response('early'); c.header('X-Edit', name); await next();",
    isEarly: true,
  },
  'handler-before': { code: 'await answer(c); await next();', isEarly: true },
  // After it.
  clone: { code: 'await next(); await c.res.clone().text();' },
  'clone-twice': { code: 'await next(); await c.res.clone().text(); await c.res.clone().text();' },
  'header-clone': { code: "await next(); c.header('X-Edit', name); await c.res.clone().text();" },
  'clone-header': { code: "await next(); await c.res.clone().text(); c.header('X-Edit', name);" },
  'send-clone': { code: 'await next(); c.res = c.res.clone();', stored: false },
  'same-body': { code: 'await next(); c.res = new Response(c.res.body, c.res);' },
  'clone-same-body': {
    code: 'await next(); await c.res.clone().text(); c.res = new Response(c.res.body, c.res);',
  },
  'changed-body': {
    code: "await next(); c.res = new Response((await c.res.text()).replace('render', name), c.res);",
    stored: false,
  },
  'other-body': {
    code: "await next(); c.res = c.html('<main>' + name + '</main>');",
    stored: false,
  },
  'clone-other-body': {
    code: "await next(); const text = await c.res.clone().text(); c.res = c.html(text.replace('render', name));",
    stored: false,
  },
  redirect: { code: "await next(); c.res = c.redirect('/plain');", stored: false },
  returns: { code: "await next(); return c.html('<main>' + name + '</main>');" },
  // Middleware of Hono.
  etag: { code: 'await etag()(c, next);', imports: "import { etag } from 'hono/etag';" },
  timing: { code: 'await timing()(c, next);', imports: "import { timing } from 'hono/timing';" },
  secure: {
    code: 'await secureHeaders()(c, next);',
    imports: "import { secureHeaders } from 'hono/secure-headers';",
  },
  'request-id': {
    code: 'await requestId()(c, next);',
    imports: "import { requestId } from 'hono/request-id';",
  },
  'pretty-json': {
    code: 'await prettyJSON()(c, next);',
    imports: "import { prettyJSON } from 'hono/pretty-json';",
  },
};

const responseMiddleware = `import { defineMiddleware } from 'void';
${Object.values(responseEdits)
  .flatMap(({ imports }) => imports ?? [])
  .join('\n')}
export const paths = ['/response/**', '/route-response/**'];
const answer = async (c) => { c.res = c.text('early'); };
export default defineMiddleware(async (c, next) => {
  const name = c.req.header('X-Name') ?? 'nobody';
  switch (c.req.path.split('/')[2]) {
${Object.entries(responseEdits)
  .map(([edit, { code }]) => `    case '${edit}': { ${code} break; }`)
  .join('\n')}
  }
});
`;

/** What a page or route gets of its request, after middleware changed it. */
const saw = `'saw ' + [
  c.req.header('Accept')?.includes('markdown') && 'markdown',
  ...['Cookie', 'Authorization', 'Range', 'X-VoidPages'].filter((name) => c.req.header(name)),
  c.req.query('tab') && 'tab',
].filter(Boolean).join(', ') + '.'`;

/**
 * How middleware can change the request before the page gets it, and what the page gets then. The page
 * for it isn't the one for other visitors.
 */
const requestChanges: Array<{ change: string; sees: string; headers?: Record<string, string> }> = [
  { change: 'Accept=text/markdown', sees: 'markdown' },
  { change: 'Cookie=session=1', sees: 'Cookie' },
  { change: 'Authorization=Bearer 1', sees: 'Authorization' },
  { change: 'Range=bytes=0-3', sees: 'Range' },
  { change: 'X-VoidPages=true', sees: 'X-VoidPages', headers: { 'X-VoidPages-Version': '2' } },
  {
    change: 'X-VoidPages=',
    sees: '',
    headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': '2' },
  },
];

/** Pages that are stored, behind every kind of middleware. */
export const storedPagesApp: FileRoutingApp & { cloudflare: Record<string, unknown> } = {
  files: {
    'src/signed-in.ts': `import { defineMiddleware } from 'void';
export const signedIn = defineMiddleware(async (c, next) => {
  if (!c.req.header('X-Name')) return c.text('sign in', 401);
  c.header('X-Own', c.req.header('X-Name'));
  await next();
});
`,
    'middleware/01.name.ts': `import { defineMiddleware } from 'void';
export const paths = ['/named/**', '/late/**'];
export default defineMiddleware(async (c, next) => {
  const name = c.req.header('X-Name') ?? 'nobody';
  c.header('X-Before', name);
  await next();
  c.header('X-After', name);
});
`,
    'middleware/02.cookie.ts': `import { defineMiddleware } from 'void';
export const paths = ['/cookie/**'];
export default defineMiddleware(async (c, next) => {
  if (c.req.header('X-Name')) c.header('Set-Cookie', 'name=' + c.req.header('X-Name'));
  await next();
});
`,
    'middleware/03.private.ts': `import { defineMiddleware } from 'void';
export const paths = ['/private/**'];
export default defineMiddleware(async (c, next) => {
  c.header('Cache-Control', 'private');
  await next();
});
`,
    'middleware/04.gate.ts': `export const paths = ['/gate/**', '/greeted/**'];
export { signedIn as default } from '../src/signed-in.ts';
`,
    'middleware/05.shout.ts': `import { defineMiddleware } from 'void';
export const paths = ['/shout/**'];
export default defineMiddleware(async (c, next) => {
  await next();
  c.res = new Response((await c.res.text()).replace('render', c.req.header('X-Name') ?? 'none'), c.res);
});
`,
    'middleware/06.language.ts': `import { defineMiddleware } from 'void';
export const paths = ['/language'];
export default defineMiddleware((c) => c.rewrite('/in/' + (c.req.header('X-Name') ?? 'en')));
`,
    'middleware/07.away.ts': `import { defineMiddleware } from 'void';
export const paths = ['/away/**', '/broken/**', '/leaving/**'];
export default defineMiddleware(async (c, next) => {
  if (c.req.header('X-Name')) return next();
  if (!c.req.path.startsWith('/broken/')) return c.redirect('/plain');
  throw new Error('no name');
});
`,
    'middleware/08.after.ts': `import { defineMiddleware } from 'void';
export const paths = ['/quiet/**', '/closing/**'];
export default defineMiddleware(async (c, next) => {
  const isQuiet = c.req.path.startsWith('/quiet/');
  const isRedirected = !isQuiet && !c.req.header('X-Name');
  // Neither of these visitors can get the stored page.
  if (isRedirected && c.req.path.endsWith('/nonce')) c.set('secureHeadersNonce', 'one');
  if (isRedirected && c.req.path.endsWith('/tab') && !c.req.query('tab')) return c.rewrite(c.req.path + '?tab=2');
  await next();
  if (isQuiet) c.res.headers.delete('X-ISR-Cache');
  if (!isRedirected) return;
  if (c.req.path.endsWith('/policy')) c.header('Content-Security-Policy', "script-src 'nonce-one'");
  else c.res = c.redirect('/plain');
});
`,
    'middleware/09.words.ts': `import { defineMiddleware } from 'void';
export const paths = ['/words/**'];
export default defineMiddleware(async (c, next) => {
  c.header('Vary', 'Accept-Language');
  await next();
});
`,
    'middleware/10.locale.ts': `import { defineMiddleware } from 'void';
export const paths = ['/locale/**', '/greeting/**'];
export default defineMiddleware(async (c, next) => {
  c.header('Set-Cookie', 'locale=en; Path=/');
  await next();
});
`,
    'middleware/11.visit.ts': `import { defineMiddleware } from 'void';
export const paths = ['/visit/**'];
export default defineMiddleware(async (c, next) => {
  await next();
  c.header('Set-Cookie', 'visit=' + crypto.randomUUID(), { append: true });
});
`,
    'middleware/12.edits.ts': `import { defineMiddleware } from 'void';
export const paths = ['/edits/**', '/route-edits/**'];
export default defineMiddleware(async (c, next) => {
  const name = c.req.header('X-Name');
  const edit = c.req.path.split('/')[2];
  if (name) {
    if (edit.startsWith('cookie-')) c.header('Set-Cookie', 'name=' + name);
    else if (edit.startsWith('cache-')) c.header('Cache-Control', 'public, max-age=6' + name.length);
    else if (edit.startsWith('vary-')) c.header('Vary', 'X-Name');
    else c.header('X-Policy', name);
  }
  c.header('X-Kept', name ?? 'nobody');
  await next();
  c.header('X-Late', name, { append: name === 'ada' });
});
`,
    // Sends a visitor to a page, also where a fallback rule names the same one.
    'middleware/15.both.ts': `import { defineMiddleware } from 'void';
export const paths = ['/both/**'];
export default defineMiddleware((c) => c.rewrite('/plain'));
`,
    ...page(
      'edits/[edit]/[first]',
      60,
      `(c) => {
  (${editHeaders})(c);
  c.header('X-Late', 'page');
  return { id: crypto.randomUUID() };
}`,
    ),
    'routes/route-edits/[edit]/[first].ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => {
  (${editHeaders})(c);
  c.header('X-Late', 'page');
  const body = '<main>render ' + crypto.randomUUID() + '</main>';
  return c.req.param('first').startsWith('raw')
    ? new Response(body, {
        headers: {
          'Content-Type': 'text/html',
          ...(c.req.param('edit') === 'own' && { 'X-Policy': 'ada' }),
        },
      })
    : c.html(body);
});
`,
    ...page(
      'words/[id]',
      60,
      "(c) => ({ id: crypto.randomUUID() + ' in ' + c.req.header('Accept-Language') })",
    ),
    ...page(
      'greeting/[id]',
      60,
      "(c) => (c.header('Set-Cookie', 'locale=de; Path=/'), { id: crypto.randomUUID() })",
    ),
    // Middleware gives each visitor another type, which a route can remove from bytes of its own.
    'middleware/13.type.ts': `import { defineMiddleware } from 'void';
export const paths = ['/bytes/**'];
export default defineMiddleware(async (c, next) => {
  c.header('Content-Type', c.req.header('X-Name') === 'bob' ? 'text/html; charset=utf-16' : 'text/html');
  await next();
});
`,
    'routes/bytes/[edit]/[id].ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => {
  if (c.req.param('edit') === 'remove') c.header('Content-Type', undefined);
  return c.body(new TextEncoder().encode('<main>render ' + crypto.randomUUID() + '</main>'));
});
`,
    // Middleware of a route that calls another handler, and a handler inside another one.
    'src/helper.ts': `import { defineHandler } from 'void';
export const pass = async (c, next) => next();
export const helper = defineHandler(pass, (c) => c.html('<main>helper</main>'));
`,
    'routes/helped/[id].ts': `import { defineHandler } from 'void';
import { helper } from '../../src/helper.ts';
const ask = async (c, next) => {
  await helper(c);
  await next();
};
export const GET = defineHandler(ask, (c) => c.html('<main>render ' + crypto.randomUUID() + '</main>'));
`,
    'routes/nested/[id].ts': `import { defineHandler } from 'void';
import { pass } from '../../src/helper.ts';
import { signedIn } from '../../src/signed-in.ts';
const page = (c) => c.html('<main>render ' + crypto.randomUUID() + '</main>');
export const GET = defineHandler(pass, defineHandler(signedIn, page));
`,
    'routes/locale/[id].ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => {
  c.header('Set-Cookie', 'locale=de; Path=/');
  return c.text('hallo');
});
`,
    'middleware/14.response.ts': responseMiddleware,
    ...page('response/[edit]/[id]'),
    // A visitor with a name gets the page without its policy.
    'middleware/15.nonce.ts': `import { defineMiddleware } from 'void';
export const paths = ['/nonce/**'];
export default defineMiddleware(async (c, next) => {
  const nonce = crypto.randomUUID().slice(0, 8);
  c.set('secureHeadersNonce', nonce);
  if (!c.req.header('X-Name')) {
    c.header('Content-Security-Policy', "script-src 'nonce-" + nonce + "'");
  } else if (c.req.path.startsWith('/nonce/off/')) {
    c.set('csp', false);
  }
  await next();
});
`,
    ...page('nonce/[kind]/[id]'),
    'middleware/16.region.ts': `import { defineMiddleware } from 'void';
export const paths = ['/late/a-region', '/late/b-region'];
export default defineMiddleware((c, next) => {
  if (!c.req.header('X-Region')) return c.text('no region', 400);
  try { c.req.raw.headers.delete('X-Region'); } catch {}
  return next();
});
`,
    'middleware/17.request.ts': `import { defineMiddleware } from 'void';
export const paths = ['/asked/**', '/route-asked/**', '/to-asked/**', '/to-route-asked/**'];
export default defineMiddleware((c, next) => {
  // Middleware can change the headers of a rewritten request. Those of others can be immutable.
  if (c.req.path.startsWith('/to-')) return c.rewrite('/' + c.req.path.slice(4));
  const change = c.req.header('X-Change');
  if (!change) return next();
  if (change.startsWith('?')) return c.isRewritten() ? next() : c.rewrite(c.req.path + change);
  const [name, ...value] = change.split('=');
  if (c.req.header('X-How') === 'copy') c.req.raw = new Request(c.req.raw, { headers: [...c.req.raw.headers] });
  if (value.join('=')) c.req.raw.headers.set(name, value.join('='));
  else c.req.raw.headers.delete(name);
  return next();
});
`,
    ...page('asked/[id]', 60, `(c) => ({ id: crypto.randomUUID() + ' ' + ${saw} })`),
    'routes/route-asked/[id].ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => {
  const text = 'render ' + crypto.randomUUID() + ' ' + ${saw};
  return c.req.header('Accept')?.includes('markdown')
    ? c.body('# ' + text, 200, { 'Content-Type': 'text/markdown' })
    : c.html('<main>' + text + '</main>');
});
`,
    'routes/route-response/[edit]/[id].ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => c.html('<main>render ' + crypto.randomUUID() + '</main>'));
`,
    ...page('visit/[id]'),
    ...page('docs/[...slug]', 60, 'signedIn, () => ({ id: crypto.randomUUID() })'),
    'public/docs/logo.txt': 'file logo',
    ...page('plain'),
    ...page('brief', 1),
    ...page('quiet/[id]', 1),
    ...page('closing/[id]', 1),
    ...page('away/[id]'),
    ...page('broken/[id]'),
    ...page('leaving/[id]', 1),
    ...page('member', 60, 'signedIn, () => ({ id: crypto.randomUUID() })'),
    ...page('named/[id]'),
    ...page('late/[id]', 1),
    ...page('cookie/[id]'),
    ...page('private/[id]'),
    ...page('gate/[id]'),
    ...page('shout/[id]'),
    'pages/in/[id].tsx':
      'export default function Page({ id, language }) { return <main>render {id} {language}</main>; }\n',
    'pages/in/[id].server.ts': `import { defineHandler } from 'void';
export const revalidate = 60;
export const loader = defineHandler((c) => ({ id: crypto.randomUUID(), language: 'in ' + c.req.param('id') }));
`,
    ...page('own/[id]', 60, 'signedIn, () => ({ id: crypto.randomUUID() })'),
    'routes/folder/_middleware.ts': `export { signedIn as default } from '../../src/signed-in.ts';
`,
    'routes/folder/[id].ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => c.html('<main>render ' + crypto.randomUUID() + '</main>'));
`,
    'routes/stamp/[id].ts': `import { defineHandler } from 'void';
import { signedIn } from '../../src/signed-in.ts';
export const GET = defineHandler(signedIn, (c) => c.html('<main>render ' + crypto.randomUUID() + '</main>'));
`,
  },
  routing: {
    revalidate: {
      '/stamp/*': 60,
      '/folder/*': 60,
      '/route-edits/*': 60,
      '/route-response/*': 60,
      '/route-asked/*': 60,
      '/to-asked/*': 60,
      '/to-route-asked/*': 60,
      '/bytes/*': 60,
      '/helped/*': 60,
      '/nested/*': 60,
      '/language': 60,
      '/greeted/*': 60,
      '/members/*': 60,
      '/any/*': 60,
      '/short/*': 1,
      '/nothing/*': 60,
      '/kept-out/*': 60,
      '/both/*': 60,
    },
    headers: {
      '/plain': ['X-Rule: page'],
      '/brief': ['X-Rule: page'],
      '/any/*': ['X-Rule: asked'],
      '/short/*': ['X-Rule: asked'],
      '/alias': ['X-Rule: asked'],
      '/named/alias': ['X-Rule: page'],
      '/nothing/*': ['X-Rule: page', 'Cache-Control: public, max-age=60'],
      '/kept-out/*': ['X-Rule: asked'],
      '/both/*': ['X-Rule: asked', 'X-Frame-Options: DENY'],
    },
    rewrites: {
      '/alias': '/named/alias',
      '/ruled/*': '/response/:splat',
      '/later/*': '/late/:splat',
    },
    fallbacks: {
      '/greeted/*': '/plain',
      '/members/*': '/member',
      '/any/*': '/plain',
      '/short/*': '/brief',
      '/kept-out/*': '/nothing/b',
      '/both/*': '/plain',
    },
  },
  // Only a local Worker needs the binding named. A deploy adds it.
  cloudflare: { kv_namespaces: [{ binding: 'ISR_CACHE', id: 'a'.repeat(32) }] },
};

type StoredPageAnswer = Readonly<{
  status: number;
  /** Which render of the page this is. */
  render: string | undefined;
  body: string;
  headers: Headers;
  /** How the store answered. Null without it. */
  store: string | null;
}>;

/** The same visitors get the same pages and headers on every target. */
export function checkStoredPages(findServer: () => FileRoutingServer): void {
  it.each(['off', 'hidden'])(
    'gives a page with a nonce only to the request that has it: policy %s for one visitor',
    async (kind) => {
      const path = `/nonce/${kind}/a`;
      const expectOwnNonce = async () => {
        const { body, headers } = await get(path);
        const allowed = /'nonce-([^']+)'/.exec(headers.get('Content-Security-Policy') ?? '')?.[1];
        expect(allowed).toBeTruthy();
        expect(/<script[^>]* nonce="([^"]*)"/.exec(body)?.[1]).toBe(allowed);
      };
      if (kind === 'off') {
        // Without a policy, the nonce in the page does nothing.
        await storedAnswer(path, 'ada');
      } else {
        await get(path, 'ada');
        expect((await get(path, 'ada')).store).toBeNull();
      }
      await expectOwnNonce();
      await expectOwnNonce();
      expect((await get(path, 'ada')).headers.get('Content-Security-Policy')).toBeNull();
    },
  );

  const get = async (
    path: string,
    name?: string,
    init: { method?: string; headers?: Record<string, string> } = {},
  ): Promise<StoredPageAnswer> => {
    const { ask } = findServer();
    const response = await ask(path, {
      ...init,
      redirect: 'manual',
      headers: { ...(name && { 'X-Name': name }), ...init.headers },
    });
    const body = await response.text();
    return {
      status: response.status,
      render: /[\da-f]{8}-[\da-f-]{27}/.exec(body)?.[0],
      body,
      headers: response.headers,
      store: response.headers.get('X-ISR-Cache'),
    };
  };
  /** Asks until the store has the page, and returns the stored answer. */
  const storedAnswer = async (path: string, name?: string): Promise<StoredPageAnswer> => {
    await get(path, name);
    return vi.waitFor(
      async () => {
        const answer = await get(path, name);
        expect(answer.store, path).toBe('HIT');
        return answer;
      },
      { timeout: 5000 },
    );
  };

  it('gives each visitor the headers of middleware, and none of another visitor', async () => {
    const first = await storedAnswer('/named/a', 'ada');
    expect(first.headers.get('X-Before')).toBe('ada');
    const second = await get('/named/a', 'bob');
    expect([second.store, second.render]).toEqual(['HIT', first.render]);
    expect(second.headers.get('X-Before')).toBe('bob');
    expect(second.headers.get('X-After')).toBe('bob');
    const third = await get('/named/a');
    expect(third.headers.get('X-Before')).toBe('nobody');
    expect(third.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');
    for (const name of [
      'Void-Page-Headers',
      'Void-Stored-Page',
      'Void-Page-Path',
      'Void-Fallback-Path',
      'Void-Page-Overrides',
    ]) {
      expect(third.headers.has(name), name).toBe(false);
    }
  });

  it('answers a client navigation from the store, after middleware', async () => {
    const { body, render } = await storedAnswer('/named/json', 'ada');
    const build = /"build":"([^"]+)"/.exec(body)?.[1];
    const data = await get('/named/json', 'bob', {
      headers: {
        'X-VoidPages': 'true',
        'X-VoidPages-Version': '2',
        ...(build && { 'X-VoidPages-Build': build }),
      },
    });
    expect(data.headers.get('Content-Type')).toContain('application/json');
    expect([data.store, data.render]).toEqual(['HIT', render]);
    expect(data.headers.get('X-Before')).toBe('bob');
  });

  it('keeps a cookie that middleware sets out of the store', async () => {
    const own = await get('/cookie/a', 'ada');
    expect(own.headers.get('Set-Cookie')).toContain('name=ada');
    const stored = await storedAnswer('/cookie/a');
    expect(stored.headers.has('Set-Cookie')).toBe(false);
    const other = await get('/cookie/a', 'bob');
    expect(other.headers.getSetCookie()).toEqual(['name=bob']);
    expect(other.headers.get('Cache-Control')).toContain('private');
    expect(other.render).toBe(stored.render);
  });

  /** Middleware runs for each visitor, so a stored page has the headers of one rendered for them. */
  describe.each([
    ['page', '/edits', 'c'],
    ['route', '/route-edits', 'c'],
    ['route that returns a Response', '/route-edits', 'raw'],
  ])('headers that a %s changes', (_kind, folder, last) => {
    const cases = Object.entries(headerEdits).flatMap(([edit, { code, header, stored }]) => {
      const usesResponse = code.includes('c.res');
      // Without `c.res`, Hono gives a `new Response()` no header of middleware.
      const isStored = stored !== false || (last === 'raw' && !usesResponse);
      return [
        { edit, header, first: 'ada', stored: isStored },
        // Middleware set nothing for the first visitor. Only `c.header()` shows what the page did.
        ...(usesResponse ? [] : [{ edit, header, first: undefined, stored: true }]),
      ];
    });
    it.each(cases)('$edit $header, first for $first', async ({ edit, first, header, stored }) => {
      const path = `${folder}/${edit}/${last}-${first ?? 'nobody'}`;
      /** `Cache-Control` is the store's own when middleware's isn't used. */
      const read = ({ headers }: StoredPageAnswer): Array<string | null> =>
        [header, 'X-Kept', 'X-Late'].map((name) => {
          const value = headers.get(name);
          return name === 'Cache-Control' && !value?.includes('max-age=6')
            ? 'public, max-age=0, must-revalidate'
            : value;
        });
      const visits = [await get(path, first), await get(path, first)];
      if (stored) {
        visits.push(await storedAnswer(path, first));
      } else {
        expect(visits.map(({ store }) => store)).toEqual([null, null]);
      }
      for (const answer of visits) {
        const live = await get(path, first, { headers: { Cookie: 'a=b' } });
        expect(live.store).toBeNull();
        expect(read(answer)).toEqual(read(live));
      }
      for (const name of ['ada', 'bob', undefined]) {
        const live = await get(path, name, { headers: { Cookie: 'a=b' } });
        for (const visit of ['first', 'second']) {
          expect(read(await get(path, name)), `${visit} visit of ${name}`).toEqual(read(live));
        }
      }
    });
  });

  /** A visitor gets the same response from the store as from the app, whatever middleware does. */
  describe.each([
    ['page', '/response'],
    ['route', '/route-response'],
    ['page behind a rewrite', '/ruled'],
  ])('middleware that changes the response of a %s', (_kind, folder) => {
    it.each(Object.entries(responseEdits))('%s', async (edit, { stored = true, isEarly }) => {
      const path = `${folder}/${edit}/a`;
      const read = ({ body, headers, render, status }: StoredPageAnswer) => ({
        status,
        // Two renders differ only in this.
        body: render ? body.replaceAll(render, 'id') : body,
        type: headers.get('Content-Type'),
        edit: headers.get('X-Edit'),
      });
      const first = read(await get(path, 'ada'));
      // A platform doesn't ask the store for a visitor with a cookie. Hono then keeps a response from
      // before `next()`, as for a page that is never stored.
      const live = async (name: string) =>
        isEarly
          ? { ...first, edit: first.edit && name }
          : read(await get(path, name, { headers: { Cookie: 'a=b' } }));
      expect(first).toEqual(await live('ada'));
      expect(first.body).not.toBe('early');
      if (stored) {
        const kept = await storedAnswer(path, 'ada');
        expect(kept.render).toBeDefined();
        const other = await get(path, 'bob');
        expect([other.store, other.render]).toEqual(['HIT', kept.render]);
      }
      for (const name of ['ada', 'bob']) {
        expect(read(await get(path, name)), name).toEqual(await live(name));
      }
    });
  });

  it('stores no page that depends on a header middleware names in Vary', async () => {
    for (const language of ['en', 'de', 'en', 'de']) {
      const answer = await get('/words/a', undefined, { headers: { 'Accept-Language': language } });
      expect(answer.body).toContain(`in ${language}`);
      expect(answer.store).toBeNull();
      expect(answer.headers.get('Vary')).toContain('Accept-Language');
    }
  });

  it.each(['/locale/a', '/greeting/a'])(
    'lets the handler of %s replace a cookie that middleware set',
    async (path) => {
      for (let visit = 0; visit < 3; visit++) {
        const { headers, status, store } = await get(path);
        expect([status, store]).toEqual([200, null]);
        expect(headers.getSetCookie()).toEqual(['locale=de; Path=/']);
      }
    },
  );

  it('stores no page that gets a cookie after it is rendered', async () => {
    const [first, second] = [await get('/visit/a'), await get('/visit/a')];
    expect([first.store, second.store]).toEqual([null, null]);
    expect(second.render).not.toBe(first.render);
    expect(second.headers.getSetCookie()).toHaveLength(1);
    expect(second.headers.getSetCookie()).not.toEqual(first.headers.getSetCookie());
  });

  it("keeps a file behind a page's middleware out of the store", async () => {
    expect((await get('/docs/logo.txt')).status).toBe(401);
    const tags = new Set<string | null>();
    for (let visit = 0; visit < 3; visit++) {
      const { body, headers, store } = await get('/docs/logo.txt', 'ada');
      expect([body, store]).toEqual(['file logo', null]);
      expect(headers.get('X-Own')).toBe('ada');
      tags.add(headers.get('ETag'));
      const again = await get('/docs/logo.txt', 'ada', {
        headers: { 'If-None-Match': headers.get('ETag') ?? '' },
      });
      expect([again.status, again.store]).toEqual([304, null]);
    }
    expect([...tags]).toEqual([expect.stringMatching(/^(W\/)?"/)]);
    // The page itself is still stored.
    expect((await storedAnswer('/docs/other', 'ada')).headers.get('X-Own')).toBe('ada');
  });

  it('stores no page that middleware makes private', async () => {
    const renders = [await get('/private/a'), await get('/private/a'), await get('/private/a')];
    expect(new Set(renders.map(({ render }) => render)).size).toBe(3);
    expect(renders[2].headers.get('Cache-Control')).toBe('private');
  });

  it.each(['keep', 'remove'])('has the Content-Type of a rendered response: %s', async (edit) => {
    const path = `/bytes/${edit}/a`;
    for (const name of ['ada', 'ada', 'ada', 'bob', undefined]) {
      const live = await get(path, name, { headers: { Cookie: 'a=b' } });
      const answer = await get(path, name);
      expect(answer.headers.get('Content-Type'), name).toBe(live.headers.get('Content-Type'));
    }
  });

  it('stores the response of the route, not of a handler that its middleware calls', async () => {
    const stored = await storedAnswer('/helped/a');
    expect(stored.render).toBeDefined();
    expect((await get('/helped/a')).body).toBe(stored.body);
  });

  it.each(['/gate/a', '/own/a', '/stamp/a', '/nested/a', '/folder/a'])(
    'asks the check of %s before it sends the stored page',
    async (path) => {
      const stored = await storedAnswer(path, 'ada');
      expect(stored.headers.get('X-Own')).toBe('ada');
      const refused = await get(path);
      expect([refused.status, refused.body]).toEqual([401, 'sign in']);
      const other = await get(path, 'bob');
      expect([other.status, other.render]).toEqual([200, stored.render]);
      expect(other.headers.get('X-Own')).toBe('bob');
    },
  );

  it('lets middleware redirect or throw instead of sending the stored page', async () => {
    await storedAnswer('/away/a', 'ada');
    const away = await get('/away/a');
    expect(away.status).toBe(302);
    expect(new URL(away.headers.get('Location') ?? '', 'https://app.test').pathname).toBe('/plain');
    await storedAnswer('/broken/a', 'ada');
    const broken = await get('/broken/a');
    expect([broken.status, broken.render]).toEqual([500, undefined]);
  });

  it('lets middleware read and replace the page', async () => {
    for (const name of ['ada', 'bob', 'ada']) {
      const answer = await get('/shout/a', name);
      expect(answer.body).toContain(`>${name}`);
      expect(answer.render).toBeDefined();
    }
  });

  it('sends a stored page only for the page that middleware picks', async () => {
    const english = await storedAnswer('/language');
    expect(english.body).toContain('in en');
    const german = await get('/language', 'de');
    expect(german.body).toContain('in de');
    expect((await get('/language')).render).toBe(english.render);
  });

  it('stores a page that a rule rewrites to apart from the page at its own URL', async () => {
    const alias = await storedAnswer('/alias', 'ada');
    const own = await storedAnswer('/named/alias', 'ada');
    expect(own.render).not.toBe(alias.render);
    expect((await get('/alias', 'bob')).headers.get('X-Before')).toBe('bob');
  });

  it('keeps middleware before a page that a fallback rule leads to', async () => {
    // A check for the visitor's path, and one of the page that the rule leads to.
    for (const path of ['/greeted/a', '/members/a']) {
      for (const name of [undefined, 'ada', undefined, 'bob', undefined]) {
        const answer = await get(path, name);
        expect([answer.status, answer.render !== undefined], path).toEqual([
          name ? 200 : 401,
          name !== undefined,
        ]);
      }
    }
    for (let visit = 0; visit < 3; visit++) {
      const open = await get('/any/a');
      expect([open.status, open.render !== undefined]).toEqual([200, true]);
    }
  });

  /** The rules of the path that answers, however often a visitor asks and wherever the page is. */
  it.each(['/any/ruled', '/alias', '/plain', '/short/ruled'])(
    'has the headers of the rules for the page at %s on every visit',
    async (path) => {
      const stores: Array<string | null> = [];
      for (let visit = 0; visit < 4; visit++) {
        const { headers, status, store } = await get(path);
        stores.push(store);
        expect([status, headers.get('X-Rule')], `${visit} ${store}`).toEqual([200, 'page']);
        await wait(path.startsWith('/short') ? 700 : 100);
      }
      const data = await get(path, undefined, {
        headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': '2' },
      });
      expect([data.status, data.headers.get('X-Rule')], `data ${data.store}`).toEqual([
        200,
        'page',
      ]);
      // Only a platform stores the page of a fallback rule.
      if (path === '/alias' || path === '/plain') {
        expect(stores).toContain('HIT');
      }
    },
  );

  it('has the headers of the rules for both paths after c.rewrite(), on every visit', async () => {
    const answers = [await get('/both/a'), await storedAnswer('/both/a'), await get('/both/a')];
    for (const { headers, store } of answers) {
      expect([headers.get('X-Rule'), headers.get('X-Frame-Options')], `${store}`).toEqual([
        'asked',
        'DENY',
      ]);
      expect(headers.has('Void-Fallback-Path')).toBe(false);
    }
  });

  // A rule for the path can't keep a 404 that a later deploy may fill.
  it.each(['/nothing/a', '/kept-out/a'])('lets no cache keep the 404 of %s', async (path) => {
    for (let visit = 0; visit < 3; visit++) {
      const { headers, status } = await get(path);
      expect([status, headers.get('Cache-Control'), headers.get('X-Rule')]).toEqual([
        404,
        'no-store',
        'page',
      ]);
    }
  });

  const wait = async (ms: number) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    });

  // One middleware redirects before `next()`, and one after it. A page with a nonce can't be stored.
  it.each([
    ['/leaving/a', 302],
    ['/closing/a', 302],
    ['/closing/nonce', 302],
    ['/closing/tab', 302],
    ['/closing/policy', 200],
  ])(
    'keeps the stale page of %s for a visitor whose response is a %i that nobody else can get',
    async (path, status) => {
      await storedAnswer(path, 'ada');
      await wait(1200);
      expect((await get(path)).status).toBe(status);
      await wait(300);
      expect((await get(path, 'bob')).store).toBe('STALE');
    },
  );

  it('refreshes a stale page when middleware removes the X-ISR-Cache header', async () => {
    const first = await get('/quiet/a');
    await wait(1200);
    await get('/quiet/a');
    await expect
      .poll(async () => (await get('/quiet/a')).render, { timeout: 5000 })
      .not.toBe(first.render);
  });

  it('refreshes an old page in the background, without the headers of the visitor', async () => {
    const old = await storedAnswer('/late/a', 'ada');
    await wait(1200);
    const stale = await get('/late/a', 'bob');
    expect([stale.store, stale.render]).toEqual(['STALE', old.render]);
    expect(stale.headers.get('X-Before')).toBe('bob');
    await expect
      .poll(async () => (await get('/late/a', 'cleo')).render, { timeout: 5000 })
      .not.toBe(old.render);
    const next = await get('/late/a');
    expect(next.headers.get('X-Before')).toBe('nobody');
  });

  it.each(['/late/a-region', '/later/b-region'])(
    'refreshes %s with the headers of the visitor, which middleware removed',
    async (path) => {
      // workerd lets middleware change a request that Void's entry copied, here to delete a header.
      const init = { headers: { 'X-Region': 'eu', [VoidHeader.AccessName.name]: 'Eve' } };
      const old = await get(path, 'ada', init);
      expect(old.render).toBeTruthy();
      await wait(1200);
      await expect
        .poll(async () => (await get(path, 'bob', init)).store, { timeout: 5000 })
        .toBe('STALE');
      await expect
        .poll(async () => (await get(path, 'cleo', init)).render, { timeout: 5000 })
        .not.toBe(old.render);
    },
  );

  it('answers HEAD, Range and a visitor with a cookie as a rendered page', async () => {
    await storedAnswer('/named/b', 'ada');
    const head = await get('/named/b', 'bob', { method: 'HEAD' });
    expect([head.status, head.body, head.headers.get('X-Before')]).toEqual([200, '', 'bob']);
    const part = await get('/named/b', 'bob', { headers: { Range: 'bytes=0-3' } });
    expect([part.status, part.store]).toEqual([200, null]);
    const signedIn = await get('/named/b', 'bob', { headers: { Cookie: 'a=b' } });
    expect([signedIn.status, signedIn.store]).toEqual([200, null]);
  });

  it('sends a stored page only for the query that middleware picks', async () => {
    const tab = (path: string) => get(path, undefined, { headers: { 'X-Change': '?tab=2' } });
    const stored = await storedAnswer('/asked/plain-first');
    expect(stored.body).toContain('saw .');
    const other = await tab('/asked/plain-first');
    expect([other.store, other.body]).toEqual([null, expect.stringContaining('saw tab.')]);
    expect((await get('/asked/plain-first')).render).toBe(stored.render);

    await tab('/asked/tab-first');
    await expect
      .poll(async () => (await tab('/asked/tab-first')).store, { timeout: 5000 })
      .toBe('HIT');
    const plain = await get('/asked/tab-first');
    expect([plain.store, plain.body]).toEqual([null, expect.stringContaining('saw .')]);
  });

  describe.each([
    ['/to-asked', 'in place'],
    ['/to-route-asked', 'in place'],
    ['/asked', 'copy'],
  ])('a request that middleware changes, at %s, %s', (folder, how) => {
    it.each(requestChanges)(
      'gets and stores no page of another request: $change',
      async ({ change, sees, headers }) => {
        const path = `${folder}/${encodeURIComponent(`${how} ${change}`)}`;
        const visit = () =>
          get(path, undefined, {
            headers: {
              ...headers,
              'X-Change': change,
              'X-How': how,
            },
          });
        const asHtml = !sees.includes('X-VoidPages');
        const expectOwn = ({ store, body, headers: sent }: StoredPageAnswer) => {
          expect(store).toBeNull();
          expect(body).toContain(`saw ${sees}.`);
          if (!folder.includes('route')) {
            expect(sent.get('Content-Type')).toContain(asHtml ? 'text/html' : 'application/json');
          }
        };
        expectOwn(await visit());
        expectOwn(await visit());
        const stored = await storedAnswer(path);
        expect(stored.body).toContain('saw .');
        expect(stored.headers.get('Content-Type')).toContain('text/html');
        expectOwn(await visit());
        expect((await get(path)).render).toBe(stored.render);
      },
    );
  });

  it('takes no page from a visitor', async () => {
    const stored = await storedAnswer('/named/c', 'ada');
    const headers = {
      'Void-Stored-Page': JSON.stringify([['content-type', 'text/html']]),
      'Void-Page-Headers': '1',
      'Content-Type': 'text/html',
    };
    for (const path of ['/__void/stored-page/named/c', '/named/c']) {
      const { ask } = findServer();
      const forged = await ask(path, {
        method: 'POST',
        headers,
        redirect: 'manual',
        body: 'FORGED',
      });
      expect(await forged.text(), path).not.toContain('FORGED');
      expect(forged.status, path).toBeGreaterThanOrEqual(400);
    }
    const asked = await get('/named/c', 'bob', { headers });
    expect(asked.render).toBe(stored.render);
    expect(asked.headers.has('Void-Page-Headers')).toBe(false);
  });
}
