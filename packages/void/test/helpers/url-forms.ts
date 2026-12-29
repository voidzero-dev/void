/**
 * Every URL that leads to a file, with what each feature does there. The tables state the answers in
 * words of the guide, so they don't depend on the code that works them out for a build.
 */
import { page, REVALIDATE } from './file-routing.ts';
import type { FileRoutingApp, FileRoutingCase } from './file-routing.ts';

/** `cloudflare.assets.html_handling`. A build for a Void platform or Node.js has the first one. */
export const htmlModes = [
  'auto-trailing-slash',
  'force-trailing-slash',
  'drop-trailing-slash',
  'none',
] as const;
export type HtmlMode = (typeof htmlModes)[number];

/** A file in `public/`, with the URLs where middleware runs and where a header rule applies. */
type LinkedFile = Readonly<{ file: string; runs?: Array<string>; ruled?: Array<string> }>;

/** Where a file answers, and the other URLs that lead to it. */
function urlsOf(file: string, mode: HtmlMode): { answers: string; others: Array<string> } {
  if (!file.endsWith('.html')) {
    return { answers: file, others: [] };
  }
  const isFolder = file.endsWith('/index.html');
  const path = file.replace(isFolder ? '/index.html' : '.html', '');
  const urls = [path, `${path}/`, `${path}.html`, `${path}/index`, `${path}/index.html`];
  const answers = {
    'auto-trailing-slash': isFolder ? `${path}/` : path,
    'force-trailing-slash': `${path}/`,
    'drop-trailing-slash': path,
    none: file,
  }[mode];
  return { answers, others: urls.filter((url) => url !== answers) };
}

function casesOf(files: ReadonlyArray<LinkedFile>, mode: HtmlMode): Array<FileRoutingCase> {
  return files.flatMap(({ file, runs = [], ruled = [] }) => {
    const { answers, others } = urlsOf(file, mode);
    const features = (url: string) => ({
      ran: runs.includes(url) ? 'yes' : null,
      rule: ruled.includes(url) ? 'yes' : null,
    });
    return [
      { path: answers, status: 200, body: `file ${file}`, cache: REVALIDATE, ...features(answers) },
      ...others.map((url) => ({
        path: url,
        // Without the setting, no other URL leads to the file, so the page for every path answers.
        ...(mode === 'none'
          ? { status: 200, body: 'page any' }
          : { status: 307, location: answers }),
        ...features(url),
      })),
    ];
  });
}

const markPath = (paths: Array<string>): string => `import { defineMiddleware } from 'void';
export const paths = ${JSON.stringify(paths)};
export default defineMiddleware(async (c, next) => {
  await next();
  c.header('X-Ran', 'yes');
});
`;

const linkedApp = (
  middleware: Array<string>,
  files: ReadonlyArray<LinkedFile>,
  rules: Array<string> = [],
): FileRoutingApp => ({
  files: {
    'middleware/01.mark.ts': markPath(middleware),
    'pages/index.tsx': page('home'),
    'pages/[...slug].tsx': page('any'),
    ...Object.fromEntries(files.map(({ file }) => [`public${file}`, `file ${file}`])),
  },
  routing: { headers: Object.fromEntries(rules.map((rule) => [rule, ['X-Rule: yes']])) },
});

type LinkedTable = {
  app: (mode: HtmlMode) => FileRoutingApp;
  cases: (mode: HtmlMode) => Array<FileRoutingCase>;
};
const linkedTable = (app: FileRoutingApp, files: ReadonlyArray<LinkedFile>): LinkedTable => ({
  app: (mode) =>
    mode === 'auto-trailing-slash'
      ? app
      : { ...app, cloudflare: { assets: { html_handling: mode } } },
  cases: (mode) => casesOf(files, mode),
});

/** One path, a folder, a name and a pattern, in `paths` and in header rules. */
const named: Array<LinkedFile> = [
  { file: '/exact.html', runs: ['/exact'] },
  { file: '/exact-slash.html', runs: ['/exact-slash/'] },
  { file: '/exact-name.html', runs: ['/exact-name.html'] },
  { file: '/manual/index.html', runs: ['/manual/'] },
  { file: '/manual-bare/index.html', runs: ['/manual-bare'] },
  { file: '/area.html', runs: ['/area', '/area/', '/area/index', '/area/index.html'] },
  { file: '/zone/index.html', runs: ['/zone', '/zone/', '/zone/index', '/zone/index.html'] },
  {
    file: '/zone/sub.html',
    runs: ['', '/', '.html', '/index', '/index.html'].map((end) => `/zone/sub${end}`),
  },
  { file: '/one/file.html', runs: ['/one/file', '/one/file.html'] },
  { file: '/ruled.html', ruled: ['/ruled'] },
  { file: '/ruled-name.html', ruled: ['/ruled-name.html'] },
  { file: '/ruled-folder/index.html', ruled: ['/ruled-folder'] },
  { file: '/tree/index.html', ruled: ['/tree/', '/tree/index', '/tree/index.html'] },
  { file: '/sheets/a.html', ruled: ['/sheets/a.html', '/sheets/a/index.html'] },
  // The rules name each file, so a rule for the folder would have too many URLs.
  { file: '/notes/a.html', ruled: ['/notes/a'] },
  ...['b', 'c', 'd'].map((name) => ({ file: `/notes/${name}.txt`, ruled: [`/notes/${name}.txt`] })),
];

export const namedUrls: LinkedTable = linkedTable(
  linkedApp(
    [
      '/exact',
      '/exact-slash/',
      '/exact-name.html',
      '/manual/',
      '/manual-bare',
      '/area/**',
      '/zone/**',
      '/one/:name',
    ],
    named,
    [
      '/ruled',
      '/ruled-name.html',
      '/ruled-folder',
      '/tree/*',
      '/sheets/*.html',
      '/notes/a',
      '/notes/b.txt',
      '/notes/c.txt',
      '/notes/d.txt',
    ],
  ),
  named,
);

/** Files beside pages and routes. Only the names that lead to the page's own path are a conflict. */
export const besidePages: FileRoutingApp = {
  files: {
    'pages/index.tsx': page('home'),
    'pages/about.tsx': page('about'),
    'pages/docs.tsx': page('docs'),
    'pages/shop/index.tsx': page('shop'),
    'pages/plain.tsx': page('plain'),
    'routes/feed.ts': `export const GET = (c) => c.text('feed');\n`,
    'public/about.html': 'file about',
    'public/docs/index.html': 'file docs',
    'public/shop.html': 'file shop',
    'public/feed.html': 'file feed',
    'public/plain': 'file plain',
  },
  routing: {},
};
/** The paths with two answers. Without the setting for HTML, each file only has its own name. */
export const conflictsIn = (mode: HtmlMode): Array<string> =>
  mode === 'none' ? ['/plain'] : ['/about', '/docs', '/feed', '/plain', '/shop'];

/** Middleware for every path but some of the URLs of a file. */
const leftOut: Array<LinkedFile> = [
  { file: '/open.html', runs: ['/open/', '/open.html', '/open/index', '/open/index.html'] },
  {
    file: '/open-name.html',
    runs: ['', '/', '/index', '/index.html'].map((end) => `/open-name${end}`),
  },
  {
    file: '/open-docs/index.html',
    runs: ['', '.html', '/index', '/index.html'].map((end) => `/open-docs${end}`),
  },
  { file: '/open-tree/index.html', runs: ['/open-tree.html'] },
  { file: '/open-tree/a.html' },
  {
    file: '/closed.html',
    runs: ['', '/', '.html', '/index', '/index.html'].map((end) => `/closed${end}`),
  },
];
export const leftOutUrls: LinkedTable = linkedTable(
  linkedApp(['/**', '!/open', '!/open-name.html', '!/open-docs/', '!/open-tree/**'], leftOut),
  leftOut,
);

/** A file named `about` takes the URL of `about.html`, which then answers at its own name. */
export const addedFiles: {
  app: FileRoutingApp;
  added: Record<string, string>;
  cases: Array<FileRoutingCase>;
} = {
  app: {
    files: {
      'pages/index.tsx': page('home'),
      'middleware/01.mark.ts': markPath(['/kept', '/about']),
      'public/about.html': 'file /about.html',
      'public/kept.html': 'file /kept.html',
    },
    routing: {
      headers: {
        '/about': ['X-Rule: bare', 'Cache-Control: public, max-age=60'],
        '/about.html': ['X-Rule: named'],
        '/kept': ['X-Rule: kept'],
      },
    },
  },
  added: { about: 'file /about' },
  cases: [
    {
      path: '/about',
      status: 200,
      body: 'file /about',
      rule: 'bare',
      cache: 'public, max-age=60',
      ran: 'yes',
    },
    {
      path: '/about.html',
      status: 200,
      body: 'file /about.html',
      rule: 'named',
      cache: REVALIDATE,
      ran: null,
    },
    {
      path: '/kept',
      status: 200,
      body: 'file /kept.html',
      rule: 'kept',
      cache: REVALIDATE,
      ran: 'yes',
    },
    { path: '/kept.html', status: 307, location: '/kept', rule: null, ran: null },
  ],
};
