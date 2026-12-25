import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FINGERPRINTED_CACHE_CONTROL, findDeployFile, resolveDeployFiles } from '@void/edge';
import { describe, expect, it } from 'vite-plus/test';
import {
  createAppFileList,
  findPathConflict,
  findSkippedCheck,
  findBuildFolder,
  listPublicFiles,
} from '../../src/app-files.ts';
import type { AppFile, FileOwner } from '../../src/app-files.ts';
import { mergeRoutingRules } from '../../src/cli/headers.ts';
import { exportsHandlerMiddleware } from '../../src/shared/handler-middleware.ts';
import { analyzeModuleExports } from '../../src/shared/module-exports.ts';

const publicFile = (path: string): AppFile => ({
  path,
  source: `public${path}`,
  fingerprinted: false,
});
const builtFile = (path: string): AppFile => ({
  path,
  source: `dist/client${path}`,
  fingerprinted: true,
});
const owner = (pattern: string, source: string, guard?: string): FileOwner => ({
  pattern,
  source,
  answersGet: true,
  guard,
});

describe('resolveDeployFiles', () => {
  const cacheControl = (
    path: string,
    fingerprinted: boolean,
    ...rules: Array<[string, string]>
  ) => {
    const { files, policies } = resolveDeployFiles(
      [{ path, fingerprinted }],
      rules.map(([pattern, value]) => ({ pattern, headers: [['Cache-Control', value]] })),
    );
    return Object.fromEntries(policies[files[path]])['cache-control'];
  };

  it('takes the default from the fingerprint and lets the last matching rule replace it', () => {
    const script = '/assets/my file-abc.js';
    expect(cacheControl(script, true)).toBe(FINGERPRINTED_CACHE_CONTROL);
    expect(cacheControl('/icon.svg', false)).toBe('public, max-age=0, must-revalidate');
    expect(cacheControl(script, true, ['/*', 'no-cache'], ['/assets/*', 'no-store'])).toBe(
      'no-store',
    );
    expect(cacheControl(script, true, ['/*.html', 'no-store'])).toBe(FINGERPRINTED_CACHE_CONTROL);
  });

  it('reads a rule the same way for each spelling, and `:name` as one segment', () => {
    for (const pattern of ['/assets/my file-*', '/assets/my%20file-*', '/assets/:file']) {
      expect(cacheControl('/assets/my file-abc.js', true, [pattern, 'no-store']), pattern).toBe(
        'no-store',
      );
    }
    expect(cacheControl('/assets/a/b.js', true, ['/assets/:file', 'no-store'])).toBe(
      FINGERPRINTED_CACHE_CONTROL,
    );
  });

  it('matches HTML by the path it answers at', () => {
    expect(cacheControl('/terms.html', false, ['/terms', 'no-store'])).toBe('no-store');
    expect(cacheControl('/docs/index.html', false, ['/docs/', 'no-store'])).toBe('no-store');
    expect(cacheControl('/index.html', false, ['/', 'no-store'])).toBe('no-store');
  });

  it('keeps one policy for files with equal headers', () => {
    const { policies, files } = resolveDeployFiles(
      ['/a.txt', '/b.txt', '/c.js'].map((path) => ({ path, fingerprinted: path === '/c.js' })),
      [{ pattern: '/*', headers: [['X-Frame-Options', 'DENY']] }],
    );
    expect(policies).toHaveLength(2);
    expect(files['/a.txt']).toBe(files['/b.txt']);
  });
});

describe('findDeployFile', () => {
  const files = { '/about.html': 0, '/docs/index.html': 0, '/@me/a b.txt': 0, '/index.html': 0 };
  it.each([
    ['/', { name: '/index.html' }],
    ['/about', { name: '/about.html' }],
    ['/about.html', { redirect: '/about' }],
    ['/about/', { redirect: '/about' }],
    ['/docs', { redirect: '/docs/' }],
    ['/docs/', { name: '/docs/index.html' }],
    ['/docs/index', { redirect: '/docs/' }],
    ['/%40me/a%20b.txt', { name: '/@me/a b.txt' }],
    ['/@me/a%20b.txt', { redirect: '/%40me/a%20b.txt' }],
    // The file never answers at a path that middleware could read in another way.
    ['/%40me%2Fa%20b.txt', { redirect: '/%40me/a%20b.txt' }],
    ['//about', { redirect: '/about' }],
    ['/ABOUT', undefined],
    ['/%zz', undefined],
  ])('answers %s as Cloudflare does', (path, match) => {
    expect(findDeployFile(files, path)).toEqual(match);
  });
});

describe('createAppFileList', () => {
  const options = { owners: [], headerRules: [], revalidated: () => false };
  it.each([
    ['one folder', ['/js/a-1.js', '/js/lazy/b-2.js', '/fonts/c-3.woff2'], '/js/'],
    ['folders that share one', ['/static/js/a-1.js', '/static/chunks/b-2.js'], '/static/'],
    ['folders named after pages', ['/docs/a1.js', '/shell/b2.js'], undefined],
    ['the root', ['/a-1.js', '/js/b-2.js'], undefined],
    ['no script', ['/fonts/c-3.woff2'], undefined],
  ])('finds the folder of a build with scripts in %s', (_name, paths, folder) => {
    expect(findBuildFolder([...paths.map(builtFile), publicFile('/x/y.js')])).toBe(folder);
  });

  it("names the build's folder and the routes inside it", () => {
    const list = createAppFileList({
      ...options,
      files: [...['/js/a-1.js', '/fonts/c-3.woff2'].map(builtFile), publicFile('/js/stable.js')],
      buildFolder: '/js/',
      owners: [owner('/js/:name', 'pages/js/[name].tsx'), owner('/:slug', 'pages/[slug].tsx')],
      omitFingerprinted: true,
    });
    expect(list.buildFolder).toEqual({ path: '/js/', patterns: ['/js/:name'] });
    // A file with a stable name can't be taken for a fingerprinted one that the list leaves out.
    expect(Object.keys(list.files)).toEqual(['/fonts/c-3.woff2', '/js/stable.js']);
  });

  it('lists a fingerprinted file whose policy a rule removes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'void-app-files-'));
    try {
      await writeFile(join(dir, '_headers'), '/js/a-*\n  ! Cache-Control\n');
      const { revalidatedPatterns } = mergeRoutingRules({ dir, routing: undefined });
      expect(revalidatedPatterns).toEqual(['/js/a-*']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const list = createAppFileList({
      ...options,
      files: [builtFile('/js/a-1.js'), builtFile('/js/c-2.js')],
      buildFolder: '/js/',
      revalidated: (path) => path.startsWith('/js/a-'),
      omitFingerprinted: true,
    });
    expect(Object.keys(list.files)).toEqual(['/js/a-1.js']);
    const ruled = createAppFileList({
      ...options,
      files: [builtFile('/js/a-1.js'), builtFile('/js/c-2.js')],
      buildFolder: '/js/',
      headerRules: [{ pattern: '/js/a-*', headers: [['Cache-Control', 'no-store']] }],
      omitFingerprinted: true,
    });
    expect(Object.keys(ruled.files)).toEqual(['/js/a-1.js']);
    expect(list.policies).toEqual([[['cache-control', 'public, max-age=0, must-revalidate']]]);
  });
});

it('lists linked folders and dotfiles of public/', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'void-app-files-'));
  try {
    await mkdir(join(dir, 'public/.well-known'), { recursive: true });
    await mkdir(join(dir, 'shared'));
    await writeFile(join(dir, 'public/.well-known/a'), '');
    await writeFile(join(dir, 'shared/b.png'), '');
    await symlink(join(dir, 'shared'), join(dir, 'public/linked'), 'junction');
    expect(listPublicFiles(join(dir, 'public')).sort()).toEqual([
      '/.well-known/a',
      '/linked/b.png',
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('findPathConflict', () => {
  it('names a file and the route with its path', () => {
    expect(
      findPathConflict(
        [publicFile('/feed.xml')],
        [owner('/feed.xml', 'routes/feed.xml.ts'), owner('/:slug', 'pages/[slug].tsx')],
      ),
    ).toBe(`/feed.xml has two answers:
  public/feed.xml
  routes/feed.xml.ts

Files now answer before routes and pages. Remove or rename one of them.`);
  });

  it.each([
    ['/about.html', '/about'],
    ['/about.html', '/about/'],
    ['/docs/index.html', '/docs'],
    ['/index.html', '/'],
    ['/a b.txt', '/a b.txt'],
  ])('finds that %s and a page at %s answer one path', (path, pattern) => {
    const conflict = findPathConflict([publicFile(path)], [owner(pattern, 'pages/x.tsx')]);
    expect(conflict).toContain(`public${path}`);
    expect(conflict).toContain('pages/x.tsx');
  });

  it('leaves files beside parameters and other spellings alone', () => {
    const owners = [
      owner('/docs/:slug{.+}', 'pages/docs/[...slug].tsx'),
      owner('/~[name]', 'pages/~[name].tsx'),
      owner('/Icon.svg', 'pages/Icon.svg.tsx'),
    ];
    const files = ['/docs/logo.png', '/~ada', '/icon.svg'].map(publicFile);
    expect(findPathConflict(files, owners)).toBeUndefined();
  });
});

describe('findSkippedCheck', () => {
  it('names the file, the page with the check and the middleware path to use', () => {
    const guarded = owner(
      '/private/:name',
      'pages/private/[name].tsx',
      'pages/private/[name].server.ts',
    );
    expect(findSkippedCheck([publicFile('/private/report.pdf')], [guarded]))
      .toBe(`public/private/report.pdf would skip the sign-in check in pages/private/[name].server.ts

Files now answer before routes and pages. Move the check to middleware/:
  export const paths = ['/private/**']
or move the file out of public/.`);
    const root = owner('/:slug{.+}', 'pages/[...slug].tsx', 'pages/[...slug].server.ts');
    const files = ['/a.txt', '/b/c.html', '/d.txt'].map(publicFile);
    const message = findSkippedCheck(files, [root]);
    expect(message).toContain('public/a.txt and 2 more would skip');
    expect(message).toContain("paths = ['/**']");
  });

  it('asks only the route that answers the file today', () => {
    const guarded = owner('/:slug{.+}', 'pages/[...slug].tsx', 'pages/[...slug].server.ts');
    const files = [publicFile('/docs/a.png')];
    expect(findSkippedCheck(files, [owner('/docs/:name', 'pages/docs/[name].tsx'), guarded])).toBe(
      undefined,
    );
    const posts = { ...owner('/docs/:name', 'routes/docs/[name].ts'), answersGet: false };
    expect(findSkippedCheck(files, [posts, guarded])).toContain('[...slug].server.ts');
  });
});

describe('exportsHandlerMiddleware', () => {
  const H = `import { defineHandler } from 'void';\n`;
  it.each<[string, string, boolean]>([
    ['a check before the loader', `${H}export const loader = defineHandler(auth, () => 1);`, true],
    ['two checks', `${H}export const loader = defineHandler(a, b, () => 1);`, true],
    ['a list of checks', `${H}export const loader = defineHandler(...checks, () => 1);`, true],
    ['a type assertion', `${H}export const loader = defineHandler(a, () => 1) as never;`, true],
    [
      'an export list',
      `${H}const load = defineHandler(a, () => 1);\nexport { load as loader };`,
      true,
    ],
    [
      'another local name',
      `import { defineHandler as h } from 'void/handler';\nexport const loader = h(a, () => 1);`,
      true,
    ],
    ['no check', `${H}export const loader = defineHandler(() => 1);`, false],
    [
      'only the action',
      `${H}export const loader = () => 1;\nexport const action = defineHandler(a, () => 1);`,
      false,
    ],
    [
      'a validator',
      `${H}export const loader = defineHandler.withValidator({ query })(() => 1);`,
      false,
    ],
    [
      'another defineHandler',
      `import { defineHandler } from './own';\nexport const loader = defineHandler(a, b);`,
      false,
    ],
  ])('sees %s', (_name, source, guarded) => {
    expect(exportsHandlerMiddleware(analyzeModuleExports('page.server.ts', source), 'loader')).toBe(
      guarded,
    );
  });

  it('reads the default export of a route', () => {
    const source = `${H}export default defineHandler(a, () => 1);`;
    expect(exportsHandlerMiddleware(analyzeModuleExports('route.ts', source), 'default')).toBe(
      true,
    );
  });
});
