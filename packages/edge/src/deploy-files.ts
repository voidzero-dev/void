import type { AssetConfig, HeaderRule } from '@void/deploy-core';
import { decodeFilePath, encodeFilePath } from './file-path.ts';
import { headerPatternMatcher } from './pattern.ts';

/** For a file whose name changes with its content. */
export const FINGERPRINTED_CACHE_CONTROL = 'public, max-age=31536000, immutable';
/** For every other file. */
export const PUBLIC_FILE_CACHE_CONTROL = 'public, max-age=0, must-revalidate';

/** The headers a file is sent with: names in lower case and in order, so equal policies have equal JSON. */
export type FilePolicy = ReadonlyArray<readonly [name: string, value: string]>;

/** What a deploy serves as a file, with the headers of each. Header rules are already applied. */
export type DeployFileList = Readonly<{
  policies: ReadonlyArray<FilePolicy>;
  /** Decoded path, as on disk, to an index into `policies`. */
  files: Readonly<Record<string, number>>;
}>;

/** Whether a path is for something inside a folder such as `/assets/`, and not for the folder. */
export function isInFolder(path: string, folder: string): boolean {
  return path.startsWith(folder) && path !== folder;
}

type RuleHeaders = Map<string, [name: string, value: string]>;

/** Reads header rules once, for many paths. See `resolveHeaderRules()`. */
export function headerRuleResolver(
  rules: ReadonlyArray<HeaderRule>,
): (pathname: string) => RuleHeaders {
  const matchers = rules.map(({ pattern, headers }) => ({
    headers,
    matches: headerPatternMatcher(pattern),
  }));
  return (pathname) => {
    const path = decodeFilePath(pathname);
    const resolved: RuleHeaders = new Map();
    for (const { headers, matches } of matchers) {
      if (matches(path)) {
        for (const [name, value] of headers) {
          resolved.set(name.toLowerCase(), [name, value]);
        }
      }
    }
    return resolved;
  };
}

/** The headers that rules give a path, by lower-case name. The last matching rule wins for each. */
export const resolveHeaderRules = (
  rules: ReadonlyArray<HeaderRule>,
  pathname: string,
): RuleHeaders => headerRuleResolver(rules)(pathname);

/**
 * Finds the URL path of each of a deploy's files, which header rules match: `/about` for
 * `about.html`. When another file has that path, such as one named `about`, a page has its own name.
 */
export function deployFileUrls(
  paths: Iterable<string>,
  htmlHandling?: AssetConfig['html_handling'],
): (path: string) => string {
  const files = Object.fromEntries([...paths].map((path) => [path, 0]));
  return (path) => {
    const url = encodeFilePath(answeredName(path, htmlHandling));
    const match = findDeployFile(files, url, htmlHandling);
    return match && 'name' in match && match.name !== path ? encodeFilePath(path) : url;
  };
}

/**
 * Finds the other URLs of each of a deploy's files, which redirect to the one that it answers at:
 * `/about/`, `/about.html`, `/about/index` and `/about/index.html` for `about.html`. Middleware and
 * header rules can name any of them.
 */
export function deployFileRedirects(
  paths: Iterable<string>,
  htmlHandling?: AssetConfig['html_handling'],
): (path: string) => Array<string> {
  const files = Object.fromEntries([...paths].map((path) => [path, 0]));
  const urlOf = deployFileUrls(Object.keys(files), htmlHandling);
  return (path) => {
    if (htmlHandling === 'none' || !path.endsWith('.html')) {
      return [];
    }
    const url = urlOf(path);
    const page = path.slice(0, -'.html'.length);
    const names = new Set(
      [page, page.replace(/\/index$/, '')].flatMap((name) =>
        ['', '/', '.html', '/index', '/index.html'].map((end) => name + end),
      ),
    );
    return [...names].flatMap((name) => {
      const asked = encodeFilePath(name);
      const match = name.startsWith('/') && findDeployFile(files, asked, htmlHandling);
      return match && 'redirect' in match && match.redirect === url ? [asked] : [];
    });
  };
}

/** Where an HTML file that a rule names answers, which is the path that header rules are for. */
export function namedFileUrl(
  pathname: string,
  htmlHandling?: AssetConfig['html_handling'],
): string {
  const file = decodeFilePath(pathname);
  return deployFileUrls([file], htmlHandling)(file);
}

/**
 * Whether a URL has the whole path of the file that it leads to, and so the file's fingerprint. After a
 * rewrite, `/app/assets/one-1a2b.js` still has it and `/latest.js` doesn't.
 */
export const hasFilePath = (pathname: string, file: string): boolean =>
  decodeFilePath(pathname).endsWith(file);

function answeredName(path: string, htmlHandling: AssetConfig['html_handling']): string {
  if (htmlHandling === 'none' || !path.endsWith('.html')) {
    return path;
  }
  const page = path.slice(0, -'.html'.length);
  if (page === '/index' || (page.endsWith('/index') && htmlHandling !== 'drop-trailing-slash')) {
    return page.slice(0, -'index'.length);
  }
  if (htmlHandling === 'force-trailing-slash') {
    return `${page}/`;
  }
  return htmlHandling === 'drop-trailing-slash' ? page.replace(/\/index$/, '') : page;
}

/**
 * Lists files with their final headers. A fingerprint only picks the default, so a rule can change
 * how long a file is cached without changing what the file is.
 */
export function resolveDeployFiles(
  files: ReadonlyArray<Readonly<{ path: string; fingerprinted: boolean }>>,
  rules: ReadonlyArray<HeaderRule>,
  htmlHandling?: AssetConfig['html_handling'],
): DeployFileList {
  const policies: Array<FilePolicy> = [];
  const positions = new Map<string, number>();
  const listed: Array<[string, number]> = [];
  const headersOf = headerRuleResolver(rules);
  const urlOf = deployFileUrls(
    files.map(({ path }) => path),
    htmlHandling,
  );
  for (const { path, fingerprinted } of files) {
    const headers = new Map([
      ['cache-control', fingerprinted ? FINGERPRINTED_CACHE_CONTROL : PUBLIC_FILE_CACHE_CONTROL],
    ]);
    for (const [name, [, value]] of headersOf(urlOf(path))) {
      headers.set(name, value);
    }
    const policy = [...headers].sort(([a], [b]) => (a < b ? -1 : 1));
    const key = JSON.stringify(policy);
    let position = positions.get(key);
    if (position === undefined) {
      position = policies.push(policy) - 1;
      positions.set(key, position);
    }
    listed.push([path, position]);
  }
  return { policies, files: Object.fromEntries(listed) };
}

/** What a path asks for: a listed file, or the path that file really has. */
export type DeployFileMatch = Readonly<{ name: string } | { redirect: string }>;

/**
 * Finds the file for a request's path as Cloudflare does: by default `about.html` answers at `/about`
 * and `docs/index.html` at `/docs/`. Other spellings of them, of encoded characters and of slashes
 * redirect there.
 */
export function findDeployFile(
  files: DeployFileList['files'],
  pathname: string,
  htmlHandling?: AssetConfig['html_handling'],
): DeployFileMatch | undefined {
  const path = decodeFilePath(pathname).replaceAll(/\/+/g, '/');
  const match = matchDeployFile(files, path, htmlHandling, true);
  if (match === undefined) {
    return undefined;
  }
  const encoded = encodeFilePath('redirect' in match ? match.redirect : path);
  return 'redirect' in match || encoded !== pathname ? { redirect: encoded } : match;
}

function matchDeployFile(
  files: DeployFileList['files'],
  path: string,
  htmlHandling: AssetConfig['html_handling'],
  redirects: boolean,
): DeployFileMatch | undefined {
  const has = (name: string): boolean => Object.hasOwn(files, name);
  const listed = has(path) ? { name: path } : undefined;
  // A page's own name redirects, so only then does an exact name come last.
  if (htmlHandling === 'none' || (listed && !path.endsWith('.html'))) {
    return listed;
  }
  const matchHtml = (name: string): DeployFileMatch | undefined => {
    const answered = answeredName(name, htmlHandling);
    if (!has(name) || answered === path) {
      return has(name) ? { name } : undefined;
    }
    if (!redirects || has(answered)) {
      return undefined;
    }
    const match = matchDeployFile(files, answered, htmlHandling, false);
    return match && 'name' in match && match.name === name ? { redirect: answered } : undefined;
  };
  const directory = path.replace(/\/(?:index(?:\.html)?)?$/, '');
  const page = path.replace(/\.html$/, '');
  const isFolder = directory !== path;
  return (
    (isFolder
      ? (matchHtml(`${directory}/index.html`) ?? matchHtml(`${directory}.html`))
      : (matchHtml(`${page}.html`) ?? matchHtml(`${page}/index.html`))) ??
    listed ??
    // A file can be named `a.html.html`.
    matchHtml(`${path}.html`) ??
    matchHtml(`${path}/index.html`)
  );
}
