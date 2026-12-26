import type { AssetConfig, HeaderRule } from '@void/deploy-core';
import { patternMatcher } from './pattern.ts';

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

/** A request's path as its file is named on disk, decoded one segment at a time as Cloudflare does. */
export function decodeFilePath(pathname: string): string {
  if (!pathname.includes('%')) {
    return pathname;
  }
  return pathname
    .split('/')
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join('/');
}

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
    matches: patternMatcher(decodeFilePath(pattern)),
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

/** The URL path a file answers at, which header rules match: `/about` for `about.html`. */
export function answeredPath(path: string, htmlHandling?: AssetConfig['html_handling']): string {
  return answeredName(path, htmlHandling).split('/').map(encodeURIComponent).join('/');
}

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
  files: Iterable<Readonly<{ path: string; fingerprinted: boolean }>>,
  rules: ReadonlyArray<HeaderRule>,
  htmlHandling?: AssetConfig['html_handling'],
): DeployFileList {
  const policies: Array<FilePolicy> = [];
  const positions = new Map<string, number>();
  const listed: Array<[string, number]> = [];
  const headersOf = headerRuleResolver(rules);
  for (const { path, fingerprinted } of files) {
    const headers = new Map([
      ['cache-control', fingerprinted ? FINGERPRINTED_CACHE_CONTROL : PUBLIC_FILE_CACHE_CONTROL],
    ]);
    for (const [name, [, value]] of headersOf(answeredPath(path, htmlHandling))) {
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
  const encoded = ('redirect' in match ? match.redirect : path)
    .split('/')
    .map(encodeURIComponent)
    .join('/');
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
