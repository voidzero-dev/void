import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'pathslash';

/**
 * Cloudflare Workers Builds (the Cloudflare GitHub/GitLab integration), as recorded before
 * project code ran. Builds sets `WORKERS_CI=1` and injects a build API token plus
 * `CLOUDFLARE_ACCOUNT_ID`; it also passes the connected Worker's name in
 * `WRANGLER_CI_OVERRIDE_NAME` (`CLOUDFLARE_CI_OVERRIDE_WORKER_NAME` for the `cf` CLI).
 */
export type WorkersBuildsContext = Readonly<{
  buildId: string | null;
  branch: string | null;
  /** A full commit SHA. A deploy-hook build reports the branch name here, which is dropped. */
  commit: string | null;
  /** The Worker this Builds project is connected to. */
  workerName: string | null;
  accountId: string | null;
}>;

/** The `deploy` entry Workers Builds reads from `WRANGLER_OUTPUT_FILE_PATH`. */
export type WranglerDeployOutputEntry = Readonly<{
  type: 'deploy';
  version: 1;
  worker_name: string;
  worker_tag: string | null;
  version_id: string;
  targets: ReadonlyArray<string>;
  wrangler_environment: undefined;
  worker_name_overridden: boolean;
}>;

const COMMIT_SHA = /^[0-9a-f]{40}$/i;

function readNonEmpty(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name]?.trim();
  return value ? value : null;
}

/** The Workers Builds context, or null outside Workers Builds. */
export function readWorkersBuildsContext(
  env: NodeJS.ProcessEnv = process.env,
): WorkersBuildsContext | null {
  const marker = env.WORKERS_CI?.trim().toLowerCase();
  if (marker !== '1' && marker !== 'true') {
    return null;
  }
  const commit = readNonEmpty(env, 'WORKERS_CI_COMMIT_SHA');
  return {
    buildId: readNonEmpty(env, 'WORKERS_CI_BUILD_UUID'),
    branch: readNonEmpty(env, 'WORKERS_CI_BRANCH'),
    commit: commit && COMMIT_SHA.test(commit) ? commit.toLowerCase() : null,
    workerName:
      readNonEmpty(env, 'WRANGLER_CI_OVERRIDE_NAME') ??
      readNonEmpty(env, 'CLOUDFLARE_CI_OVERRIDE_WORKER_NAME'),
    accountId: readNonEmpty(env, 'CLOUDFLARE_ACCOUNT_ID') ?? readNonEmpty(env, 'CF_ACCOUNT_ID'),
  };
}

/** Whether Void may prompt: never in Workers Builds, otherwise only on an interactive terminal. */
export function canPromptInTerminal(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    readWorkersBuildsContext(env) === null &&
    process.stdin.isTTY === true &&
    process.stdout.isTTY === true
  );
}

/**
 * The file Wrangler-compatible results are appended to, resolved like Wrangler does:
 * `WRANGLER_OUTPUT_FILE_PATH`, else a new file in `WRANGLER_OUTPUT_FILE_DIRECTORY`.
 */
export function resolveDeployOutputFile(env: NodeJS.ProcessEnv = process.env): string | null {
  const path = readNonEmpty(env, 'WRANGLER_OUTPUT_FILE_PATH');
  if (path) {
    return resolve(path);
  }
  const directory = readNonEmpty(env, 'WRANGLER_OUTPUT_FILE_DIRECTORY');
  if (!directory) {
    return null;
  }
  const date = new Date()
    .toISOString()
    .replaceAll(':', '-')
    .replace('.', '_')
    .replace('T', '_')
    .replace('Z', '');
  return resolve(directory, `wrangler-output-${date}-${randomBytes(3).toString('hex')}.json`);
}

/**
 * Record the Workers Builds context and the output file before project code runs: loading
 * `void.config.ts` evaluates project code in this process, which could change `process.env`.
 * Already recorded values are kept.
 */
export function withRecordedWorkersBuildsEnv<
  T extends { workersBuilds?: WorkersBuildsContext | null; deployOutputFile?: string | null },
>(
  options: T,
  env: NodeJS.ProcessEnv = process.env,
): T & { workersBuilds: WorkersBuildsContext | null; deployOutputFile: string | null } {
  return {
    ...options,
    workersBuilds:
      options.workersBuilds !== undefined ? options.workersBuilds : readWorkersBuildsContext(env),
    deployOutputFile:
      options.deployOutputFile !== undefined
        ? options.deployOutputFile
        : resolveDeployOutputFile(env),
  };
}

/**
 * Explain why this deploy cannot run under the Workers Builds settings, or return null.
 * Void deploys the Worker named by the project, so it never adopts a different Builds Worker.
 */
export function workersBuildsTargetMismatch(
  builds: WorkersBuildsContext | null | undefined,
  target: { workerName: string; workerNameSource: 'config' | 'package' },
): string | null {
  if (!builds?.workerName || builds.workerName === target.workerName) {
    return null;
  }
  const source =
    target.workerNameSource === 'config'
      ? 'cloudflare.name in void.config.ts or void.lock.json'
      : 'the package.json name';
  return [
    `deploy: Workers Builds is connected to the Worker "${builds.workerName}", but this project deploys "${target.workerName}" (from ${source}).`,
    `Set cloudflare.name to "${builds.workerName}" in void.config.ts and commit it, or connect this repository to the Worker "${target.workerName}" in Workers Builds.`,
    'Nothing was built or deployed.',
  ].join('\n');
}

/** Explain a project account that differs from the Workers Builds account, or return null. */
export function workersBuildsAccountMismatch(
  builds: WorkersBuildsContext | null | undefined,
  configAccountId: string | undefined,
): string | null {
  if (!builds?.accountId || !configAccountId || builds.accountId === configAccountId) {
    return null;
  }
  return [
    `deploy: this project deploys to Cloudflare account ${configAccountId} (cloudflare.account_id in void.config.ts or void.lock.json), but Workers Builds runs in account ${builds.accountId}.`,
    `Set cloudflare.account_id to "${builds.accountId}" in void.config.ts and commit it, or connect this repository to Workers Builds in account ${configAccountId}.`,
    'Nothing was built or deployed.',
  ].join('\n');
}

/** Source metadata for the version message, from Workers Builds. */
export function workersBuildsVersionSource(
  builds: WorkersBuildsContext | null | undefined,
): { commit?: string; branch?: string } | undefined {
  if (!builds || (!builds.commit && !builds.branch)) {
    return undefined;
  }
  return {
    ...(builds.commit ? { commit: builds.commit } : {}),
    ...(builds.branch ? { branch: builds.branch } : {}),
  };
}

/**
 * Append a Wrangler-compatible `deploy` entry for an activated version. Only this process
 * writes the file: Cloudflare CLI and build children never receive its path. A write failure
 * does not undo the deployment, so it is reported through `warn`.
 */
export function writeDeployOutputEntry(
  file: string | null | undefined,
  deploy: {
    workerName: string;
    versionId: string;
    url: string | undefined;
    workerTag?: string | null;
  },
  warn: (message: string) => void,
): void {
  if (!file) {
    return;
  }
  const entry: WranglerDeployOutputEntry = {
    type: 'deploy',
    version: 1,
    worker_name: deploy.workerName,
    worker_tag: deploy.workerTag ?? null,
    version_id: deploy.versionId,
    targets: deploy.url ? [deploy.url] : [],
    wrangler_environment: undefined,
    worker_name_overridden: false,
  };
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify({ ...entry, timestamp: new Date().toISOString() })}\n`);
  } catch (error) {
    warn(
      `deploy: the deployment succeeded, but its result could not be written to ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
