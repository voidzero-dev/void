import { matchPattern, middlewarePathMatcher } from '@void/edge';
import { describe, expect, it } from 'vite-plus/test';
import { planCloudflareFiles } from '../../src/cloudflare-files.ts';

const YEAR = 'public, max-age=31536000, immutable';
type PlanOptions = Parameters<typeof planCloudflareFiles>[0];

const plan = (options: Partial<PlanOptions>) =>
  planCloudflareFiles({ files: [], headerRules: [], middleware: [], appFirst: [], ...options });

const built = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    path: `/assets/chunk-${index}.js`,
    fingerprinted: true,
  }));

const publicFile = (path: string) => ({ path, fingerprinted: false });

const matchesRule = (rules: ReadonlyArray<string>, path: string) =>
  rules.some((rule) => matchPattern(rule, path));

describe('planCloudflareFiles', () => {
  it('needs two short lists for an app with many files and header rules', () => {
    expect(
      plan({
        files: [
          ...built(500),
          { path: '/icon.svg', fingerprinted: false },
          { path: '/account/welcome.txt', fingerprinted: false },
          { path: '/robots.txt', fingerprinted: false },
        ],
        headerRules: [
          { pattern: '/*', headers: [['X-Frame-Options', 'DENY']] },
          { pattern: '/icon.svg', headers: [['Cache-Control', 'public, max-age=60']] },
        ],
        middleware: [['/account/**']],
      }),
    ).toEqual({
      runWorkerFirst: [
        '/__void',
        '/__void/*',
        '/.vite/*',
        '/*%*',
        '//*',
        '/*//*',
        '/account',
        '/account/*',
      ],
      headers: `/*
  x-frame-options: DENY
/assets/*
  ! cache-control
  cache-control: ${YEAR}
/icon.svg
  ! cache-control
  cache-control: public, max-age=60
`,
    });
  });

  it('needs no headers without fingerprinted files or rules', () => {
    expect(plan({ files: [{ path: '/robots.txt', fingerprinted: false }] })).toEqual({
      runWorkerFirst: ['/__void', '/__void/*', '/.vite/*'],
      headers: '',
    });
  });

  it('sends every path to the app when middleware or a rule covers them all', () => {
    expect(plan({ middleware: [['/**']] }).runWorkerFirst).toEqual(['/**']);
    expect(plan({ appFirst: ['/*'] })).toEqual({ runWorkerFirst: ['/**'], headers: '' });
    expect(plan({ appFirst: ['/:page'] }).runWorkerFirst).toEqual(['/**']);
  });

  it.each([
    '/about',
    '/account/**',
    '/@me/**',
    '/a b/**',
    '/users/:id',
    '/users/:id/**',
    '/users/~[name]',
    '/files/*',
    '/docs/:path{.+}',
    '/',
  ])('sends the app every path that middleware for %s covers', (pattern) => {
    const { runWorkerFirst } = plan({ middleware: [[pattern]] });
    const covers = middlewarePathMatcher([pattern]);
    const paths =
      '/ /about /%61bout /account /account/x/y.txt /account%2Fx //account/x /%40me/x /@me /a%20b/c ' +
      '/users/1 /users/1/a /users/~ada /%75sers/~ada /files/ /files/a/b /docs/a /docs/a/b.png';
    expect(
      paths.split(' ').filter((path) => covers(path) && !matchesRule(runWorkerFirst, path)),
    ).toEqual([]);
    expect(paths.split(' ').some(covers)).toBe(true);
    expect(matchesRule(runWorkerFirst, '/robots.txt')).toBe(false);
  });

  it('names the files that a middleware with exclusions covers, and never the ones it leaves out', () => {
    const files = [
      { path: '/assets/app-1.js', fingerprinted: true },
      { path: '/robots.txt', fingerprinted: false },
      { path: '/docs/index.html', fingerprinted: false },
      { path: '/open/a.txt', fingerprinted: false },
    ];
    const { runWorkerFirst } = plan({
      files,
      middleware: [['/**', '!/assets/**', '!/open/**']],
    });
    const isAppFirst = (path: string) => matchesRule(runWorkerFirst, path);
    expect(['/robots.txt', '/docs', '/docs/', '/docs/index.html'].filter(isAppFirst)).toHaveLength(
      4,
    );
    // Cloudflare sends these. A missing one isn't in any list, so it starts the app.
    expect(['/assets/app-1.js', '/assets/gone.js', '/open/a.txt'].filter(isAppFirst)).toEqual([]);
    expect(['//robots.txt', '/%72obots.txt'].filter(isAppFirst)).toHaveLength(2);
  });

  it("names an app's own index.html without covering every path", () => {
    const files = [...built(9), ...['/index.html', '/robots.txt'].map(publicFile)];
    const { runWorkerFirst } = plan({ files, middleware: [['/**', '!/assets/**']] });
    expect(runWorkerFirst).toEqual(expect.arrayContaining(['/', '/index*', '/robots.txt']));
    expect(matchesRule(runWorkerFirst, '/assets/chunk-0.js')).toBe(false);
    // Too many files to name.
    const many = [...files, ...Array.from({ length: 100 }, (_, i) => publicFile(`/docs/${i}.txt`))];
    const folders = plan({ files: many, middleware: [['/**', '!/assets/**']] }).runWorkerFirst;
    expect(folders).toEqual(expect.arrayContaining(['/', '/index*', '/docs/*']));
    expect(matchesRule(folders, '/assets/chunk-0.js')).toBe(false);
  });

  it('covers a page beside a file that has its URL, however many files there are', () => {
    const files = ['/guide', '/guide.html'].map(publicFile);
    const middleware = [['/**', '!/open/**']];
    const many = [...files, ...Array.from({ length: 100 }, (_, i) => publicFile(`/docs/${i}.txt`))];
    for (const listed of [files, many]) {
      const { runWorkerFirst } = plan({ files: listed, middleware });
      expect(runWorkerFirst).not.toEqual(['/**']);
      expect(['/guide', '/guide.html'].filter((path) => matchesRule(runWorkerFirst, path))).toEqual(
        ['/guide', '/guide.html'],
      );
    }
    const headerRules = [
      { pattern: '/guide', headers: [['X-Rule', 'file']] as Array<[string, string]> },
      { pattern: '/guide.html', headers: [['X-Rule', 'page']] as Array<[string, string]> },
    ];
    expect(plan({ files, headerRules }).headers).toContain('/guide.html\n  x-rule: page');
  });

  it('names a file as a browser asks for it too, whose redirect would say that it exists', () => {
    const files = ['/@me/x.txt', '/a b.txt'].map(publicFile);
    const { runWorkerFirst } = plan({ files, middleware: [['/**', '!/open/**']] });
    expect(runWorkerFirst).toEqual(
      expect.arrayContaining(['/%40me/x.txt', '/@me/x.txt', '/a%20b.txt']),
    );
    // No browser sends a space.
    expect(runWorkerFirst).not.toContain('/a b.txt');
  });

  it.each([
    [['/**', '!/login'], ['/assets/*']],
    [['/**', '!/assets/open/**'], ['/assets/*']],
    [['/assets/admin/**', '!/assets/admin/open/**'], ['/assets/admin/*']],
    [['/**', '!/assets/**'], []],
    [['/**', '!/:folder/**'], []],
    [['/docs/**', '!/docs/open/**'], []],
    [['/a/**', '!/a/login'], []],
  ])('covers files of an earlier deploy with %j', (paths, rules) => {
    const { runWorkerFirst } = plan({ middleware: [paths], buildFolder: '/assets/' });
    expect(runWorkerFirst.filter((rule) => rule.startsWith('/assets'))).toEqual(rules);
  });

  it('leaves out rules that another one covers, which Cloudflare refuses', () => {
    expect(plan({ appFirst: ['/blog/:slug', '/blog/new', '/blogs'] }).runWorkerFirst).toEqual([
      '/__void',
      '/__void/*',
      '/.vite/*',
      '/blog/*',
      '/blogs',
    ]);
  });

  it('sends the app the files that a route or page has to let through', () => {
    const spellings = ['/__void', '/__void/*', '/.vite/*', '/*%*', '//*', '/*//*'];
    const routed = ['/favicon.ico', '/private/page.html', '/docs/index.html'];
    expect(plan({ routed }).runWorkerFirst).toEqual([
      ...spellings,
      '/favicon.ico',
      '/private/page*',
      '/docs*',
    ]);
    // Too many to name: their folder, unless that has the scripts.
    const many = (folder: string) => Array.from({ length: 98 }, (_, i) => `/${folder}/${i}.txt`);
    const buildFolder = '/assets/';
    expect(plan({ routed: ['/a.txt', ...many('private')], buildFolder }).runWorkerFirst).toEqual([
      ...spellings,
      '/a.txt',
      '/private/*',
    ]);
    expect(plan({ routed: many('assets'), buildFolder }).runWorkerFirst).toEqual(['/**']);
  });

  it('sends every path to the app, and says why, when 100 rules are too few', () => {
    const redirects = (count: number) => Array.from({ length: count }, (_, i) => `/old/${i}`);
    expect(plan({ appFirst: redirects(97) })).toMatchObject({ runWorkerFirst: { length: 100 } });
    expect(plan({ appFirst: redirects(98) })).toEqual({
      runWorkerFirst: ['/**'],
      headers: '',
      problem: expect.stringContaining('at most 100 paths that start the Worker'),
    });
    expect(plan({ appFirst: [`/${'a'.repeat(100)}`] }).runWorkerFirst).toEqual(['/**']);

    const rules = (count: number) => ({
      files: Array.from({ length: count }, (_, i) => ({ path: `/${i}.txt`, fingerprinted: false })),
      headerRules: Array.from({ length: count }, (_, i) => ({
        pattern: `/${i}.txt`,
        headers: [['X-File', String(i)] as [string, string]],
      })),
    });
    expect(plan(rules(100)).problem).toBeUndefined();
    expect(plan(rules(101))).toEqual({
      runWorkerFirst: ['/**'],
      headers: '',
      problem: expect.stringContaining('at most 100 header rules'),
    });
  });

  it('sends the app the files whose headers Cloudflare would leave out', () => {
    const plan = (headerRules: Array<{ pattern: string; headers: Array<[string, string]> }>) =>
      planCloudflareFiles({
        files: ['/long/a.txt', '/st*r/a.txt', '/b.txt'].map((path) => ({
          path,
          fingerprinted: false,
        })),
        headerRules,
        middleware: [],
        appFirst: [],
      });
    const policy = (length: number): [string, string] => ['X-Long', 'a'.repeat(length)];
    // The line has the name and two spaces too.
    const fits = plan([{ pattern: '/long/*', headers: [policy(1990)] }]);
    expect(fits.problem).toBeUndefined();
    expect(fits.headers).toContain('x-long');
    const long = plan([{ pattern: '/long/*', headers: [policy(1991)] }]);
    expect(long.runWorkerFirst).toContain('/long/a.txt');
    expect(long.runWorkerFirst).not.toContain('/**');
    expect(long.headers).not.toContain('x-long');
    expect(long.problem).toMatch(/^Cloudflare can't send \/long\/a\.txt with its headers/);
    const starred = plan([{ pattern: '/st*r/*', headers: [['X-Rule', '1']] }]);
    expect(starred.runWorkerFirst).toContain('/st*r/a.txt');
    expect(starred.problem).toContain('/st*r/a.txt');
  });

  it('names the built files that skip the redirect to HTTPS', () => {
    const files = [...built(2), { path: '/robots.txt', fingerprinted: false }];
    const httpFolder = '/assets/';
    expect(plan({ files, httpFolder }).runWorkerFirst).toEqual([
      '/**',
      '!/assets/chunk-0.js',
      '!/assets/chunk-1.js',
    ]);
    expect(plan({ files: built(150), httpFolder }).runWorkerFirst).toHaveLength(100);
    expect(plan({ files, httpFolder, middleware: [['/assets/**']] }).runWorkerFirst).toEqual([
      '/**',
    ]);
  });

  it('covers the redirect to a file that a rule names', () => {
    const rule = (pattern: string) => ({ pattern, headers: [['X-Rule', 'a'] as [string, string]] });
    const files = ['/docs/index.html', '/about.html'].map((path) => ({
      path,
      fingerprinted: false,
    }));
    const headerRules = ['/docs', '/about.html', '/gone', '/*.html'].map(rule);
    const { headers } = plan({ files, headerRules });
    const ruled = headers.split('\n').filter((line) => line.startsWith('/'));
    const matched = (path: string) => ruled.some((rule) => matchPattern(rule, path));
    // `/*.html` is about every name that ends so, also of a file that answers at another path.
    expect(
      ['/docs', '/docs/index.html', '/about.html', '/about/index.html'].filter(matched),
    ).toEqual(['/docs', '/docs/index.html', '/about.html', '/about/index.html']);
    expect(['/docs/', '/docs/index', '/about', '/about/', '/about/index'].filter(matched)).toEqual(
      [],
    );
  });

  it('needs no app for many pages with a rule that leaves out some of their redirects', () => {
    const headerRules = [
      { pattern: '/docs/:page', headers: [['X-Rule', 'a'] as [string, string]] },
    ];
    const files = Array.from({ length: 150 }, (_, i) => publicFile(`/docs/${i}.html`));
    expect(plan({ files, headerRules })).toMatchObject({
      headers: '/docs/*\n  x-rule: a\n',
      runWorkerFirst: expect.not.arrayContaining(['/**']),
    });
  });

  it('starts the app for the redirects that a list with exclusions covers', () => {
    const files = ['/about.html', '/robots.txt'].map(publicFile);
    const { runWorkerFirst } = plan({ files, middleware: [['/**', '!/about']] });
    const isAppFirst = (path: string) => matchesRule(runWorkerFirst, path);
    expect(['/about', '/about/', '/about.html', '/about/index.html'].filter(isAppFirst)).toEqual([
      '/about/',
      '/about.html',
      '/about/index.html',
    ]);
  });

  it.each([
    ['the root', '/', ['/hdocs', '/hdocs/index.html', '/plain.html', '/plain/']],
    ['a folder', '/assets/', ['/assets/hdocs', '/assets/plain.html']],
  ])('lets no browser keep a redirect to a page in %s', (_name, folder, redirects) => {
    const files = [
      ...built(10).map(({ path }) => ({
        path: path.replace('/assets/', folder),
        fingerprinted: true,
      })),
      ...['hdocs/index.html', 'plain.html'].map((name) => publicFile(folder + name)),
    ];
    const cacheControl = (headers: string, path: string) =>
      headers
        .split(/\n(?=\/)/)
        .filter((rule) => matchPattern(rule.split('\n')[0], path))
        .flatMap((rule) => /cache-control: (.*)/.exec(rule)?.[1] ?? [])
        .at(-1);
    const { headers } = plan({ files });
    expect(cacheControl(headers, `${folder}chunk-1.js`)).toBe(YEAR);
    for (const path of redirects) {
      expect(cacheControl(headers, path), path).not.toBe(YEAR);
    }
    // A rule of the app may say so.
    const headerRules = [
      { pattern: `${folder}plain.html`, headers: [['Cache-Control', YEAR] as [string, string]] },
    ];
    expect(cacheControl(plan({ files, headerRules }).headers, `${folder}plain.html`)).toBe(YEAR);
  });

  it('follows html_handling', () => {
    const headerRules = [{ pattern: '/about', headers: [['X-Rule', 'a'] as [string, string]] }];
    const files = [{ path: '/about.html', fingerprinted: false }];
    expect(plan({ files, headerRules }).headers).toBe('/about\n  x-rule: a\n');
    const page = [{ pattern: '/about/', headers: headerRules[0].headers }];
    expect(plan({ files, headerRules: page, htmlHandling: 'none' }).headers).toBe('');
    expect(plan({ files, headerRules: page, htmlHandling: 'force-trailing-slash' }).headers).toBe(
      '/about/\n  x-rule: a\n',
    );
    expect(plan({ files, headerRules, htmlHandling: 'none' }).headers).toBe('');
  });
});
