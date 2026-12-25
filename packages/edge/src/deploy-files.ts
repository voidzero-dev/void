import type { AssetConfig, HeaderRule } from '@void/deploy-core';
import { matchPattern } from './pattern.ts';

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

/** The headers that rules give a path, by lower-case name. The last matching rule wins for each. */
export function resolveHeaderRules(
  rules: ReadonlyArray<HeaderRule>,
  pathname: string,
): Map<string, [name: string, value: string]> {
  const path = decodeFilePath(pathname);
  const headers = new Map<string, [string, string]>();
  for (const rule of rules) {
    if (matchPattern(decodeFilePath(rule.pattern), path)) {
      for (const [name, value] of rule.headers) {
        headers.set(name.toLowerCase(), [name, value]);
      }
    }
  }
  return headers;
}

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
  for (const { path, fingerprinted } of files) {
    const headers = new Map([
      ['cache-control', fingerprinted ? FINGERPRINTED_CACHE_CONTROL : PUBLIC_FILE_CACHE_CONTROL],
    ]);
    for (const [name, [, value]] of resolveHeaderRules(rules, answeredPath(path, htmlHandling))) {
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
 * Finds the file for a request's path as Cloudflare does with its default `html_handling`:
 * `about.html` answers at `/about` and `docs/index.html` at `/docs/`, and other spellings of them,
 * of encoded characters and of slashes redirect there.
 */
export function findDeployFile(
  files: DeployFileList['files'],
  pathname: string,
): DeployFileMatch | undefined {
  const path = decodeFilePath(pathname).replaceAll(/\/+/g, '/');
  const match = matchDeployFile(files, path, true);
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
  redirects: boolean,
): DeployFileMatch | undefined {
  const has = (name: string): boolean => Object.hasOwn(files, name);
  const redirect = (name: string, target: string): DeployFileMatch | undefined => {
    if (!redirects || !has(name) || has(target)) {
      return undefined;
    }
    const match = matchDeployFile(files, target, false);
    return match && 'name' in match && match.name === name ? { redirect: target } : undefined;
  };
  const listed = has(path) ? { name: path } : undefined;
  const directory = path.replace(/\/index(?:\.html)?$/, '');
  if (directory !== path) {
    const other =
      redirect(`${directory}/index.html`, `${directory}/`) ??
      redirect(`${directory}.html`, directory);
    return path.endsWith('.html') || !listed
      ? (other ?? listed ?? matchHtmlFile(has, path, redirect))
      : listed;
  }
  if (path.endsWith('/')) {
    const index = `${path}index.html`;
    return has(index) ? { name: index } : redirect(`${path.slice(0, -1)}.html`, path.slice(0, -1));
  }
  if (path.endsWith('.html')) {
    const page = path.slice(0, -'.html'.length);
    const other = redirect(path, page) ?? redirect(`${page}/index.html`, `${page}/`);
    if (other) {
      return other;
    }
  }
  return listed ?? matchHtmlFile(has, path, redirect);
}

/** The HTML file that a path without an extension names. */
function matchHtmlFile(
  has: (name: string) => boolean,
  path: string,
  redirect: (name: string, target: string) => DeployFileMatch | undefined,
): DeployFileMatch | undefined {
  return has(`${path}.html`)
    ? { name: `${path}.html` }
    : redirect(`${path}/index.html`, `${path}/`);
}
