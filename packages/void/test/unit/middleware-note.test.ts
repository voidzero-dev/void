import { expect, it } from 'vite-plus/test';
import { describeMiddlewareStarts } from '../../src/cli/middleware-note.ts';

type NoteOptions = Parameters<typeof describeMiddlewareStarts>[0];
const note = (options: Partial<NoteOptions>) =>
  describeMiddlewareStarts({
    middleware: [{ file: 'middleware/01.logging.ts' }],
    builtFiles: ['/assets/a-1.js', '/assets/b-2.css'],
    buildFolder: '/assets/',
    storedPages: ['/', '/blog/:slug', '/docs/:rest{.+}'],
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
  expect(note({ middleware: [{ file, paths }], storedPages: [] })).toBeUndefined();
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
  expect(note({ buildFolder: undefined, builtFiles: ['/a-1.js'], storedPages: [] })).toBe(
    'middleware/01.logging.ts also runs for 1 built file, and it starts the app.',
  );
});
