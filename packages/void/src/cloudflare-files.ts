import {
  anyMiddlewareMatcher,
  decodeFilePath,
  deployFileUrls,
  encodeFilePath,
  findDeployFile,
  matchPattern,
  middlewarePathMatcher,
  PUBLIC_FILE_CACHE_CONTROL,
  resolveDeployFiles,
} from '@void/edge';
import type {
  AssetConfig,
  DeployFileList,
  FilePolicy,
  HeaderRule,
  MiddlewarePathList,
} from '@void/edge';

/**
 * Cloudflare can't read the app's file list. A build turns it into the two short lists Cloudflare
 * can read: a `_headers` file with the headers of each file, and `run_worker_first` with the paths
 * that the app has to see before their file.
 */

/** Cloudflare accepts at most 100 rules in either list. */
const MAX_RULES = 100;
/** The longest rule that `run_worker_first` accepts. */
const MAX_WORKER_RULE_LENGTH = 100;
/** Cloudflare ignores a longer line of `_headers`, and says so only in its own log. */
const MAX_HEADER_LINE_LENGTH = 2000;

/** Whether Cloudflare accepts these `run_worker_first` rules. It refuses to start with others. */
export const fitsRunWorkerFirst = (rules: ReadonlyArray<string>): boolean =>
  rules.length <= MAX_RULES && rules.every((rule) => rule.length <= MAX_WORKER_RULE_LENGTH);

/** Void's own endpoints, and the build's records, which aren't for visitors. */
const INTERNAL_PATHS = ['/__void', '/__void/*', '/.vite/*'];

/**
 * A path with an encoded character. Cloudflare compares rules with the URL as it was sent, so without
 * this a request for `/%61ccount/report.pdf` would learn from Cloudflare whether the file exists,
 * before middleware for `/account/**` could refuse it.
 */
const ENCODED_PATHS = '/*%*';
/** The same for a path with a doubled slash, which Cloudflare would redirect to the file. */
const DOUBLED_SLASHES = ['//*', '/*//*'];

/** The rules for the paths that a pattern can match. Matching too much only runs the app. */
function appFirstRules(pattern: string): Array<string> {
  const folder = pattern.endsWith('/**') ? pattern.slice(0, -3) : undefined;
  const path = folder ?? pattern;
  const parameter = path.search(/[*:[]/);
  const text = parameter === -1 ? path : path.slice(0, parameter);
  return [text, new URL(text, 'https://void.invalid').pathname].flatMap((spelling) =>
    parameter !== -1
      ? [`${spelling}*`]
      : folder === undefined
        ? [spelling]
        : [spelling, `${spelling}/*`],
  );
}

/**
 * The `run_worker_first` list. Cloudflare looks for a file first and starts the app when there is
 * none, so it only has the paths where the app must decide about a file. Null when the rules for
 * them don't fit.
 */
function planAppFirstPaths(options: {
  /** The paths that `middleware/` covers. */
  middleware: ReadonlyArray<string>;
  /** Other patterns that come before files: redirects, rewrites and pages that need the app. */
  patterns: ReadonlyArray<string>;
  /** The URLs of files that middleware runs for, where no pattern says which. */
  routedUrls: ReadonlyArray<string>;
  /** The URLs of files whose headers `_headers` can't have. */
  headerUrls: ReadonlyArray<string>;
}): Array<string> | null {
  const { headerUrls, middleware, patterns, routedUrls } = options;
  const rules = new Set([
    ...INTERNAL_PATHS,
    ...(middleware.length + routedUrls.length > 0 ? [ENCODED_PATHS, ...DOUBLED_SLASHES] : []),
    ...[...middleware, ...patterns].flatMap(appFirstRules),
    ...routedUrls,
    ...headerUrls,
  ]);
  const prefixes = [...rules].flatMap((rule) => (rule.endsWith('*') ? [rule.slice(0, -1)] : []));
  // Cloudflare refuses a rule that another one already covers.
  const needed = [...rules].filter(
    (rule) => !prefixes.some((prefix) => rule !== `${prefix}*` && rule.startsWith(prefix)),
  );
  if (prefixes.includes('/')) {
    return ['/**'];
  }
  return fitsRunWorkerFirst(needed) ? needed : null;
}

/**
 * A file's path as a URL can have it: encoded, and as it is where a browser sends it so. Cloudflare
 * redirects `/@me/x.txt` to `/%40me/x.txt`, which tells that the file exists.
 */
function urlSpellings(url: string): Array<string> {
  const plain = decodeFilePath(url);
  return plain !== url && new URL(plain, 'https://void.invalid').pathname === plain
    ? [url, plain]
    : [url];
}

/** The URL path of a file. See `deployFileUrls()`. */
type FileUrl = (path: string) => string;

/** Every spelling of each file, which only runs the app for a few more paths: `/about*`. */
function routedFileRules(files: ReadonlyArray<string>, urlOf: FileUrl): Array<string> {
  return files.flatMap((path) => {
    const url = urlOf(path);
    // `/*` would be every path.
    const rules = url === '/' ? ['/', '/index*'] : [url.replace(/(.)\/$/, '$1')];
    return rules
      .flatMap(urlSpellings)
      .map((rule) => (path.endsWith('.html') && url !== '/' ? `${rule}*` : rule));
  });
}

/** One rule for each folder at the root, where there are too many files to name. */
function routedFolderRules(
  files: ReadonlyArray<string>,
  buildFolder: string | undefined,
  urlOf: FileUrl,
): Array<string> {
  const folders = files.map((path): Array<string> => {
    const folder = path.slice(0, path.indexOf('/', 1) + 1);
    const holdsScripts = buildFolder?.startsWith(folder) === true;
    return folder === '' || holdsScripts
      ? path === '/index.html'
        ? ['/', '/index*']
        : urlSpellings(urlOf(path))
      : urlSpellings(encodeFilePath(folder)).map((rule) => `${rule}*`);
  });
  return [...new Set(folders.flat())];
}

const isFolder = (entry: string): boolean => entry.endsWith('/**');

/**
 * The rules for files of an earlier deploy that lists with `!` cover. A platform returns such a file
 * for a missing one, and this build doesn't know its name. A build for Cloudflare has these rules too,
 * because `void deploy --skip-build` can send it to a platform.
 */
function earlierFileRules(
  lists: ReadonlyArray<MiddlewarePathList>,
  buildFolder: string,
): Array<string> {
  return lists.flatMap((paths) => {
    const leavesOutFolder = paths.some(
      (entry) =>
        entry.startsWith('!') &&
        isFolder(entry) &&
        middlewarePathMatcher([entry.slice(1)])(buildFolder.slice(0, -1)),
    );
    if (leavesOutFolder) {
      return [];
    }
    return paths
      .filter((entry) => !entry.startsWith('!') && isFolder(entry))
      .flatMap(appFirstRules)
      .filter((rule) => rule.endsWith('*'))
      .flatMap((rule) => {
        const prefix = rule.slice(0, -1);
        return buildFolder.startsWith(prefix)
          ? [`${buildFolder}*`]
          : prefix.startsWith(buildFolder)
            ? [rule]
            : [];
      });
  });
}

type HeadersFileRule = Readonly<{
  pattern: string;
  set: ReadonlyMap<string, string>;
  unset: ReadonlySet<string>;
}>;

type FileFolder = {
  files: Array<{ url: string; policy: number }>;
  folders: Map<string, FileFolder>;
};

/** What Cloudflare sends for a file without any rule. */
const DEFAULT_POLICY: FilePolicy = [['cache-control', PUBLIC_FILE_CACHE_CONTROL]];

/** What Cloudflare sends for a path: every matching rule in order, with repeated headers joined. */
function cloudflareHeaders(rules: ReadonlyArray<HeadersFileRule>, url: string): FilePolicy {
  const headers = new Map(DEFAULT_POLICY);
  const set = new Set<string>();
  for (const rule of rules) {
    if (!matchPattern(rule.pattern, url)) {
      continue;
    }
    for (const name of rule.unset) {
      headers.delete(name);
    }
    for (const [name, value] of rule.set) {
      const before = set.has(name) ? headers.get(name) : undefined;
      headers.set(name, before === undefined ? value : `${before}, ${value}`);
      set.add(name);
    }
  }
  return [...headers].sort(([a], [b]) => (a < b ? -1 : 1));
}

/** The rule that turns the headers a path inherits into the ones it should have. */
function ruleBetween(pattern: string, from: FilePolicy, to: FilePolicy): HeadersFileRule {
  const inherited = new Map(from);
  const wanted = new Map(to);
  const set = new Map([...wanted].filter(([name, value]) => inherited.get(name) !== value));
  const unset = [...inherited.keys()].filter((name) => set.has(name) || !wanted.has(name));
  return { pattern, set, unset: new Set(unset) };
}

/** Cloudflare applies rules in byte order, so a name before `*` can't differ from its folder. */
const comesBeforeFolder = (name: string): boolean => name < '*';

const lastSegment = (url: string): string => url.slice(url.lastIndexOf('/') + 1);

function groupByFolder(files: FileFolder['files']): FileFolder {
  const root: FileFolder = { files: [], folders: new Map() };
  for (const file of files) {
    let folder = root;
    for (const name of file.url.split('/').slice(1, -1)) {
      let next = folder.folders.get(name);
      if (!next) {
        next = { files: [], folders: new Map() };
        folder.folders.set(name, next);
      }
      folder = next;
    }
    folder.files.push(file);
  }
  return root;
}

/**
 * The fewest rules that give each file its policy. A rule covers a folder, or one file that differs
 * from its folder. `policies` has each one once, first what Cloudflare sends without any rule.
 */
function planFolderRules(
  root: FileFolder,
  policies: ReadonlyArray<FilePolicy>,
): Array<HeadersFileRule> {
  /** For each policy that a folder inherits: the policy it takes, and the rules that needs. */
  type FolderPlan = Array<{ takes: number; rules: number }>;
  const plans = new Map<FileFolder, FolderPlan>();
  const plan = (folder: FileFolder): FolderPlan => {
    const children = [...folder.folders].map(([name, child]) => ({ name, plan: plan(child) }));
    const needed = policies.map(
      (_, policy) =>
        folder.files.filter((file) => file.policy !== policy).length +
        children.reduce((sum, child) => sum + child.plan[policy].rules, 0),
    );
    const own = needed.map((rules, policy) =>
      folder.files.some(
        (file) => comesBeforeFolder(lastSegment(file.url)) && file.policy !== policy,
      ) || children.some((child) => comesBeforeFolder(child.name) && child.plan[policy].rules > 0)
        ? Infinity
        : rules + 1,
    );
    const best = own.indexOf(Math.min(...own));
    const result = needed.map((rules, policy) =>
      rules <= own[best] ? { takes: policy, rules } : { takes: best, rules: own[best] },
    );
    plans.set(folder, result);
    return result;
  };
  plan(root);
  const rules: Array<HeadersFileRule> = [];
  const add = (folder: FileFolder, path: string, inherited: number): void => {
    const takes = plans.get(folder)?.[inherited].takes ?? inherited;
    if (takes !== inherited) {
      rules.push(ruleBetween(`${path}*`, policies[inherited], policies[takes]));
    }
    for (const file of folder.files) {
      if (file.policy !== takes) {
        rules.push(ruleBetween(file.url, policies[takes], policies[file.policy]));
      }
    }
    for (const [name, child] of folder.folders) {
      add(child, `${path}${name}/`, takes);
    }
  };
  add(root, '/', 0);
  return rules.sort((a, b) => (a.pattern < b.pattern ? -1 : 1));
}

type ListedUrls = ReadonlyArray<Readonly<{ url: string; policy: FilePolicy }>>;

const urlsOf = (list: DeployFileList, urlOf: FileUrl): ListedUrls =>
  Object.entries(list.files).map(([path, policy]) => ({
    url: urlOf(path),
    policy: list.policies[policy],
  }));

/**
 * The rules' own paths that redirect to a file, such as `/docs` for `docs/index.html`. The redirect
 * gets the headers of a rule that names it.
 */
function redirectedUrls(
  files: ReadonlyArray<Readonly<{ path: string }>>,
  rules: ReadonlyArray<HeaderRule>,
  htmlHandling: AssetConfig['html_handling'],
): ListedUrls {
  const names = Object.fromEntries(files.map(({ path }) => [path, 0]));
  const paths = rules.flatMap(({ pattern }) => {
    const path = decodeFilePath(pattern);
    const match =
      !/[*:]/.test(pattern) && findDeployFile(names, encodeFilePath(path), htmlHandling);
    return match && 'redirect' in match ? [path] : [];
  });
  const listed = [...new Set(paths)].map((path) => ({ path, fingerprinted: false }));
  return urlsOf(resolveDeployFiles(listed, rules, 'none'), encodeFilePath);
}

/**
 * The names that redirect to a page's file, such as `/about.html` and `/docs`. A page can take the
 * file's place in a later deploy, so no browser may keep such a redirect.
 */
function pageRedirects(
  files: ReadonlyArray<Readonly<{ path: string }>>,
  htmlHandling: AssetConfig['html_handling'],
): Array<string> {
  const names = Object.fromEntries(files.map(({ path }) => [path, 0]));
  return files.flatMap(({ path }) => {
    const page = path.replace(/(?:\/index)?\.html$/, '');
    const others = path.endsWith('.html') ? [path, page, `${page}/`, `${page}/index`] : [];
    return others.filter((name) => {
      const url = encodeFilePath(name);
      const match = url !== '' && findDeployFile(names, url, htmlHandling);
      return match && 'redirect' in match;
    });
  });
}

const cacheControl = (policy: FilePolicy): string | undefined =>
  new Map(policy).get('cache-control');

const renderHeader = ([name, value]: readonly [string, string]): string => `  ${name}: ${value}`;

/** Whether `_headers` can't give a file its headers, so that the app has to. */
function needsAppForHeaders({ url, policy }: ListedUrls[number]): boolean {
  return (
    policy.some((header) => renderHeader(header).length > MAX_HEADER_LINE_LENGTH) ||
    // Cloudflare reads every `*` in a rule as a wildcard, and refuses one with two.
    (url.includes('*') && JSON.stringify(policy) !== JSON.stringify(DEFAULT_POLICY))
  );
}

/** The rules for every file, which must not make a browser keep a redirect to a page's file. */
function planRulesForFiles(
  urls: ListedUrls,
  redirects: ReadonlyArray<string>,
  headerRules: ReadonlyArray<HeaderRule>,
): Array<HeadersFileRule> | null {
  const rules = planHeaderRules(urls);
  const list = (names: ReadonlyArray<string>): ListedUrls =>
    urlsOf(
      resolveDeployFiles(
        names.map((path) => ({ path, fingerprinted: false })),
        headerRules,
        'none',
      ),
      encodeFilePath,
    );
  const sent = (url: string) => cacheControl(cloudflareHeaders(rules ?? [], url));
  const kept = redirects.filter((name) => {
    const policy = sent(encodeFilePath(name));
    return policy !== undefined && policy !== PUBLIC_FILE_CACHE_CONTROL;
  });
  // A rule of the app may say so for that name.
  const isWrong = list(kept).some(({ url, policy }) => sent(url) !== cacheControl(policy));
  return isWrong ? planHeaderRules([...urls, ...list(redirects)]) : rules;
}

/** The headers of every URL as Cloudflare rules, or null when 100 rules can't say them. */
function planHeaderRules(urls: ListedUrls): Array<HeadersFileRule> | null {
  const policies = new Map<string, FilePolicy>();
  for (const policy of [DEFAULT_POLICY, ...urls.map((entry) => entry.policy)]) {
    policies.set(JSON.stringify(policy), policy);
  }
  if (policies.size > MAX_RULES + 1) {
    return null;
  }
  const keys = [...policies.keys()];
  const files = urls.map(({ url, policy }) => ({
    url,
    policy: keys.indexOf(JSON.stringify(policy)),
  }));
  const rules = planFolderRules(groupByFolder(files), [...policies.values()]);
  // Checks the answers and not the steps: a name with `:` or `*` can't have a rule of its own.
  return rules.length <= MAX_RULES &&
    files.every(({ url, policy }) => JSON.stringify(cloudflareHeaders(rules, url)) === keys[policy])
    ? rules
    : null;
}

const renderHeadersRule = ({ pattern, set, unset }: HeadersFileRule): string =>
  [pattern, ...[...unset].map((name) => `  ! ${name}`), ...[...set].map(renderHeader), ''].join(
    '\n',
  );

export type CloudflareFilePlan = Readonly<{
  runWorkerFirst: Array<string>;
  /** The rules of the `_headers` file. Empty when it needs none. */
  headers: string;
  /** Why files start the Worker, when a limit of Cloudflare's is the reason. */
  problem?: string;
}>;

const leavesOut = (paths: MiddlewarePathList): boolean =>
  paths.some((entry) => entry.startsWith('!'));

const TOO_MANY_PATHS =
  `Cloudflare takes at most ${MAX_RULES} paths that start the Worker before their file, and this app needs more. ` +
  'Every file starts the Worker instead. Use one pattern for many paths: `/docs/*` in redirects and rewrites, ' +
  'or `/docs/**` in the `paths` of middleware. Files in the root of `public/` need a path each, and files in a folder ' +
  'such as `public/docs/` need one path together.';
const TOO_MANY_HEADER_RULES =
  `Cloudflare takes at most ${MAX_RULES} header rules, and this app needs more. ` +
  'Every file starts the Worker instead. Files in one folder with the same headers need one rule, such as `/docs/*`. ' +
  "Keep the build's files in a folder of their own with `build.assetsDir`, because they are cached for a year.";

/** Turns the files of a build and the rules for them into Cloudflare's two lists. */
export function planCloudflareFiles(options: {
  /** Every file that is deployed. `fingerprinted` files are kept for a year unless a rule differs. */
  files: ReadonlyArray<Readonly<{ path: string; fingerprinted: boolean }>>;
  headerRules: ReadonlyArray<HeaderRule>;
  htmlHandling?: AssetConfig['html_handling'];
  /** The `paths` of each file in `middleware/`. */
  middleware: ReadonlyArray<MiddlewarePathList>;
  /** Other patterns that come before files: redirects, rewrites and pages that need the app. */
  appFirst: ReadonlyArray<string>;
  /** Files that a route's or page's own middleware runs for. */
  routed?: ReadonlyArray<string>;
  buildFolder?: string;
  /**
   * With `routing.alwaysUseHttps`, the build's folder. Only the files there skip its redirect, so none
   * do when it is empty.
   */
  httpFolder?: string;
}): CloudflareFilePlan {
  const { files, headerRules, htmlHandling, middleware, appFirst, httpFolder } = options;
  const { buildFolder } = options;
  const urlOf = deployFileUrls(
    files.map(({ path }) => path),
    htmlHandling,
  );
  // Cloudflare can leave paths out too, but then a missing file there never reaches the app and gets
  // the headers of its folder. So a list with `!` becomes the files that it covers. Any other path
  // starts the app anyway.
  const lists = middleware.filter(leavesOut);
  const covers = anyMiddlewareMatcher(lists);
  const routed = [
    ...(options.routed ?? []),
    ...files.flatMap(({ path }) => {
      const url = urlOf(path);
      // `/docs` leads to `/docs/`, so middleware for either decides about the page's file.
      return [url, url.replace(/(.)\/$/, '$1')].some(covers) ? [path] : [];
    }),
  ];
  const earlier = buildFolder ? earlierFileRules(lists, buildFolder) : [];
  const urls = [
    ...urlsOf(resolveDeployFiles(files, headerRules, htmlHandling), urlOf),
    ...redirectedUrls(files, headerRules, htmlHandling),
  ];
  const unsayable = urls.filter(needsAppForHeaders);
  const named = new Set(urls.map(({ url }) => url));
  const sayable = urls.filter((entry) => !unsayable.includes(entry));
  const redirects = pageRedirects(files, htmlHandling).filter(
    (name) => !named.has(encodeFilePath(name)),
  );
  // The redirect from a file's plain name has the file's headers, unless that needs too many rules.
  const spelled = sayable.flatMap((entry) =>
    urlSpellings(entry.url).map((url) => ({ ...entry, url })),
  );
  const rules =
    planRulesForFiles(spelled, redirects, headerRules) ??
    planRulesForFiles(sayable, redirects, headerRules);
  const plan = (routedUrls: Array<string>) =>
    planAppFirstPaths({
      middleware: [
        ...middleware.filter((paths) => !leavesOut(paths)).flat(),
        ...lists.flat().filter((entry) => !entry.startsWith('!') && !entry.endsWith('/**')),
      ],
      patterns: [...appFirst, ...earlier],
      routedUrls,
      headerUrls: unsayable.length > MAX_RULES ? ['/*'] : unsayable.map(({ url }) => url),
    });
  const appFirstPaths =
    plan(routedFileRules(routed, urlOf)) ?? plan(routedFolderRules(routed, buildFolder, urlOf));
  const headers = (rules ?? []).map(renderHeadersRule).join('');
  const longHeaders =
    unsayable.length > 0
      ? `Cloudflare can't send ${unsayable.length === 1 ? `${unsayable[0].url} with its headers` : `${unsayable.length} files with their headers`}: it ignores a header of more than ${MAX_HEADER_LINE_LENGTH} characters, and a rule for a name with \`*\`. The Worker sends ${unsayable.length === 1 ? 'it' : 'them'} instead.`
      : undefined;
  if (rules === null || appFirstPaths === null) {
    return {
      runWorkerFirst: ['/**'],
      headers,
      problem: rules ? TOO_MANY_PATHS : TOO_MANY_HEADER_RULES,
    };
  }
  const problem = longHeaders && { problem: longHeaders };
  if (httpFolder === undefined || appFirstPaths.includes('/**')) {
    return { runWorkerFirst: appFirstPaths, headers, ...problem };
  }
  // A negative rule also answers for a missing file, so each one names a file that exists.
  const direct = files.flatMap(({ path }) => {
    const rule = `!${path}`;
    const isDirect =
      httpFolder !== '' &&
      path.startsWith(httpFolder) &&
      /^[\w./~-]+$/.test(path) &&
      !path.endsWith('.html') &&
      fitsRunWorkerFirst([rule]) &&
      !appFirstPaths.some((first) =>
        first.endsWith('*') ? path.startsWith(first.slice(0, -1)) : path === first,
      );
    return isDirect ? [rule] : [];
  });
  return { runWorkerFirst: ['/**', ...direct.slice(0, MAX_RULES - 1)], headers, ...problem };
}
