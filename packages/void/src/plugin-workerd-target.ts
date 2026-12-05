import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'pathslash';
import type { Plugin, ResolvedConfig } from 'vite';
import type { DatabaseDialect, VoidConfig } from './config.ts';
import { voidLog, voidWarn } from './log.ts';
import type { WorkerConfigFields } from './plugin-cloudflare-config.ts';
import { afterServerReady, isVitestServer } from './plugin-dev-config.ts';
import type { InferredStorageBindings } from './plugin-worker-bindings.ts';
import { writeFileAtomic } from './shared/atomic-write.ts';
import {
  deriveWorkerdConfig,
  findUnsupportedWorkerdFields,
  findWorkerdResourceProblems,
  findWorkerdServerEnvKeyProblems,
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
  /** The server env values that workerd passes to the app (`workerdServerEnvKeys`). */
  serverEnvKeys: ReadonlyArray<string>;
  /**
   * Where a build writes the output of each Vite environment, relative to the app root. Empty
   * where the Cloudflare plugin of a Void app does not run.
   */
  outputDirectories: ReadonlyArray<WorkerdOutputDirectory>;
};

/**
 * A directory that a build writes the output of the Vite environment `environment` to, and
 * empties first. `setting` is the option below `build` in the Vite config that names it:
 * `outDir`, unless it is given.
 */
export type WorkerdOutputDirectory = { environment: string; directory: string; setting?: string };

/** The directories of a finished Cloudflare build. `workerDir` holds its `wrangler.json`. */
export type WorkerdBuildSource = { workerDir: string; clientDir: string };

const list = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });

/** The sentence the Node.js targets use for a feature they do not have. */
function unavailable(subject: string, plural = false): string {
  return `${subject} ${plural ? 'require' : 'requires'} target: "cloudflare". ${plural ? 'They are' : 'It is'} not available with target: 'workerd'.`;
}

/** True when `path` is `directory`, or lies in it. Compares the names as they are written. */
function holds(directory: string, path: string): boolean {
  const child = relative(directory, path);
  return child !== '..' && !child.startsWith('../') && !isAbsolute(child);
}

/**
 * Where `path` is in the file system: links on the way are followed, and each name is spelled
 * as it is stored. The second matters where names that differ only in the case of their letters
 * are one name, as on the default volumes of macOS and Windows. Only what exists has such a
 * path, so the end of `path` that does not exist yet stays as it is written.
 */
function storedPath(path: string): string {
  const missing: Array<string> = [];
  let existing = resolve(path);
  while (true) {
    try {
      // `realpathSync` itself follows links, and keeps the case in which each name is given.
      return join(realpathSync.native(existing), ...missing);
    } catch {
      const parent = dirname(existing);
      if (parent === existing) {
        return resolve(path);
      }
      missing.unshift(basename(existing));
      existing = parent;
    }
  }
}

/**
 * True when one of the two directories is the other, or lies in it. Each is compared as it is
 * written and as the file system has it (`storedPath`): `.void/WORKERD`, or a link to `.void`,
 * can name the directory that `.void/workerd` names. The written path counts too, since removing
 * a directory removes a link in it, with the path that led through the link.
 */
function overlap(first: string, second: string): boolean {
  const [ones, others] = [first, second].map((path) => [
    ...new Set([resolve(path), storedPath(path)]),
  ]);
  return ones.some((one) => others.some((other) => holds(one, other) || holds(other, one)));
}

/** The option of the Vite config that names an output directory, when `build.outDir` does not. */
const ROLLDOWN_OUTPUT_DIRECTORY = 'rolldownOptions.output.dir';

/**
 * The directories that the Vite config names with `build.rolldownOptions.output.dir` for the
 * output of `environments`, relative to `root`. Vite writes the build of an environment to the
 * `dir` of each of its outputs in place of `build.outDir`, and empties that directory first.
 * `build.rollupOptions` is the older name of the same option, and the config of an environment
 * has the outputs of the top-level `build` too.
 *
 * `build.outDir` is not read here. The Cloudflare plugin sets that of each environment that it
 * builds to a directory of its own (`.cloudflare/output/`). Void copies the output from there to
 * the `outDir` of the app's Vite config, and reports those directories apart
 * (`cloudflare({ onOutputDirectories })`).
 */
export function rolldownOutputDirectories(
  root: string,
  config: Pick<ResolvedConfig, 'root' | 'environments'>,
  environments: Iterable<string>,
): Array<WorkerdOutputDirectory> {
  return [...new Set(environments)].flatMap((environment) => {
    const output = config.environments[environment]?.build.rolldownOptions.output;
    const named = [output ?? []].flat().flatMap(({ dir }) => (dir ? [dir] : []));
    return [...new Set(named)].map((directory) => ({
      environment,
      directory: relative(root, resolve(config.root, directory)),
      setting: ROLLDOWN_OUTPUT_DIRECTORY,
    }));
  });
}

/**
 * Why a build cannot write `.void/workerd/` in the app at `root` next to the output of the Vite
 * environments, one message each. A build empties the output directory of each environment and
 * fills it again: Vite does for a directory that `build.rolldownOptions.output.dir` names, and
 * the Cloudflare build for the others. This target then replaces `worker/` and `assets/` in
 * `.void/workerd/` with a copy of them. An output directory that holds `.void/workerd/` or lies
 * in it would so lose the data that workerd keeps there, or the Worker that was just built, or
 * be copied into itself.
 */
export function findWorkerdOutputDirectoryProblems(
  root: string,
  directories: ReadonlyArray<WorkerdOutputDirectory>,
): Array<string> {
  const output = join(root, WORKERD_OUTPUT_DIR);
  return directories.flatMap(({ environment, directory, setting = 'outDir' }) =>
    overlap(output, resolve(root, directory))
      ? [
          `output: target: 'workerd' keeps its build and the data of the app in ${WORKERD_OUTPUT_DIR}/. The output directory of the ${JSON.stringify(environment)} environment (${JSON.stringify(directory === '' ? '.' : directory)}) must neither hold that directory nor lie in it. Set another directory as build.${setting} or environments.${environment}.build.${setting} in the Vite config.`,
        ]
      : [],
  );
}

/**
 * The features of an app that `target: "workerd"` cannot run, one message each. workerd applies
 * no database migrations and neither sends nor receives email, and only a Void app with a Worker
 * has the output that the target rearranges. It reads each server env value from an environment
 * variable that it names after the value, so a name it cannot use is a problem too, and so is
 * an output directory that the build of the target would overwrite.
 *
 * A feature that adds a field to the built Worker config that workerd is not given (Workers AI,
 * Browser Run, a Sandbox and others) is refused later, by `deriveWorkerdConfig`. Email is
 * checked here because a build adds no field for it.
 */
export function findWorkerdUnsupportedFeatures(facts: WorkerdTargetFacts): Array<string> {
  const problems: Array<string> = [];
  if (facts.framework !== undefined) {
    problems.push(`framework: ${unavailable(`framework adapter mode (${facts.framework})`)}`);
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
  problems.push(
    ...findWorkerdServerEnvKeyProblems(facts.serverEnvKeys),
    ...findWorkerdOutputDirectoryProblems(facts.root, facts.outputDirectories),
  );
  return problems;
}

/** The part of Vite's resolved config from which the facts of an app are read. */
export type WorkerdResolvedViteConfig = Pick<ResolvedConfig, 'root' | 'environments'>;

/**
 * Fails a build of an app that uses a feature `target: "workerd"` cannot run. A build that passes
 * can still fail later, on a Worker config field that `deriveWorkerdConfig` refuses.
 */
export function workerdTargetGuardPlugin(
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
  };
}

/** The Worker config of the dev server, as the Cloudflare plugin resolved it. */
export type WorkerdDevWorkerConfig = {
  config: Readonly<WorkerConfigFields>;
  /** The app's own Cloudflare config, as it was before Void added its settings. */
  declared: Readonly<WorkerConfigFields>;
  /** The fields that Void adds to the Worker config of a build (`workerdInferredFields`). */
  inferred: ReadonlySet<string>;
  /**
   * The KV namespace and the R2 bucket that Void adds to the Worker config of a build
   * (`inferredStorageBindings`, for the files that a build reads).
   */
  storage: Readonly<InferredStorageBindings>;
};

/**
 * Void adds this field for a feature that `findWorkerdUnsupportedFeatures` already names: the D1
 * binding of a database or auth. It is counted only when the app's own config sets it, since it
 * stays in the build when the feature goes.
 */
const FIELDS_OF_NAMED_FEATURES = new Set(['d1_databases']);

/**
 * The Worker config fields that Void adds for a feature when the files of the app use it, and
 * that workerd is not given: the bindings of Workers AI and Browser Run, and the Container of a
 * Sandbox. The dev server and a build do not always agree on them: each reads the files of its
 * own environment (`.dev.ts`, `.prod.ts`), and a build binds Workers AI for every app that uses
 * it, where the dev server can reach Workers AI through Void instead.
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
 * The Worker config fields to which Void adds a binding when the files of the app use
 * `void/kv` or `void/storage`, next to the bindings of the app's own config. workerd is given
 * both fields. Which bindings they have decides whether two of them share data, and the dev
 * server and a build do not always agree on that either.
 */
const STORAGE_FIELDS = ['kv_namespaces', 'r2_buckets'] as const;

/**
 * The Worker config of a build, as far as the target checks it, made from that of the dev
 * server. A build drops `env` and writes its own `rules`. It has what Void adds for the files
 * that a build reads, whatever the dev server has: the fields of `INFERRED_FIELDS` that
 * `dev.inferred` names, unless the app's own config sets them, and the KV namespace and the R2
 * bucket of `dev.storage`, ahead of those of the app's own config. The queues and Workflows are
 * those of the dev server: no file of one environment adds to them. Other values differ between
 * the two (`main`, `vars`, asset routing), and no check depends on them.
 *
 * A build also has every field of the app's own config. The dev server takes one out while its
 * files use `void/email`: a `send_email` that has only the binding that Void reserves.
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
  for (const field of STORAGE_FIELDS) {
    const own: unknown = dev.declared[field];
    // A list of another shape is left as the dev server has it.
    if (own === undefined || Array.isArray(own)) {
      // In the order of the Cloudflare plugin: what Void adds, then the app's own.
      const bindings = [...(dev.storage[field] ?? []), ...((own as Array<unknown>) ?? [])];
      built[field] = bindings.length > 0 ? bindings : undefined;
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
 * Pass the dev server's Worker config to include the fields that the build would refuse, and the
 * resources that workerd could not run as the build writes them.
 *
 * `facts`, `dev.inferred` and `dev.storage` describe the files of a build. The dev server reads
 * other files when the app has routes or pages for one environment only (`.dev.ts`, `.prod.ts`),
 * so its own Worker config can have a binding that a build lacks, or lack one that a build has.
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
    problems.push(...findWorkerdResourceProblems(builtWorkerConfig(dev)));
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

/**
 * Copy the files below `source`, without the entries of `source` named in `skip`. A link is
 * copied as the file or directory it points to, so the copy also works on another machine.
 * (`cpSync` with `dereference` follows only a link passed as its source.)
 */
function copyFiles(source: string, destination: string, skip?: ReadonlySet<string>): void {
  mkdirSync(destination, { recursive: true });
  for (const name of readdirSync(source)) {
    if (skip?.has(name)) {
      continue;
    }
    const from = join(source, name);
    const to = join(destination, name);
    if (statSync(from).isDirectory()) {
      copyFiles(from, to);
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
 *     .wrangler/      written by workerd: the data of the app
 *
 * workerd loads every module file below the directory of `main` into the Worker, so the assets
 * must not sit below `worker/`. A rebuild replaces the three entries above and nothing else.
 * Nothing is written from a build whose directories hold `.void/workerd/` or lie in it: the
 * guard refuses such a build before it starts (`findWorkerdOutputDirectoryProblems`), and here
 * the copy would remove its own source or copy a directory into itself. The guard cannot tell
 * for a directory that did not exist yet, such as `.void/WORKERD` in a first build where the
 * case of letters does not count. The build has created it by now, so this check can.
 *
 * `loadedServerEnvKeys` are the server env values that the Worker entry of this build loads
 * (`WorkerEntryOptions.workerdServerEnvKeys`). The config binds them, and no other: the app
 * would read the binding of a value that the entry does not load in place of the value, and
 * nothing else would report it. Returns the values that the written config binds.
 */
export function writeWorkerdOutput(
  root: string,
  source: WorkerdBuildSource,
  loadedServerEnvKeys: ReadonlyArray<string> = [],
): Array<WorkerdServerEnvKey> {
  const built = JSON.parse(
    readFileSync(join(source.workerDir, 'wrangler.json'), 'utf8'),
  ) as WorkerConfigFields;
  // Derive first: a config that cannot be written must leave the previous output alone.
  const config = deriveWorkerdConfig(built, loadedServerEnvKeys);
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
  const overlapping = [source.workerDir, source.clientDir].filter((directory) =>
    overlap(outputDir, directory),
  );
  if (overlapping.length > 0) {
    throw new Error(
      `workerd: cannot write ${WORKERD_OUTPUT_DIR}/ from a build output that holds it or lies in it: ${overlapping.join(', ')}.`,
    );
  }

  // The config goes first and comes back last, so workerd cannot start a half-written build.
  rmSync(join(outputDir, 'wrangler.json'), { force: true });
  rmSync(workerDir, { recursive: true, force: true });
  // The config is replaced by the derived one, and Vite's manifest is not a Worker module.
  copyFiles(source.workerDir, workerDir, new Set(['wrangler.json', '.vite']));

  rmSync(assetsDir, { recursive: true, force: true });
  // An app without a client build has no assets. The directory `assets` names must still exist.
  mkdirSync(assetsDir, { recursive: true });
  if (existsSync(source.clientDir)) {
    copyFiles(source.clientDir, assetsDir);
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
 * loads.
 */
export function workerdOutputPlugin(
  root: string,
  getBuildSource: () => WorkerdBuildSource | undefined,
  getLoadedServerEnvKeys: () => ReadonlyArray<string> = () => [],
): Plugin {
  return {
    name: 'void:workerd-output',
    enforce: 'post',
    apply: 'build',
    buildApp: {
      order: 'post',
      async handler() {
        const source = getBuildSource();
        if (!source) {
          throw new Error(`workerd: the build wrote no Worker for target: 'workerd'.`);
        }
        const values = writeWorkerdOutput(root, source, getLoadedServerEnvKeys());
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
