import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { BUILD_OUTPUT_ROOT } from '@cloudflare/build-output-utils';
import { isAbsolute, join, parse, relative, resolve, toSlash } from 'pathslash';
import type { Plugin, ResolvedConfig, ViteBuilder } from 'vite';
import type { DatabaseDialect, VoidConfig } from './config.ts';
import { voidLog, voidWarn } from './log.ts';
import type { WorkerConfigFields } from './plugin-cloudflare-config.ts';
import { afterServerReady, isVitestServer } from './plugin-dev-config.ts';
import { writeFileAtomic } from './shared/atomic-write.ts';
import { isPrivateProjectFile } from './shared/cloudflare-asset-ignore.ts';
import {
  deriveWorkerdConfig,
  findUnsupportedWorkerdFields,
  findWorkerdServerEnvCompatibilityProblems,
  findWorkerdServerEnvKeyProblems,
  findWorkerdSharedDataProblems,
  unsupportedWorkerdFieldsMessage,
  WORKERD_ASSETS_DIR,
  WORKERD_OUTPUT_DIR,
  WORKERD_WORKER_DIR,
  workerdServerEnvKeys,
  workerdServerEnvVariable,
} from './workerd-config.ts';
import type { WorkerdServerEnvKey } from './workerd-config.ts';

/** What decides whether an app can be built for `target: "workerd"`. */
export type WorkerdTargetFacts = {
  /** The root of the app, in which a build writes `.void/workerd/`. */
  root: string;
  /** The detected framework, for an app in framework adapter mode. */
  framework: string | undefined;
  /** The app keeps its own Worker entrypoint (`cloudflare.main`): Void generates no entry. */
  keepsWorkerEntry: boolean;
  /** The entry that Void generates re-exports the app's `worker.exports.ts`. */
  hasWorkerExports: boolean;
  output: VoidConfig['output'];
  /** The app imports `void/db`, or `inference.bindings.db` turns the binding on. */
  usesDatabase: boolean;
  /** The app has a `db/` directory. */
  hasDatabaseDirectory: boolean;
  dialect: DatabaseDialect;
  authEnabled: boolean;
  /** The app imports `void/email`. */
  usesEmail: boolean;
  /** The app has handlers in `email/`. */
  hasInboundEmail: boolean;
  /** `apps` names a project that the app calls. */
  callsApps: boolean;
  /** `callers` names a project whose calls the app takes. */
  acceptsAppCalls: boolean;
  /** The server env values that workerd passes to the app (`workerdServerEnvKeys`). */
  serverEnvKeys: ReadonlyArray<string>;
  /**
   * Where a build writes the output of each Vite environment, relative to the app root. Empty
   * where the Cloudflare plugin of a Void app does not run.
   */
  outputDirectories: ReadonlyArray<WorkerdOutputDirectory>;
};

/**
 * A directory that a build empties, and then writes the output of the Vite environment
 * `environment` to. `setting` is the option below `build` in the Vite config that names it:
 * `outDir`, unless it is given.
 */
export type WorkerdOutputDirectory = { environment: string; directory: string; setting?: string };

/** What the target reads of the config that Vite resolved. */
export type WorkerdResolvedViteConfig = Pick<ResolvedConfig, 'root' | 'environments'>;

/** The directories of a finished Cloudflare build. `workerDir` holds its `wrangler.json`. */
export type WorkerdBuildSource = { workerDir: string; clientDir: string };

const list = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });

/** The sentence the Node.js targets use for a feature they do not have. */
function unavailable(subject: string, plural = false): string {
  return `${subject} ${plural ? 'require' : 'requires'} target: "cloudflare". ${plural ? 'They are' : 'It is'} not available with target: 'workerd'.`;
}

/**
 * True when `path` is `directory`, or lies in it. Compares the names without regard to the case of
 * their letters, and to the Unicode form (NFC or NFD) of a letter with an accent. A volume can take
 * names that differ only in these for one name, as the default volume of macOS does, and no path
 * tells whether its volume does. So `.void/WORKERD` counts as `.void/workerd` everywhere, also on
 * a volume where it is another directory.
 */
function holds(directory: string, path: string): boolean {
  const [from, to] = [directory, path].map((name) => name.normalize().toLowerCase());
  const child = relative(from, to);
  return child !== '..' && !child.startsWith('../') && !isAbsolute(child);
}

/**
 * What `read` gives, or `undefined` when the file that it reads does not exist. Any other error,
 * such as a missing permission, does not tell what is there, so the caller gets it.
 */
function ifExists<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return undefined;
    }
    throw error;
  }
}

/** The way of the file system along a path: every place that it goes through, and where it ends. */
type Way = { places: Array<string>; end: string };

/**
 * The way along `path`, which starts in the directory `from` unless it is absolute. Its places are
 * each directory and each link, the link itself ahead of the places that it leads through. Once one
 * of them is gone the path leads nowhere, also when its end is still there, and `realpath` tells no
 * more than the end.
 *
 * This goes as the file system does: `..` after a link goes up from where the link leads, and what
 * comes after a name that is no directory leads nowhere. The rest then stays as it is written, such
 * as an output directory before the first build, or a volume that is not mounted.
 */
function wayAlong(path: string, from = ''): Way {
  const places: Array<string> = [];
  const names: Array<string> = [];
  let end = from;
  const follow = (next: string): void => {
    const { root } = parse(next);
    end = resolve(end, root);
    names.unshift(...next.slice(root.length).split('/'));
  };
  follow(path);
  let isDirectory = true;
  for (let name = names.shift(); name !== undefined; name = names.shift()) {
    const place = join(end, name);
    places.push(place);
    const found: Stats | undefined = isDirectory ? ifExists(() => lstatSync(place)) : undefined;
    if (found?.isSymbolicLink()) {
      // Throws for a link that leads back to itself, which this would follow forever.
      ifExists(() => statSync(place));
      follow(toSlash(readlinkSync(place)));
    } else {
      end = place;
      isDirectory = found?.isDirectory() ?? false;
    }
  }
  return { places, end };
}

/** What each build replaces in `.void/workerd/` (`writeWorkerdOutput`), by its path in the app. */
const WORKERD_BUILD_FILES = [WORKERD_WORKER_DIR, WORKERD_ASSETS_DIR, 'wrangler.json'].map((name) =>
  join(WORKERD_OUTPUT_DIR, name),
);

/** A path in the app that a build must leave alone, with the way along it. */
type KeptPath = Way & { path: string };

/**
 * What a build must leave alone in the app at `root`: `.void/workerd/` itself, and each link in it.
 *
 * All that lies next to the files of a build counts as data of the app, whatever its name: workerd
 * keeps the data in `.cloudflare/`, and earlier versions, such as 1.20261210.1, in `.wrangler/`.
 * Any part of it can be on a volume elsewhere through a link, such as the directory of one Durable
 * Object class, and that volume can have links too.
 *
 * A link comes before this reads the directory that it leads to, so a caller can stop at one that
 * leads to a directory with the whole app in it.
 */
function* keptPaths(root: string): Generator<KeptPath> {
  const output = { path: WORKERD_OUTPUT_DIR, ...wayAlong(join(root, WORKERD_OUTPUT_DIR)) };
  yield output;
  const read = new Set<string>();
  const directories: Array<KeptPath> = [output];
  // The list grows while the loop reads it.
  for (const { path, end } of directories) {
    // A link can lead back to a directory that was read already.
    if (read.has(end)) {
      continue;
    }
    read.add(end);
    for (const entry of ifExists(() => readdirSync(end, { withFileTypes: true })) ?? []) {
      const isLink = entry.isSymbolicLink();
      // Most entries are files, which lead nowhere.
      if (!isLink && !entry.isDirectory()) {
        continue;
      }
      const found = { path: join(path, entry.name), ...wayAlong(entry.name, end) };
      if (WORKERD_BUILD_FILES.includes(found.path)) {
        continue;
      }
      if (isLink) {
        yield found;
      }
      directories.push(found);
    }
  }
}

/** The option of the Vite config that names an output directory, when `build.outDir` does not. */
const ROLLDOWN_OUTPUT_DIRECTORY = 'rolldownOptions.output.dir';

/** The build options of an environment by which Vite tells where it writes the build. */
type ViteOutputOptions = Pick<ResolvedConfig['build'], 'outDir' | 'rolldownOptions'>;

/**
 * The directories that Vite itself writes the build of the environment `environment` to,
 * relative to `root`: the `dir` of each output in `build.rolldownOptions`, and `build.outDir`
 * for an output without one. Vite empties each of them before it writes. `build` are the
 * options that Vite resolved for the environment, in a config with the root `viteRoot`.
 */
function environmentOutputDirectories(
  root: string,
  environment: string,
  viteRoot: string,
  build: ViteOutputOptions,
): Array<WorkerdOutputDirectory> {
  const fromRoot = (directory: string) => relative(root, resolve(viteRoot, directory));
  // A build without output options has one output.
  const outputs: ReadonlyArray<{ dir?: string }> = [build.rolldownOptions.output ?? {}].flat();
  const named = new Set(outputs.flatMap(({ dir }) => (dir ? [dir] : [])));
  return [
    ...(outputs.some(({ dir }) => !dir)
      ? [{ environment, directory: fromRoot(build.outDir) }]
      : []),
    ...Array.from(named, (directory) => ({
      environment,
      directory: fromRoot(directory),
      setting: ROLLDOWN_OUTPUT_DIRECTORY,
    })),
  ];
}

/**
 * The directories that Vite itself writes the builds of `environments` to
 * (`environmentOutputDirectories`), read from the config that Vite resolved. There
 * `build.rollupOptions` is the older name of `build.rolldownOptions`, and the config of an
 * environment has the outputs of the top-level `build` too.
 *
 * For an environment of the Cloudflare build, `build.outDir` is a directory that the Cloudflare
 * plugin sets (`.cloudflare/output/`), so only the `dir` of an output names another one. Void
 * copies the output from there to the `outDir` of the app's Vite config, and reports those
 * directories apart (`cloudflare({ onOutputDirectories })`).
 */
export function viteOutputDirectories(
  root: string,
  config: WorkerdResolvedViteConfig,
  environments: Iterable<string>,
): Array<WorkerdOutputDirectory> {
  return [...new Set(environments)].flatMap((environment) => {
    const options = config.environments[environment];
    return options
      ? environmentOutputDirectories(root, environment, config.root, options.build)
      : [];
  });
}

/**
 * Why a build cannot write `.void/workerd/` in the app at `root` next to the output of the Vite
 * environments, one message each. A build empties the output directory of each environment and
 * fills it again: Vite does for the directories that it writes itself (`viteOutputDirectories`),
 * and the Cloudflare build for those that it copies its environments to. A build also replaces the
 * output of Cloudflare, and its own files in `.void/workerd/`.
 *
 * None of these directories may hold data that workerd keeps for the app (`keptPaths`), lie in it,
 * or hold a place on the way to it (`wayAlong`): the build would remove the data, or leave an app
 * that no longer finds it. The messages name the first path with such a problem. A build that
 * cannot read what is there does not go on either.
 */
export function findWorkerdOutputDirectoryProblems(
  root: string,
  directories: ReadonlyArray<WorkerdOutputDirectory>,
): Array<string> {
  try {
    for (const { path, places, end } of keptPaths(root)) {
      /** Whether a build that empties `directory` removes something in `path`, or on the way there. */
      const removes = (directory: string): boolean => {
        const emptied = wayAlong(resolve(root, directory)).end;
        return holds(end, emptied) || places.some((place) => holds(emptied, place));
      };
      const isOutput = path === WORKERD_OUTPUT_DIR;
      // The directory of the target itself holds its own files of the build.
      const replaced = [BUILD_OUTPUT_ROOT, ...(isOutput ? [] : WORKERD_BUILD_FILES)].find(removes);
      if (replaced) {
        return [
          `output: ${path} overlaps ${replaced}, which every build replaces. Keep the data of the app in a separate directory.`,
        ];
      }
      const place = isOutput
        ? 'the workerd build or its persistent data directory'
        : `${path}, where workerd keeps data of the app`;
      const problems = directories.flatMap(({ environment, directory, setting = 'outDir' }) =>
        removes(directory)
          ? [
              `output: The output directory of the ${JSON.stringify(environment)} environment (${JSON.stringify(directory === '' ? '.' : directory)}) overlaps ${place}. Set another directory as build.${setting} or environments.${environment}.build.${setting} in the Vite config.`,
            ]
          : [],
      );
      if (problems.length > 0) {
        return problems;
      }
    }
    return [];
  } catch (error) {
    return [
      `output: Cannot tell whether the build would remove data of the app in ${WORKERD_OUTPUT_DIR}: ${(error as Error).message}. Make this path readable for the user who builds. If it is not part of the data, keep the data in a directory of its own.`,
    ];
  }
}

/**
 * The features of an app that `target: "workerd"` cannot run, one message each. A feature that
 * adds a Worker config field that workerd is not given (Workers AI, Browser Run, a Sandbox) is
 * refused later, by `deriveWorkerdConfig`. Email and calls between apps are checked here because
 * a build adds no field for them.
 */
export function findWorkerdUnsupportedFeatures(facts: WorkerdTargetFacts): Array<string> {
  const problems: Array<string> = [];
  if (facts.framework !== undefined) {
    problems.push(`framework: ${unavailable(`framework adapter mode (${facts.framework})`)}`);
  }
  // The Worker entry that Void generates loads the server env values ahead of its own handlers
  // and classes (`compileWorkerEntry`). Nothing loads them ahead of these two. A Durable Object
  // that runs before any request, for an alarm, would read a binding in place of each value,
  // without an error, and `void/env` would keep that for the whole app.
  if (facts.keepsWorkerEntry) {
    problems.push(`worker: ${unavailable('a Worker entrypoint of your own (cloudflare.main)')}`);
  }
  if (facts.hasWorkerExports) {
    problems.push(`worker: ${unavailable('named Worker exports (worker.exports.ts)', true)}`);
  }
  if (facts.output === 'static') {
    problems.push(
      `static: output: "static" requires target: "cloudflare", "node", "bun" or "deno". It is not available with target: 'workerd'.`,
    );
  }
  const database = [
    ...(facts.usesDatabase ? ['void/db'] : []),
    ...(facts.hasDatabaseDirectory ? ['db/'] : []),
    ...(facts.dialect === 'postgresql' ? ['a PostgreSQL database'] : []),
    ...(facts.dialect === 'mysql' ? ['a MySQL database'] : []),
  ];
  if (database.length > 0) {
    problems.push(`db: ${unavailable(list.format(database), database.length > 1)}`);
  }
  if (facts.authEnabled) {
    problems.push(`auth: ${unavailable('Void-managed auth (void/auth)')}`);
  }
  const email = [
    ...(facts.usesEmail ? ['void/email'] : []),
    ...(facts.hasInboundEmail ? ['inbound email handlers (email/)'] : []),
  ];
  if (email.length > 0) {
    // "handlers" is plural on its own.
    problems.push(`email: ${unavailable(list.format(email), facts.hasInboundEmail)}`);
  }
  const appCalls = [
    ...(facts.callsApps ? ['apps'] : []),
    ...(facts.acceptsAppCalls ? ['callers'] : []),
  ];
  if (appCalls.length > 0) {
    problems.push(`apps: ${unavailable(`calls between apps (${list.format(appCalls)})`, true)}`);
  }
  problems.push(
    ...findWorkerdServerEnvKeyProblems(facts.serverEnvKeys),
    ...findWorkerdOutputDirectoryProblems(facts.root, facts.outputDirectories),
  );
  return problems;
}

/**
 * Fails a build of an app that uses a feature `target: "workerd"` cannot run. A build that passes
 * can still fail later, on a Worker config field that `deriveWorkerdConfig` refuses.
 *
 * The facts name the output directories of the environments that the Cloudflare build builds.
 * Vite builds another environment only when the app or one of its plugins does
 * (`builder.buildApp`), which no config tells. So the guard also checks where Vite writes an
 * environment when the build of that environment starts. `root` is the root of the app.
 */
export function workerdTargetGuardPlugin(
  root: string,
  getFacts: (resolved: WorkerdResolvedViteConfig) => WorkerdTargetFacts,
): Plugin {
  return {
    name: 'void:workerd-target-guard',
    apply: 'build',
    // Every `config` hook has run by now, so the facts read from `env.ts` are complete, and Vite
    // has resolved where each environment is built. Nothing is built or removed before this.
    configResolved(resolved) {
      const problems = findWorkerdUnsupportedFeatures(getFacts(resolved));
      if (problems.length > 0) {
        throw new Error(problems.join('\n'));
      }
    },
    // Vite empties the directories of an environment later, when it starts to write the build
    // (`renderStart`), and reads these options of the environment for it.
    buildStart() {
      const { name, config } = this.environment;
      const problems = findWorkerdOutputDirectoryProblems(
        root,
        environmentOutputDirectories(root, name, config.root, config.build),
      );
      if (problems.length > 0) {
        throw new Error(problems.join('\n'));
      }
    },
  };
}

/** The Worker config of the dev server, as the Cloudflare plugin resolved it. */
export type WorkerdDevWorkerConfig = {
  config: Readonly<WorkerConfigFields>;
  /** The app's own Cloudflare config, as it was before Void added its settings. */
  declared: Readonly<WorkerConfigFields>;
  /** The fields that Void adds to the Worker config of a build (`workerdInferredFields`). */
  inferred: ReadonlySet<string>;
};

/**
 * Void adds this field for a feature that `findWorkerdUnsupportedFeatures` already names: the D1
 * binding of a database or auth. It counts only when the app's own config sets it.
 */
const FIELDS_OF_NAMED_FEATURES = new Set(['d1_databases']);

/**
 * The Worker config fields that Void adds when the files of the app use a feature, and that
 * workerd is not given: the bindings of Workers AI and Browser Run, and the Container of a
 * Sandbox. The dev server and a build read different files (`.dev.ts`, `.prod.ts`), and only a
 * build binds Workers AI for every app that uses it.
 */
const INFERRED_FIELDS = ['ai', 'browser', 'containers'] as const;

/** The features of an app's files for which Void adds one of `INFERRED_FIELDS`. */
type InferredFeatures = { needsAI?: boolean; needsBrowser?: boolean; needsSandbox?: boolean };

/** The fields that Void adds to the Worker config of an app whose files use `features`. */
export function workerdInferredFields(features: InferredFeatures): Set<string> {
  const used: Record<(typeof INFERRED_FIELDS)[number], boolean | undefined> = {
    ai: features.needsAI,
    browser: features.needsBrowser,
    containers: features.needsSandbox,
  };
  return new Set(INFERRED_FIELDS.filter((field) => used[field] === true));
}

/**
 * The Worker config of a build, as far as the target checks it, made from that of the dev
 * server. A build keeps every field of the app's own config, drops `env`, writes its own
 * `rules`, and has the fields of `INFERRED_FIELDS` that `dev.inferred` names. Other values
 * differ between the two (`main`, `vars`, asset routing), and no check depends on them.
 */
function builtWorkerConfig(dev: WorkerdDevWorkerConfig): WorkerConfigFields {
  // A field without a value counts as absent.
  const built: WorkerConfigFields = {
    ...dev.declared,
    ...dev.config,
    env: undefined,
    rules: undefined,
  };
  for (const field of INFERRED_FIELDS) {
    if (dev.declared[field] === undefined) {
      built[field] = dev.inferred.has(field) ? (built[field] ?? {}) : undefined;
    }
  }
  return built;
}

/**
 * The Worker config fields that a build for `target: "workerd"` will refuse, judged from the
 * Worker config of the dev server (`builtWorkerConfig`) with the lists the build uses.
 */
export function findWorkerdUnsupportedDevFields(dev: WorkerdDevWorkerConfig): Array<string> {
  return findUnsupportedWorkerdFields(builtWorkerConfig(dev)).filter(
    (field) => !FIELDS_OF_NAMED_FEATURES.has(field) || dev.declared[field] !== undefined,
  );
}

/**
 * The reasons a build for `target: "workerd"` will fail, in the sentences of the build's errors.
 * Pass the dev server's Worker config to include the fields that the build would refuse, the
 * compatibility settings with which the app could not read its server env values, and the
 * bindings that share data. `facts` and `dev.inferred` describe the files of a build.
 */
export function findWorkerdBuildProblems(
  facts: WorkerdTargetFacts,
  dev?: WorkerdDevWorkerConfig,
): Array<string> {
  const problems = findWorkerdUnsupportedFeatures(facts);
  const fields = dev ? findWorkerdUnsupportedDevFields(dev) : [];
  if (fields.length > 0) {
    problems.push(unsupportedWorkerdFieldsMessage(fields));
  }
  if (dev) {
    const built = builtWorkerConfig(dev);
    problems.push(
      ...findWorkerdServerEnvCompatibilityProblems(built, facts.serverEnvKeys),
      ...findWorkerdSharedDataProblems(built),
    );
  }
  return problems;
}

/**
 * Warns in `vp dev` when a build for `target: "workerd"` will fail. The dev server keeps running
 * on Miniflare as for a Cloudflare app. Vitest's server gets no warning.
 */
export function workerdDevWarningPlugin(
  getProblems: (resolved: WorkerdResolvedViteConfig) => Array<string>,
): Plugin {
  return {
    name: 'void:workerd-target-dev-warning',
    apply: 'serve',
    // Vite calls this hook for the dev server only, never for `vp preview`.
    configureServer(server) {
      if (isVitestServer(server.config)) {
        return;
      }
      afterServerReady(server, () => {
        const problems = getProblems(server.config);
        if (problems.length > 0) {
          voidWarn(
            [
              `A build for target: 'workerd' will fail:`,
              ...problems.map((problem) => `  • ${problem}`),
            ].join('\n'),
          );
        }
      });
    },
  };
}

/** True for a file with the name of a source map, such as `index.js.map`. */
function isSourceMap(name: string, isDirectory: boolean): boolean {
  return !isDirectory && name.endsWith('.map');
}

/**
 * Copy the files below `source`, without the entries of `source` named in `skip` and without
 * the files and directories at any depth that `skipEntry` accepts by their names. A link is
 * copied as the file or directory it points to, so the copy also works on another machine.
 * (`cpSync` with `dereference` follows only a link passed as its source.)
 */
function copyFiles(
  source: string,
  destination: string,
  skip?: ReadonlySet<string>,
  skipEntry?: (name: string, isDirectory: boolean) => boolean,
): void {
  mkdirSync(destination, { recursive: true });
  for (const name of readdirSync(source)) {
    if (skip?.has(name)) {
      continue;
    }
    const from = join(source, name);
    const to = join(destination, name);
    const isDirectory = statSync(from).isDirectory();
    if (skipEntry?.(name, isDirectory)) {
      continue;
    }
    if (isDirectory) {
      copyFiles(from, to, undefined, skipEntry);
    } else {
      copyFileSync(from, to);
    }
  }
}

/**
 * Write the build that standalone workerd serves, next to the state workerd keeps:
 *
 *   .void/workerd/
 *     wrangler.json   derived from the build's `wrangler.json`
 *     worker/         the Worker modules
 *     assets/         the static assets
 *     .cloudflare/    written by workerd: the data of the app
 *
 * workerd loads every module file below the directory of `main` into the Worker, so the assets
 * must not sit below `worker/`. A rebuild replaces the three entries above and nothing else.
 *
 * `loadedServerEnvKeys` are the server env values that the Worker entry of this build loads.
 * The config binds them, and no other: the app would read the binding of a value that the entry
 * does not load in place of the value. `cachesPages` says that the Worker revalidates pages,
 * for which the config gets a KV namespace. Returns the values that the written config binds.
 */
export function writeWorkerdOutput(
  root: string,
  source: WorkerdBuildSource,
  loadedServerEnvKeys: ReadonlyArray<string> = [],
  cachesPages = false,
): Array<WorkerdServerEnvKey> {
  const built = JSON.parse(
    readFileSync(join(source.workerDir, 'wrangler.json'), 'utf8'),
  ) as WorkerConfigFields;
  // Derive first: a config that cannot be written must leave the previous output alone.
  const config = deriveWorkerdConfig(built, loadedServerEnvKeys, cachesPages);
  const values = workerdServerEnvKeys(built, loadedServerEnvKeys);
  const unloaded = values.flatMap(({ key }) => (loadedServerEnvKeys.includes(key) ? [] : [key]));
  if (unloaded.length > 0) {
    throw new Error(
      `workerd: the Worker entry of this build does not load the server env values that its config requires: ${unloaded.join(', ')}.`,
    );
  }
  const outputDir = join(root, WORKERD_OUTPUT_DIR);
  const workerDir = join(outputDir, WORKERD_WORKER_DIR);
  const assetsDir = join(outputDir, WORKERD_ASSETS_DIR);

  // The config goes first and comes back last, so workerd cannot start a half-written build.
  rmSync(join(outputDir, 'wrangler.json'), { force: true });
  rmSync(workerDir, { recursive: true, force: true });
  // The config is replaced by the derived one, and Vite's manifest is not a Worker module. Nor
  // is a source map: workerd reads none, and each can hold the source of the app. They stay in the
  // build that this reads.
  copyFiles(source.workerDir, workerDir, new Set(['wrangler.json', '.vite']), isSourceMap);

  rmSync(assetsDir, { recursive: true, force: true });
  // An app without a client build has no assets. The directory `assets` names must still exist.
  mkdirSync(assetsDir, { recursive: true });
  if (existsSync(source.clientDir)) {
    // Without the files that no deploy publishes, such as `.env` and `.git`, which Vite copies
    // from `public/`: workerd would serve them, and an image of the build would hold them.
    copyFiles(source.clientDir, assetsDir, undefined, (name) => isPrivateProjectFile(name));
  }

  writeFileAtomic(join(outputDir, 'wrangler.json'), `${JSON.stringify(config, null, 2)}\n`);
  return values;
}

/**
 * The line of a build's log that names the environment variables from which workerd reads the
 * server env values, since `wrangler.json` shows neither the variables nor which are required.
 */
export function workerdServerEnvHint(
  values: ReadonlyArray<WorkerdServerEnvKey>,
): string | undefined {
  if (values.length === 0) {
    return undefined;
  }
  const variables = values.map(
    ({ key, required }) => `${workerdServerEnvVariable(key)}${required ? ' (required)' : ''}`,
  );
  return `workerd reads the server values of the app from its environment: ${variables.join(', ')}`;
}

/**
 * Writes `.void/workerd/` once the Cloudflare build output is complete.
 * `getLoadedServerEnvKeys` returns the server env values that the Worker entry of the build
 * loads, and `cachesPages` whether the Worker that `builder` built revalidates pages.
 */
export function workerdOutputPlugin(
  root: string,
  getBuildSource: () => WorkerdBuildSource | undefined,
  getLoadedServerEnvKeys: () => ReadonlyArray<string> = () => [],
  cachesPages: (builder: ViteBuilder) => boolean = () => false,
): Plugin {
  return {
    name: 'void:workerd-output',
    enforce: 'post',
    apply: 'build',
    buildApp: {
      order: 'post',
      async handler(builder) {
        const source = getBuildSource();
        if (!source) {
          throw new Error(`workerd: the build wrote no Worker for target: 'workerd'.`);
        }
        const values = writeWorkerdOutput(
          root,
          source,
          getLoadedServerEnvKeys(),
          cachesPages(builder),
        );
        voidLog(
          `Wrote ${WORKERD_OUTPUT_DIR}/. Run it with: workerd serve --experimental ${WORKERD_OUTPUT_DIR}/`,
        );
        const hint = workerdServerEnvHint(values);
        if (hint) {
          voidLog(hint);
        }
      },
    },
  };
}
