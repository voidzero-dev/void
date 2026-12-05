import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { isAbsolute, join, relative } from 'pathslash';
import type { Plugin } from 'vite';
import type { DatabaseDialect, VoidConfig } from './config.ts';
import { voidLog, voidWarn } from './log.ts';
import type { WorkerConfigFields } from './plugin-cloudflare-config.ts';
import { afterServerReady, isVitestServer } from './plugin-dev-config.ts';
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

/** The directory that a build writes the output of the Vite environment `environment` to. */
export type WorkerdOutputDirectory = { environment: string; directory: string };

/** The directories of a finished Cloudflare build. `workerDir` holds its `wrangler.json`. */
export type WorkerdBuildSource = { workerDir: string; clientDir: string };

const list = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });

/** The sentence the Node.js targets use for a feature they do not have. */
function unavailable(subject: string, plural = false): string {
  return `${subject} ${plural ? 'require' : 'requires'} target: "cloudflare". ${plural ? 'They are' : 'It is'} not available with target: 'workerd'.`;
}

/** True when `path` is `directory`, or lies in it. */
function holds(directory: string, path: string): boolean {
  const child = relative(directory, path);
  return child !== '..' && !child.startsWith('../') && !isAbsolute(child);
}

/** True when one of the two directories is the other, or lies in it. */
function overlap(first: string, second: string): boolean {
  return holds(first, second) || holds(second, first);
}

/**
 * Why a build cannot write `.void/workerd/` next to the output of the Vite environments, one
 * message each. The Cloudflare build empties the output directory of each environment and fills
 * it again, and this target then replaces `worker/` and `assets/` in `.void/workerd/` with a
 * copy of them. An output directory that holds `.void/workerd/` or lies in it would so lose the
 * data that workerd keeps there, or the Worker that was just built, or be copied into itself.
 */
export function findWorkerdOutputDirectoryProblems(
  directories: ReadonlyArray<WorkerdOutputDirectory>,
): Array<string> {
  return directories.flatMap(({ environment, directory }) =>
    overlap(WORKERD_OUTPUT_DIR, directory)
      ? [
          `output: target: 'workerd' keeps its build and the data of the app in ${WORKERD_OUTPUT_DIR}/. The output directory of the ${JSON.stringify(environment)} environment (${JSON.stringify(directory === '' ? '.' : directory)}) must neither hold that directory nor lie in it. Set another directory as build.outDir or environments.${environment}.build.outDir in the Vite config.`,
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
    ...findWorkerdOutputDirectoryProblems(facts.outputDirectories),
  );
  return problems;
}

/**
 * Fails a build of an app that uses a feature `target: "workerd"` cannot run. A build that passes
 * can still fail later, on a Worker config field that `deriveWorkerdConfig` refuses.
 */
export function workerdTargetGuardPlugin(getFacts: () => WorkerdTargetFacts): Plugin {
  return {
    name: 'void:workerd-target-guard',
    apply: 'build',
    // Every `config` hook has run by now, so the facts read from `env.ts` are complete.
    configResolved() {
      const problems = findWorkerdUnsupportedFeatures(getFacts());
      if (problems.length > 0) {
        throw new Error(problems.join('\n'));
      }
    },
  };
}

/** The Worker config of the dev server, as the Cloudflare plugin resolved it. */
export type WorkerdDevWorkerConfig = {
  config: Readonly<WorkerConfigFields>;
  /** The fields that the app's own Cloudflare config sets, before Void adds its settings. */
  declared: ReadonlySet<string>;
  /** The fields that Void adds to the Worker config of a build (`workerdInferredFields`). */
  inferred: ReadonlySet<string>;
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
 * The Worker config fields that a build for `target: "workerd"` will refuse, judged from the
 * Worker config of the dev server with the lists the build uses. A build drops `env`, writes
 * its own `rules`, and has the fields of `INFERRED_FIELDS` that `dev.inferred` names, whatever
 * the dev server has, unless the app's own config sets them. Values differ between the two
 * (`main`, `vars`, asset routing), but the checked fields do not depend on them.
 */
export function findWorkerdUnsupportedDevFields(dev: WorkerdDevWorkerConfig): Array<string> {
  // A field without a value counts as absent.
  const built: WorkerConfigFields = { ...dev.config, env: undefined, rules: undefined };
  for (const field of INFERRED_FIELDS) {
    if (!dev.declared.has(field)) {
      built[field] = dev.inferred.has(field) ? (built[field] ?? {}) : undefined;
    }
  }
  return findUnsupportedWorkerdFields(built).filter(
    (field) => !FIELDS_OF_NAMED_FEATURES.has(field) || dev.declared.has(field),
  );
}

/**
 * The reasons a build for `target: "workerd"` will fail, in the sentences of the build's errors.
 * Pass the dev server's Worker config to include the fields that the build would refuse, and the
 * resources that workerd could not run as the build writes them: the dev server has the KV
 * namespaces, R2 buckets, queues and Workflows of a build.
 *
 * `facts` and `dev.inferred` describe the files of a build. The dev server reads other files
 * when the app has routes or pages for one environment only (`.dev.ts`, `.prod.ts`).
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
    problems.push(...findWorkerdResourceProblems(dev.config));
  }
  return problems;
}

/**
 * Warns in `vp dev` when a build for `target: "workerd"` will fail. The dev server keeps running
 * on Miniflare as for a Cloudflare app. Vitest's server gets no warning.
 */
export function workerdDevWarningPlugin(getProblems: () => Array<string>): Plugin {
  return {
    name: 'void:workerd-target-dev-warning',
    apply: 'serve',
    // Vite calls this hook for the dev server only, never for `vp preview`.
    configureServer(server) {
      if (isVitestServer(server.config)) {
        return;
      }
      afterServerReady(server, () => {
        const problems = getProblems();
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
 * the copy would remove its own source or copy a directory into itself.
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
