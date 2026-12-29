import { setTimeout } from 'node:timers/promises';
import { VoidHeader } from '@void/edge';
import { expect, it, vi } from 'vite-plus/test';
import type { FileRoutingApp, FileRoutingServer } from './file-routing.ts';

/**
 * How middleware gives the visitors of a page a policy with a nonce. One with `X-Embed` gets the page
 * without a policy, so its copy can be stored. `runs` is how often middleware runs for a visitor with
 * a policy once there is a copy.
 */
const kinds = {
  // Known before the page's step, so the copy isn't tried.
  csp: { runs: 1, code: "if (embed) c.set('csp', false); await next();" },
  // Turned off when the page is there. It has a nonce until then, so it has no copy.
  late: { runs: 1, code: "await next(); if (embed) c.set('csp', false);" },
  // Only the final response has the policy, or the type.
  typed: {
    runs: 2,
    code: "c.header('Content-Type', 'text/html'); if (embed) c.set('csp', false); await next();",
  },
  own: { runs: 2, code: "c.set('csp', false); await (embed ? next() : secure(c, next));" },
  header: {
    runs: 2,
    code: "c.set('csp', false); if (!embed) c.header('Content-Security-Policy', policy(c)); await next();",
  },
  back: {
    runs: 2,
    code: "const before = c.get('csp'); c.set('csp', false); await next(); if (!embed) c.set('csp', before);",
  },
  copy: {
    runs: 2,
    code: 'const page = await bare(c); return embed ? page : c.html(await page.text());',
  },
  clone: { runs: 2, code: 'const page = await bare(c); return embed ? page : page.clone();' },
  // Looks in the store twice, and sends the first page. Each rewrite to this path runs middleware too.
  twice: {
    runs: 4,
    code: `c.set('csp', false); if (embed || c.isRewritten()) { await next(); break; }
      const page = await c.rewrite(c.req.path); await bare(c); const sent = new Response(page.body, page);
      sent.headers.set('Content-Security-Policy', policy(c)); return sent;`,
  },
};
type Kind = keyof typeof kinds;
const names = Object.keys(kinds) as Array<Kind>;

/** Pages that are stored for a minute, or for a second. */
const ttls = { long: 60, short: 1 };

export const noncePagesApp: FileRoutingApp & { cloudflare: Record<string, unknown> } = {
  csp: true,
  files: {
    // Another run finds the header only in the request as it came. workerd refuses to change that, but
    // not a copy: Void's entry makes one to delete a header that only a platform can send, and the
    // app gets one with a stored page from a platform.
    'middleware/00.locale.ts': `import { defineMiddleware } from 'void';
export default defineMiddleware((c, next) => {
  if (c.isRewritten()) return next();
  const { raw } = c.req;
  if (!raw.headers.has('X-Locale') || raw.locale) return c.text('no locale', 400);
  raw.locale = raw.headers.get('X-Locale');
  try { raw.headers.delete('X-Locale'); } catch {}
  return next();
});
`,
    'middleware/01.runs.ts': `import { defineMiddleware } from 'void';
const runs = new Map();
export default defineMiddleware(async (c, next) => {
  if (c.req.path.startsWith('/bare/')) return next();
  const visit = c.req.header('X-Visit');
  runs.set(visit, (runs.get(visit) ?? 0) + 1);
  await next();
  c.header('X-Runs', String(runs.get(visit)));
});
`,
    'middleware/02.policy.ts': `import { defineMiddleware } from 'void';
import { NONCE, secureHeaders } from 'hono/secure-headers';
const secure = secureHeaders({ contentSecurityPolicy: { scriptSrc: [NONCE] } });
const policy = (c) => "script-src 'nonce-" + c.get('secureHeadersNonce') + "'";
const bare = (c) => c.rewrite('/bare/' + c.req.path.split('/').slice(2).join('/'));
export default defineMiddleware(async (c, next) => {
  const embed = c.req.header('X-Embed');
  switch (c.req.path.split('/')[1]) {
    case 'bare': c.set('csp', false); await next(); break;
    case 'page': {
      const isOwn = c.req.header('X-Own');
      if (embed || isOwn) c.set('csp', false);
      await (isOwn ? secure(c, next) : next());
      break;
    }
${names.map((kind) => `    case '${kind}': { ${kinds[kind].code} break; }`).join('\n')}
  }
});
`,
    // Middleware gives \`typed\` its type.
    ...Object.fromEntries(
      [...names, 'bare'].map((kind) => [
        `routes/${kind}/[ttl]/[id].ts`,
        `export const GET = (c) =>
  c.${kind === 'typed' ? 'body' : 'html'}('<script nonce="' + c.get('secureHeadersNonce') + '">1</script>');
`,
      ]),
    ),
    'pages/page/[ttl]/[id].tsx':
      'export default function Page({ id }) { return <main>render {id}</main>; }\n',
    'pages/page/[ttl]/[id].server.ts': `import { defineHandler } from 'void';
export const loader = defineHandler(() => ({ id: crypto.randomUUID() }));
`,
  },
  routing: {
    revalidate: Object.fromEntries(
      [...names, 'page'].flatMap((kind) =>
        Object.entries(ttls).map(([ttl, seconds]) => [`/${kind}/${ttl}/*`, seconds]),
      ),
    ),
  },
  cloudflare: { kv_namespaces: [{ binding: 'ISR_CACHE', id: 'b'.repeat(32) }] },
};

/**
 * No visitor gets a page whose nonce isn't the one in its policy, on every target with a store.
 * `staleAfterPolicy` is the store's answer once a visitor with a policy has asked for a stale page.
 * A Worker refreshes the page with that visitor's request, which gives it a nonce, so it goes. A
 * platform leaves it for a visitor without a policy.
 */
export function checkNoncePages(
  findServer: () => FileRoutingServer,
  staleAfterPolicy: 'MISS' | 'STALE' = 'MISS',
): void {
  let visits = 0;
  const visit = async (path: string, embed: boolean, headers: Record<string, string> = {}) => {
    const response = await findServer().ask(path, {
      redirect: 'manual',
      headers: {
        'X-Visit': String(++visits),
        'X-Locale': 'en',
        [VoidHeader.AccessName.name]: 'Eve',
        ...(embed && { 'X-Embed': '1' }),
        ...headers,
      },
    });
    const body = await response.text();
    const policy = response.headers.get('Content-Security-Policy');
    return {
      status: response.status,
      isHtml: response.headers.get('Content-Type')?.startsWith('text/html') === true,
      allowed: policy === null ? null : (/'nonce-([^']+)'/.exec(policy)?.[1] ?? 'none'),
      used: /<script[^>]* nonce="([^"]*)"/.exec(body)?.[1],
      runs: Number(response.headers.get('X-Runs')),
      store: response.headers.get('X-ISR-Cache'),
    };
  };

  it.each([...names, 'page' as const])('renders the page again for a policy: %s', async (kind) => {
    const path = `/${kind}/long/a`;
    const runs = kind === 'page' ? 1 : kinds[kind].runs;
    const isStored = kind !== 'late';
    expect(await visit(path, true)).toMatchObject({ status: 200, allowed: null, runs: 1 });
    const expectEmbed = () =>
      vi.waitFor(async () => {
        const answer = await visit(path, true);
        expect(answer).toMatchObject({ allowed: null, runs: 1, store: isStored ? 'HIT' : null });
      });
    await expectEmbed();
    for (let count = 0; count < 2; count++) {
      const { allowed, used, ...rest } = await visit(path, false);
      expect(rest).toEqual({ status: 200, isHtml: true, runs, store: null });
      expect(allowed).toBeTruthy();
      expect(used).toBe(allowed);
    }
    // The visitors with a policy leave the copy for the others.
    await expectEmbed();
  });

  it('keeps the data of a stored page for a response with a policy', async () => {
    const path = '/page/long/data';
    await vi.waitFor(async () => {
      expect(await visit(path, true)).toMatchObject({ allowed: null, store: 'HIT' });
    });
    const headers = { 'X-Own': '1', 'X-VoidPages': 'true', 'X-VoidPages-Version': '2' };
    const { allowed, ...rest } = await visit(path, false, headers);
    expect(allowed).toBeTruthy();
    expect(rest).toEqual({ status: 200, isHtml: false, runs: 1, store: 'HIT' });
  });

  // The page is rendered again for the policy, and that run's middleware deletes a header too. Without
  // the header, a refresh is refused, and the old page stays.
  it.each(['back', 'header'])(
    'refreshes a stale page with the request of a visitor with a policy: %s',
    async (kind) => {
      const path = `/${kind}/short/stale`;
      await vi.waitFor(async () => {
        expect(await visit(path, true)).toMatchObject({ status: 200, store: 'HIT' });
      });
      await setTimeout(1200);
      expect(await visit(path, false)).toMatchObject({ status: 200, runs: 2, store: null });
      await setTimeout(500);
      expect(await visit(path, true)).toMatchObject({ status: 200, store: staleAfterPolicy });
    },
  );

  it('sends no nonce twice in any order of visits', { timeout: 120_000 }, async () => {
    let state = 1530;
    const pick = <T>(from: ReadonlyArray<T>): T => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      return from[(state >>> 16) % from.length];
    };
    const wrong: Array<unknown> = [];
    const seen = new Set<string>();
    const stores: Record<string, number> = {};
    const open = async () => {
      const kind = pick([...names, 'page']);
      const path = `/${kind}/${pick(['short', 'short', 'long'])}/r${pick([1, 2])}`;
      const embed = pick([true, true, false]);
      const navigates = kind === 'page' && pick([true, false, false]);
      const answer = await visit(
        path,
        embed,
        navigates ? { 'X-VoidPages': 'true', 'X-VoidPages-Version': '2' } : {},
      );
      const { allowed, isHtml, status, store, used } = answer;
      stores[store ?? 'live'] = (stores[store ?? 'live'] ?? 0) + 1;
      if (navigates && !isHtml) {
        return;
      }
      const isRight = embed ? allowed === null : allowed === used && !seen.has(allowed ?? '');
      if (status !== 200 || !isRight) {
        wrong.push({ path, embed, ...answer });
      }
      if (allowed) {
        seen.add(allowed);
      }
    };
    for (let round = 0; round < 120; round++) {
      await Promise.all(Array.from({ length: pick([1, 1, 2, 6]) }, open));
      if (pick([0, 1, 2, 3]) === 0) {
        await setTimeout(pick([100, 400, 1200]));
      }
    }
    expect(wrong).toEqual([]);
    // Every state of the store came up.
    expect(Object.keys(stores).sort()).toEqual(['HIT', 'MISS', 'STALE', 'live']);
  });
}
