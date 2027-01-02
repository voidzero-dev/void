import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FINGERPRINTED_CACHE_CONTROL, findDeployFile, resolveDeployFiles } from '@void/edge';
import { describe, expect, it } from 'vite-plus/test';
import {
  createAppFileList,
  findPathConflict,
  findUncheckedFiles,
  findBuildFolder,
  listPublicFiles,
} from '../../src/app-files.ts';
import type { AppFile, FileOwner } from '../../src/app-files.ts';
import { mergeRoutingRules } from '../../src/cli/headers.ts';
import { findOwnMiddleware } from '../../src/shared/handler-middleware.ts';
import type { OwnMiddleware } from '../../src/shared/handler-middleware.ts';
import { analyzeModuleExports } from '../../src/shared/module-exports.ts';

const publicFile = (path: string): AppFile => ({
  path,
  source: `public${path}`,
  fingerprinted: false,
  built: false,
});
const builtFile = (path: string): AppFile => ({
  path,
  source: `dist/client${path}`,
  fingerprinted: true,
  built: true,
});
/** A file that the bundler wrote with a name that never changes. */
const stableFile = (path: string): AppFile => ({ ...builtFile(path), fingerprinted: false });
const owner = (pattern: string, source: string): FileOwner => ({
  pattern,
  source,
  answersGet: true,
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
    const others = [publicFile('/x/y.js'), stableFile('/sw.js')];
    expect(findBuildFolder([...paths.map(builtFile), ...others])).toBe(folder);
  });

  it.each([
    ['assets', ['/assets/a.js', '/sw.js'], '/assets/'],
    ['static/js', ['/static/js/pages/a.js'], '/static/js/'],
    // Rollup's names put the scripts elsewhere.
    ['assets', ['/js/a.js', '/js/lazy/b.js'], '/js/'],
    ['assets', ['/a.js'], undefined],
    ['', ['/a.js'], undefined],
  ])('finds %j as the folder of scripts without a hash', (assetsDir, paths, folder) => {
    expect(findBuildFolder(paths.map(stableFile), assetsDir)).toBe(folder);
  });

  it("names the build's folder and both spellings of the routes inside it", () => {
    const list = createAppFileList({
      ...options,
      files: [...['/js/a-1.js', '/fonts/c-3.woff2'].map(builtFile), publicFile('/js/stable.js')],
      buildFolder: '/js/',
      owners: [
        owner('/js/docs/:name', 'pages/js/docs/[name].tsx'),
        owner('/:slug', 'pages/[slug].tsx'),
      ],
      omitFingerprinted: true,
    });
    expect(list.buildFolder).toEqual({
      path: '/js/',
      patterns: ['/js/docs/:name', '/js/docs/:name/'],
    });
    // A file with a stable name can't be taken for a fingerprinted one that the list leaves out.
    expect(Object.keys(list.files)).toEqual(['/fonts/c-3.woff2', '/js/stable.js']);
  });

  it('lists a fingerprinted file that a page in its folder matches', () => {
    const list = createAppFileList({
      ...options,
      files: ['/js/a-1.js', '/js/lazy/b-2.js'].map(builtFile),
      buildFolder: '/js/',
      owners: [owner('/js/:name', 'pages/js/[name].tsx')],
      omitFingerprinted: true,
    });
    expect(Object.keys(list.files)).toEqual(['/js/a-1.js']);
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

it('finds no conflict where html_handling keeps the names apart', () => {
  const files = [publicFile('/about.html')];
  const owners = [owner('/about', 'pages/about.tsx')];
  expect(findPathConflict(files, owners)).toContain('/about has two answers:');
  expect(findPathConflict(files, owners, 'none')).toBeUndefined();
});

describe('files that a route or page also matches', () => {
  const routedFiles = (paths: Array<string>, owners: Array<FileOwner>) =>
    createAppFileList({
      files: [...paths.map(publicFile), builtFile('/private/x-1.js')],
      buildFolder: undefined,
      owners,
      headerRules: [],
      revalidated: () => false,
      omitFingerprinted: true,
    }).routed;
  const checked = (pattern: string) => ({
    ...owner(pattern, 'x'),
    ownMiddleware: 'named' as const,
  });

  it('lists those whose route or page can have middleware', () => {
    const files = ['/private/a.txt', '/private/page.html', '/open/a.txt', '/icon.svg'];
    expect(routedFiles(files, [checked('/private/:name')])).toEqual([
      '/private/a.txt',
      '/private/page.html',
    ]);
    expect(routedFiles(files, [checked('/private/:name/')])).toHaveLength(2);
    // `/private/docs/` is this file's URL, and `/private/docs` leads there.
    expect(routedFiles(['/private/docs/index.html'], [checked('/private/:name')])).toHaveLength(1);
    expect(routedFiles(files, [checked('/:slug{.+}')])).toEqual(files);
    expect(routedFiles(files, [owner('/:slug{.+}', 'x')])).toBeUndefined();
  });

  it('lists the files of the build only for a route in their folder', () => {
    const files = [
      builtFile('/js/a-1.js'),
      stableFile('/js/b.js'),
      publicFile('/js/c.js'),
      builtFile('/fonts/d-2.woff2'),
    ];
    const routed = (pattern: string) =>
      createAppFileList({
        files,
        buildFolder: '/js/',
        owners: [checked(pattern)],
        headerRules: [],
        revalidated: () => false,
        omitFingerprinted: true,
      }).routed;
    expect(routed('/js/:name')).toEqual(['/js/a-1.js', '/js/b.js', '/js/c.js']);
    expect(routed('/:path{.+}')).toEqual(['/js/c.js']);
    expect(routed('/fonts/:name')).toBeUndefined();
  });

  it('names the routes whose check it cannot see, once each', () => {
    const files = ['/private/a.txt', '/private/b.txt', '/open/a.txt'].map(publicFile);
    const wrapped = {
      ...owner('/private/:name', 'routes/private/[name].ts'),
      ownMiddleware: 'unknown' as const,
    };
    expect(findUncheckedFiles(files, [wrapped, checked('/open/:name')], '/assets/')).toEqual([
      expect.stringMatching(
        /^public\/private\/a\.txt and 1 more are sent before the handler of routes\/private\/\[name\]\.ts/,
      ),
    ]);
    const outer = { ...wrapped, pattern: '/:path{.+}' };
    expect(findUncheckedFiles([builtFile('/private/x-1.js')], [outer], '/private/')).toEqual([]);
    expect(findUncheckedFiles([builtFile('/private/x-1.js')], [wrapped], '/private/')).toHaveLength(
      1,
    );
  });

  it('asks only the one that answers a GET there', () => {
    const page = checked('/:slug{.+}');
    expect(routedFiles(['/docs/a.png'], [owner('/docs/:name', 'x'), page])).toBeUndefined();
    const post = { ...owner('/docs/:name', 'x'), answersGet: false };
    expect(routedFiles(['/docs/a.png'], [post, page])).toEqual(['/docs/a.png']);
  });
});

describe('findOwnMiddleware', () => {
  const H = `import { defineHandler } from 'void';\n`;
  const own = `export const loader = defineHandler(auth, () => 1);`;
  it.each<[string, string, OwnMiddleware]>([
    ['middleware before the loader', `${H}${own}`, 'named'],
    ['a list of middleware', `${H}export const loader = defineHandler(...all, () => 1);`, 'named'],
    ['a type assertion', `${H}export const loader = defineHandler(a, () => 1) as never;`, 'named'],
    [
      'a namespace',
      `import * as v from 'void';\nexport const loader = v.defineHandler(a, b);`,
      'named',
    ],
    ['another file', `export { loader } from './shared';`, 'unknown'],
    ['every export of another file', `export * from './shared';`, 'unknown'],
    ['an import', `import { loader } from './shared';\nexport { loader };`, 'unknown'],
    [
      'a helper',
      `import { guard } from './guard';\nexport const loader = guard(() => 1);`,
      'unknown',
    ],
    ['a helper inside', `${H}export const loader = defineHandler(guard(() => 1));`, 'unknown'],
    [
      'an imported handler',
      `${H}import f from './f';\nexport const loader = defineHandler(f);`,
      'unknown',
    ],
    ['a function', `export async function loader() {}`, 'none'],
    ['a function by name', `function load() {}\nexport { load as loader };`, 'none'],
    ['a handler alone', `${H}export const loader = defineHandler(async () => 1);`, 'none'],
    [
      'a handler by name',
      `${H}const f = () => 1;\nexport const loader = defineHandler(f);`,
      'none',
    ],
    [
      'a validator',
      `${H}export const loader = defineHandler.withValidator({ q })(() => 1);`,
      'none',
    ],
    [
      'a wrapper in the file',
      `const withAuth = (h) => (c) => h(c);\nexport const loader = withAuth(() => 1);`,
      'unknown',
    ],
    [
      'a variable that gets another value',
      `${H}let load = () => 1;\nload = defineHandler(a, load);\nexport { load as loader };`,
      'unknown',
    ],
    ['only an action', `${H}export const action = defineHandler(a, () => 1);`, 'none'],
  ])('sees %s', (_name, source, expected) => {
    expect(findOwnMiddleware(analyzeModuleExports('page.server.ts', source), 'loader')).toBe(
      expected,
    );
  });
});
