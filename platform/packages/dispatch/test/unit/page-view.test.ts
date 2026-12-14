import { describe, expect, it } from 'vite-plus/test';
import { classifyPageView, referrerHost, staticPageDataPath } from '../../src/page-view.ts';

const CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const HOST = 'shop.example.com';

function page(
  path = '/blog/hello',
  init: { method?: string; headers?: Record<string, string>; cf?: Record<string, unknown> } = {},
): Request {
  const request = new Request(`https://${HOST}${path}`, {
    method: init.method ?? 'GET',
    headers: { 'User-Agent': CHROME_UA, ...init.headers },
  });
  if (init.cf) {
    // Node's Request has no `cf`; the Workers runtime fills it at the edge.
    Object.defineProperty(request, 'cf', { value: init.cf });
  }
  return request;
}

function html(status = 200, headers: Record<string, string> = {}): Response {
  return new Response(status === 204 || status === 304 ? null : '<html></html>', {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', ...headers },
  });
}

function json(status = 200): Response {
  return new Response('{}', { status, headers: { 'Content-Type': 'application/json' } });
}

/** A Pages page-data answer, which the server marks with `X-Void-Pages`. */
function pageData(): Response {
  return new Response('{}', {
    headers: { 'Content-Type': 'application/json', 'X-Void-Pages': 'true' },
  });
}

const voidApp = { type: 'void' as const };
const opts = { previewRoute: false, host: HOST };

function classify(
  request: Request,
  response: Response,
  routing: { type?: 'void' | 'spa' | 'static' | 'framework'; privatePreview?: boolean } = voidApp,
  options = opts,
) {
  return classifyPageView(request, response, new URL(request.url).pathname, routing, options);
}

describe('classifyPageView', () => {
  it('counts a plain GET page load as a document view', () => {
    const view = classify(
      page('/blog/hello', {
        headers: { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate' },
        cf: { country: 'DE' },
      }),
      html(),
    );
    expect(view).toEqual({
      kind: 'document',
      path: '/blog/hello',
      host: HOST,
      referrerHost: '',
      country: 'DE',
      device: 'desktop',
      browser: 'Chrome',
      botLabel: '',
      botGroup: '',
    });
  });

  it.each(['HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS'])('ignores %s', (method) => {
    expect(classify(page('/', { method }), html())).toBeNull();
  });

  it.each([
    [200, true],
    [203, true],
    [204, false],
    [206, false],
    [301, false],
    [304, true],
    [404, false],
    [410, false],
    [500, false],
  ])('status %i counts: %s', (status, counted) => {
    const request = page('/', { headers: { Accept: 'text/html,application/xhtml+xml' } });
    expect(classify(request, html(status)) !== null).toBe(counted);
  });

  it('counts a 304 only when the browser asked for HTML', () => {
    const bare = new Response(null, { status: 304 });
    expect(classify(page('/', { headers: { Accept: 'text/html' } }), bare)?.kind).toBe('document');
    expect(classify(page('/', { headers: { Accept: 'application/json' } }), bare)).toBeNull();
    expect(classify(page('/'), new Response(null, { status: 304 }))).toBeNull();
  });

  it('needs an HTML response for a document view', () => {
    expect(classify(page('/data'), json())).toBeNull();
    expect(
      classify(page('/a.css'), new Response('', { headers: { 'Content-Type': 'text/css' } })),
    ).toBeNull();
  });

  it.each([
    [{}, true],
    [{ 'Sec-Fetch-Dest': 'document' }, true],
    [{ 'Sec-Fetch-Mode': 'navigate' }, true],
    [{ 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate' }, true],
    [{ 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Mode': 'navigate' }, false],
    [{ 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'cors' }, false],
    [{ 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'no-cors' }, false],
    [{ 'Sec-Fetch-Mode': 'cors' }, false],
  ])('Sec-Fetch headers %j count: %s', (headers, counted) => {
    expect(classify(page('/', { headers }), html()) !== null).toBe(counted);
  });

  it.each([
    ['Purpose', 'prefetch'],
    ['Purpose', ' Prefetch '],
    ['Sec-Purpose', 'prefetch'],
    ['Sec-Purpose', 'prefetch;prerender'],
    ['X-Moz', 'prefetch'],
    ['X-Purpose', 'preview'],
  ])('ignores a prefetch marked by %s: %s', (name, value) => {
    expect(classify(page('/', { headers: { [name]: value } }), html())).toBeNull();
  });

  it('counts a client navigation answered with page data as nav', () => {
    const request = page('/about', {
      headers: { 'X-Void-Pages': 'true', Accept: 'application/json' },
    });
    expect(classify(request, pageData())).toMatchObject({ kind: 'nav', path: '/about' });
  });

  it('counts a client navigation answered with a static HTML page as nav', () => {
    // The client reads the page data embedded in the HTML and makes no other request.
    const request = page('/about', {
      headers: { 'X-Void-Pages': 'true', Accept: 'application/json' },
    });
    expect(classify(request, html())).toMatchObject({ kind: 'nav', path: '/about' });
  });

  it('does not count a client navigation answered with the stale-build reload', () => {
    // The reload answer has no X-Void-Pages header and no HTML; the full page load
    // after it is the counted view.
    const request = page('/about', { headers: { 'X-Void-Pages': 'true' } });
    const reload = new Response(null, {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
    expect(classify(request, reload)).toBeNull();
    expect(classify(request, json())).toBeNull();
  });

  it('does not count a page-data file fetched after an HTML answer', () => {
    const request = page('/_void/pages/about.json', {
      headers: { 'X-Void-Pages-Followup': 'true', Accept: 'application/json' },
    });
    expect(classify(request, json())).toBeNull();
    expect(classify(request, json(), { type: 'static' })).toBeNull();
  });

  it('does not count a client navigation answered with a Pages redirect', () => {
    // fetchPages asks for redirects as a 200 and then fetches the target.
    const request = page('/dashboard', {
      headers: { 'X-Void-Pages': 'true', 'X-Void-Pages-Redirect': 'manual' },
    });
    const response = new Response(null, {
      status: 200,
      headers: { 'X-Void-Pages-Redirect': '302', Location: '/login' },
    });
    expect(classify(request, response)).toBeNull();
  });

  it('reads the Pages header names from before the x-void-* rename', () => {
    // Apps on older Void releases, and tabs opened before an app crossed the rename.
    const navigation = page('/about', {
      headers: { 'X-VoidPages': 'true', Accept: 'application/json' },
    });
    const answer = new Response('{}', {
      headers: { 'Content-Type': 'application/json', 'X-VoidPages': 'true' },
    });
    expect(classify(navigation, answer)).toMatchObject({ kind: 'nav', path: '/about' });
    // Neither a document view nor a nav: the client reloads and that load counts.
    expect(classify(navigation, json())).toBeNull();
    const redirected = new Response(null, {
      headers: { 'X-VoidPages-Redirect': '302', Location: '/login' },
    });
    expect(classify(navigation, redirected)).toBeNull();
    const followup = page('/_void/pages/about.json', {
      headers: { 'X-VoidPages-Followup': 'true', Accept: 'application/json' },
    });
    expect(classify(followup, json())).toBeNull();
  });

  it('does not count a dynamic X-Void-Pages prefetch', () => {
    const request = page('/about', {
      headers: { 'X-Void-Pages': 'true', Purpose: 'prefetch', Accept: 'application/json' },
    });
    expect(classify(request, json())).toBeNull();
  });

  it('does not count an X-Void-Pages request on a project that is not a Void app', () => {
    const request = page('/about', { headers: { 'X-Void-Pages': 'true' } });
    expect(classify(request, json(), { type: 'framework' })).toBeNull();
    // An HTML answer is still not a document load: the browser asked for data.
    expect(classify(request, html(), { type: 'framework' })).toBeNull();
  });

  it('counts a static page-data file as a nav under the page path', () => {
    const view = classify(page('/_void/pages/blog/hello.json'), json());
    expect(view).toMatchObject({ kind: 'nav', path: '/blog/hello' });
  });

  it('does not count the HTML a fallback serves for a missing page-data file', () => {
    // The client rejects the HTML and then requests the page with X-Void-Pages,
    // which is the counted view.
    const request = page('/_void/pages/blog/missing.json', {
      headers: { Accept: 'application/json' },
    });
    expect(classify(request, html())).toBeNull();
    expect(classify(request, html(), { type: 'static' })).toBeNull();
    // A revalidated real file carries no Content-Type and is still a view.
    expect(classify(request, new Response(null, { status: 304 }))).toMatchObject({
      kind: 'nav',
      path: '/blog/missing',
    });
  });

  it.each([
    ['/_void/pages/index.json', '/'],
    ['/_void/pages/docs/index.json', '/docs/'],
    ['/_void/pages/docs/guide/index.json', '/docs/guide/'],
    ['/_void/pages/docs.json', '/docs'],
  ])('maps %s to %s', (pathname, expected) => {
    expect(staticPageDataPath(pathname)).toBe(expected);
  });

  it.each([
    '/_void/pages/',
    '/_void/pages/.json',
    '/_void/pagesx/a.json',
    '/_void/pages/a.js',
    '/a.json',
  ])('does not treat %s as a page-data file', (pathname) => {
    expect(staticPageDataPath(pathname)).toBeNull();
  });

  it('counts static page data of an output: "static" app deployed as static', () => {
    const request = page('/_void/pages/about.json', {
      headers: { 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'cors' },
    });
    expect(classify(request, json(), { type: 'static' })).toMatchObject({
      kind: 'nav',
      path: '/about',
    });
  });

  it('counts the X-Void-Pages request a static deploy answers with HTML', () => {
    // A follow-up page-data fetch carries X-Void-Pages-Followup and is not counted.
    const request = page('/about', { headers: { 'X-Void-Pages': 'true' } });
    expect(classify(request, html(), { type: 'static' })).toMatchObject({
      kind: 'nav',
      path: '/about',
    });
  });

  it('does not count /_void/pages/*.json on SPA or framework projects', () => {
    expect(classify(page('/_void/pages/about.json'), json(), { type: 'spa' })).toBeNull();
    expect(classify(page('/_void/pages/about.json'), json(), { type: 'framework' })).toBeNull();
  });

  it('does not count a static page-data prefetch', () => {
    const request = page('/_void/pages/about.json', { headers: { Purpose: 'prefetch' } });
    expect(classify(request, json())).toBeNull();
  });

  it('does not count private or preview deployments', () => {
    expect(classify(page('/'), html(), { type: 'void', privatePreview: true })).toBeNull();
    expect(classify(page('/'), html(), voidApp, { previewRoute: true, host: HOST })).toBeNull();
  });

  it('drops uptime monitors but keeps other bots', () => {
    const monitor = page('/', {
      headers: {
        'User-Agent': 'Mozilla/5.0+(compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)',
      },
    });
    expect(classify(monitor, html())).toBeNull();

    const gpt = page('/', {
      headers: {
        'User-Agent':
          'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.1; +https://openai.com/gptbot',
      },
    });
    expect(classify(gpt, html())).toMatchObject({
      kind: 'document',
      device: 'bot',
      botLabel: 'GPTBot',
      botGroup: 'ai',
    });
  });

  it('uses client hints for mobile and Brave', () => {
    const view = classify(
      page('/', {
        headers: {
          'Sec-CH-UA-Mobile': '?1',
          'Sec-CH-UA': '"Brave";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
        },
      }),
      html(),
    );
    expect(view).toMatchObject({ device: 'mobile', browser: 'Brave' });
  });

  it('keeps the referrer host of an external page', () => {
    const view = classify(
      page('/', { headers: { Referer: 'https://news.ycombinator.com/item?id=1' } }),
      html(),
    );
    expect(view?.referrerHost).toBe('news.ycombinator.com');
  });

  it('records an empty country when Cloudflare gave none', () => {
    expect(classify(page('/'), html())?.country).toBe('');
  });
});

describe('referrerHost', () => {
  it.each([
    [null, ''],
    ['', ''],
    ['not a url', ''],
    ['https://news.ycombinator.com/item?id=1', 'news.ycombinator.com'],
    ['http://Example.ORG:8080/a', 'example.org'],
    ['https://www.google.com/', 'google.com'],
    ['android-app://com.google.android.gm/', 'com.google.android.gm'],
    ['ftp://files.example.org/', ''],
    ['javascript:alert(1)', ''],
    ['data:text/html,hi', ''],
    [`https://${HOST}/other`, ''],
    [`https://www.${HOST}/other`, ''],
    ['https://other.example.com/', 'other.example.com'],
  ])('%s gives %j', (referrer, expected) => {
    expect(referrerHost(referrer, HOST)).toBe(expected);
  });

  it('treats a www. request host and the bare referrer as the same site', () => {
    expect(referrerHost('https://example.com/', 'www.example.com')).toBe('');
  });
});
