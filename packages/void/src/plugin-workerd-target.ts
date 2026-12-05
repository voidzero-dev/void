import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'pathslash';
import type { Plugin } from 'vite';
import type { DatabaseDialect, VoidConfig } from './config.ts';
import { voidLog, voidWarn } from './log.ts';
import type { WorkerConfigFields } from './plugin-cloudflare-config.ts';
import { afterServerReady, isVitestServer } from './plugin-dev-config.ts';
import { writeFileAtomic } from './shared/atomic-write.ts';
import {
  deriveWorkerdConfig,
  findUnsupportedWorkerdFields,
  unsupportedWorkerdFieldsMessage,
  WORKERD_ASSETS_DIR,
  WORKERD_OUTPUT_DIR,
  WORKERD_WORKER_DIR,
} from './workerd-config.ts';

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
  /** The server values that `env.ts` requires. */
  requiredServerEnvKeys: ReadonlyArray<string>;
};

/** The directories of a finished Cloudflare build. `workerDir` holds its `wrangler.json`. */
export type WorkerdBuildSource = { workerDir: string; clientDir: string };

const list = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });

/** The sentence the Node.js targets use for a feature they do not have. */
function unavailable(subject: string, plural = false): string {
  return `${subject} ${plural ? 'require' : 'requires'} target: "cloudflare". ${plural ? 'They are' : 'It is'} not available with target: 'workerd'.`;
}

/**
 * The features of an app that `target: "workerd"` cannot run, one message each. workerd applies
 * no database migrations, has no way to receive the values of secrets and neither sends nor
 * receives email, and only a Void app with a Worker has the output that the target rearranges.
 *
 * A feature that adds a field to the built Worker config (cron triggers, queues, Workers AI and
 * others) is refused later, by `deriveWorkerdConfig`. Email is checked here because a build
 * adds no field for it.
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
  if (facts.requiredServerEnvKeys.length > 0) {
    problems.push(
      `env: ${unavailable(`required server values in env.ts (${facts.requiredServerEnvKeys.join(', ')})`, true)}`,
    );
  }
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
  /** The app uses Workers AI. */
  usesWorkersAi: boolean;
};

/**
 * Void adds these fields for a feature that `findWorkerdUnsupportedFeatures` already names: the
 * D1 binding of a database or auth, and the secrets that `env.ts` requires. They are counted only
 * when the app's own config sets them, since they stay in the build when the feature goes.
 */
const FIELDS_OF_NAMED_FEATURES = new Set(['d1_databases', 'secrets']);

/**
 * The Worker config fields that a build for `target: "workerd"` will refuse, judged from the
 * Worker config of the dev server with the lists the build uses. A build drops `env`, writes
 * its own `rules`, and binds Workers AI for every app that uses it, where the dev server can
 * reach Workers AI through Void instead. Values differ between the two (`main`, `vars`, asset
 * routing), but the checked fields do not depend on them.
 */
export function findWorkerdUnsupportedDevFields(dev: WorkerdDevWorkerConfig): Array<string> {
  // A field without a value counts as absent.
  const built: WorkerConfigFields = { ...dev.config, env: undefined, rules: undefined };
  if (dev.usesWorkersAi) {
    built.ai ??= { binding: 'AI' };
  }
  return findUnsupportedWorkerdFields(built).filter(
    (field) => !FIELDS_OF_NAMED_FEATURES.has(field) || dev.declared.has(field),
  );
}

/**
 * The reasons a build for `target: "workerd"` will fail, in the sentences of the build's errors.
 * Pass the dev server's Worker config to include the fields that the build would refuse.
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
 *     .wrangler/      written by workerd: Durable Object, KV and R2 data
 *
 * workerd loads every module file below the directory of `main` into the Worker, so the assets
 * must not sit below `worker/`. A rebuild replaces the three entries above and nothing else.
 */
export function writeWorkerdOutput(root: string, source: WorkerdBuildSource): void {
  const built = JSON.parse(
    readFileSync(join(source.workerDir, 'wrangler.json'), 'utf8'),
  ) as WorkerConfigFields;
  // Derive first: a config that cannot be written must leave the previous output alone.
  const config = deriveWorkerdConfig(built);
  const outputDir = join(root, WORKERD_OUTPUT_DIR);
  const workerDir = join(outputDir, WORKERD_WORKER_DIR);
  const assetsDir = join(outputDir, WORKERD_ASSETS_DIR);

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
}

/** Writes `.void/workerd/` once the Cloudflare build output is complete. */
export function workerdOutputPlugin(
  root: string,
  getBuildSource: () => WorkerdBuildSource | undefined,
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
        writeWorkerdOutput(root, source);
        voidLog(
          `Wrote ${WORKERD_OUTPUT_DIR}/. Run it with: workerd serve --experimental ${WORKERD_OUTPUT_DIR}/`,
        );
      },
    },
  };
}
