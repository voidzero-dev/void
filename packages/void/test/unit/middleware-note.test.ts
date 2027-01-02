import { expect, it } from 'vite-plus/test';
import { describeMiddlewareStarts, listStoredRoutes } from '../../src/cli/middleware-note.ts';
import type { VoidConfig } from '../../src/config.ts';

type NoteOptions = Parameters<typeof describeMiddlewareStarts>[0];
type StoredScan = Parameters<typeof listStoredRoutes>[0];

const storedIn = (
  app: { pages?: Array<string>; routes?: Array<string> },
  revalidate: NonNullable<VoidConfig['routing']>['revalidate'] = 60,
) =>
  listStoredRoutes(
    {
      pages: { pages: app.pages?.map((pattern) => ({ pattern })) ?? [] },
      routes: app.routes?.map((pattern) => ({ pattern, methods: ['GET'] })) ?? [],
    } as StoredScan,
    { routing: { revalidate } },
  );
const note = (options: Partial<NoteOptions>) =>
  describeMiddlewareStarts({
    middleware: [{ file: 'middleware/01.logging.ts' }],
    builtFiles: ['/assets/a-1.js', '/assets/b-2.css'],
    buildFolder: '/assets/',
    stored: storedIn({ pages: ['/', '/blog/:slug', '/docs/:rest{.+}'] }),
    ...options,
  });

it('says how many files and pages start the app, and how to skip the files', () => {
  expect(note({})).toBe(
    [
      'middleware/01.logging.ts also runs for 2 built files and 3 stored pages, and each one starts the app.',
      "To skip the built files: export const paths = ['/**', '!/assets/**']",
    ].join('\n'),
  );
});

it('goes away once no middleware covers any', () => {
  const file = 'middleware/01.logging.ts';
  const paths = ['/**', '!/assets/**'];
  expect(note({ middleware: [{ file, paths }], stored: [] })).toBeUndefined();
  expect(note({ middleware: [{ file, paths }] })).toBe(
    `${file} also runs for 3 stored pages, and each one starts the app.`,
  );
  expect(note({ middleware: [{ file, paths: ['/account/**'] }] })).toBeUndefined();
  expect(note({ middleware: [] })).toBeUndefined();
});

it('counts each file once for several middleware files, and has a line for each', () => {
  expect(
    note({
      middleware: [
        { file: 'middleware/01.logging.ts' },
        { file: 'middleware/02.blog.ts', paths: ['/blog/**'] },
        { file: 'middleware/03.auth.ts', paths: ['/**', '!/login'] },
      ],
    }),
  ).toBe(
    [
      'middleware/01.logging.ts, middleware/02.blog.ts and middleware/03.auth.ts also run for 2 built files and 3 stored pages, and each one starts the app.',
      'To skip the built files:',
      "  middleware/01.logging.ts: export const paths = ['/**', '!/assets/**']",
      "  middleware/03.auth.ts: export const paths = ['/**', '!/login', '!/assets/**']",
    ].join('\n'),
  );
});

it('gives no advice for middleware about the folder itself, or without a folder', () => {
  const paths = ['/assets/**'];
  const middleware = [{ file: 'middleware/01.scripts.ts', paths }];
  expect(note({ middleware, builtFiles: ['/assets/a-1.js'] })).toBe(
    'middleware/01.scripts.ts also runs for 1 built file, and it starts the app.',
  );
  expect(note({ buildFolder: undefined, builtFiles: ['/a-1.js'], stored: [] })).toBe(
    'middleware/01.logging.ts also runs for 1 built file, and it starts the app.',
  );
});

it.each([
  // One path of the page, and a rule that stores only some of its paths.
  [{ pages: ['/catalog/:item'] }, ['/catalog/blue'], undefined, true],
  [{ pages: ['/catalog/:item'] }, ['/catalog/blue'], { '/catalog/blue': 0, '*': 60 }, false],
  [{ pages: ['/catalog/:item'] }, ['/catalog/blue'], { '/catalog/red': 60 }, false],
  [{ pages: ['/docs/:rest{.+}'] }, ['/docs/api/**'], { '/docs/api/v2/*': 60 }, true],
  [{ pages: ['/:lang/about'] }, ['/en/**'], undefined, true],
  // Only a longer path than the others have is this page's.
  [
    { routes: ['/:x'], pages: ['/:x/:y', '/:rest{.+}'] },
    ['/**', '!/:a', '!/:a/:b'],
    undefined,
    true,
  ],
  // Another page or route answers there.
  [{ pages: ['/catalog/blue', '/catalog/:item'] }, ['/catalog/blue'], { '*': 60 }, true],
  [{ routes: ['/api/:name'] }, ['/api/**'], undefined, false],
  [{ routes: ['/stamp/:id'] }, ['/stamp/**'], { '/stamp/*': 60 }, true],
  [{ routes: ['/feed.xml'] }, ['/**'], { '*': 60 }, false],
  [{ routes: ['/feed.xml'] }, ['/**'], { '/feed.xml': 60 }, true],
  [{ pages: ['/blog/:slug'] }, ['/**', '!/blog/**'], undefined, false],
  [{ pages: ['/blog/:slug'] }, ['/**', '!/blog/drafts'], undefined, true],
])('finds for %j whether %j covers what %j stores', (app, paths, revalidate, isCovered) => {
  const starts = note({
    middleware: [{ file: 'middleware/01.check.ts', paths }],
    builtFiles: [],
    stored: storedIn(app, revalidate),
  });
  expect(starts).toBe(
    isCovered
      ? `middleware/01.check.ts also runs for 1 stored ${'pages' in app ? 'page' : 'route'}, and it starts the app.`
      : undefined,
  );
});

it('knows at which URLs with an extension an answer is stored', () => {
  const [item, any] = storedIn({ pages: ['/blog/:slug', '/:rest{.+}'] });
  expect(['/blog/a', '/blog/a.txt'].map(item.isStored)).toEqual([true, true]);
  expect(['/docs/a/b', '/robots.txt'].map(any.isStored)).toEqual([true, false]);
});
