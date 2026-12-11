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
  /**
   * The tag of the Worker this build may deploy. A preview build passes the tag of a
   * different Worker, so a deploy to the connected Worker's name fails the check.
   */
  matchTag: string | null;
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
    matchTag:
      readNonEmpty(env, 'WRANGLER_CI_MATCH_TAG') ??
      readNonEmpty(env, 'CLOUDFLARE_CI_MATCH_WORKER_TAG'),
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
    `Set cloudflare.name to "${builds.workerName}" in void.config.ts and commit it, or connect this repository to the Worker "${target.workerName}" in Workers Builds with this app's folder as its root directory.`,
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

/** A placeholder check that could not finish, so the Worker may still be the placeholder. */
export class WorkersBuildsReadError extends Error {}

/** The source Cloudflare records for a Worker version the dashboard creates from a template. */
const DASHBOARD_TEMPLATE_SOURCE = 'dash_template';

/** More versions than secret setup before a first deploy needs means someone used the Worker. */
const MAX_PLACEHOLDER_VERSIONS = 10;

/**
 * The production version of the hello-world Worker that the Cloudflare dashboard creates before
 * the first Workers Builds deploy, or null when the Worker is anything else or cannot be read.
 * The proof: every deployment sent all traffic to one version; the first version is the
 * dashboard template with only a fetch handler, no bindings and no deploy message; any later
 * version runs the same script and only adds secrets; and the Worker has no routes or Custom
 * Domains. A network error, an unreadable body, HTTP 429 or a
 * server error throws {@link WorkersBuildsReadError}: the Worker may still be the placeholder.
 */
export async function readWorkersBuildsPlaceholderVersion(input: {
  workerName: string;
  accountId: string;
  apiBaseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
}): Promise<string | null> {
  const account = `${input.apiBaseUrl}/accounts/${encodeURIComponent(input.accountId)}/workers`;
  const script = `${account}/scripts/${encodeURIComponent(input.workerName)}`;
  const read = async <T>(url: string): Promise<T | null> => {
    let response: Response;
    try {
      response = await (input.fetchImpl ?? fetch)(url, {
        headers: { Authorization: `Bearer ${input.token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new WorkersBuildsReadError(error instanceof Error ? error.message : String(error));
    }
    if (response.status === 429 || response.status >= 500) {
      throw new WorkersBuildsReadError(`Cloudflare API returned HTTP ${response.status}.`);
    }
    if (!response.ok) {
      return null;
    }
    let body: { success?: unknown; result?: T };
    try {
      body = await response.json<{ success?: unknown; result?: T }>();
    } catch {
      throw new WorkersBuildsReadError('Cloudflare API returned an unreadable response.');
    }
    return body.success === true && body.result !== undefined ? body.result : null;
  };

  const deployments = await read<{
    deployments?: Array<{
      created_on?: unknown;
      versions?: Array<{ version_id?: unknown; percentage?: unknown }>;
    }>;
  }>(`${script}/deployments`);
  const history = deployments?.deployments
    ?.filter((deployment) => typeof deployment.created_on === 'string')
    .sort((a, b) => String(a.created_on).localeCompare(String(b.created_on)));
  if (
    !history?.length ||
    history.length !== deployments?.deployments?.length ||
    !history.every(
      (deployment) =>
        deployment.versions?.length === 1 &&
        typeof deployment.versions[0].version_id === 'string' &&
        Number(deployment.versions[0].percentage) === 100,
    )
  ) {
    return null;
  }
  const versionIds = [
    ...new Set(history.map((deployment) => String(deployment.versions?.[0]?.version_id))),
  ];
  if (versionIds.length > MAX_PLACEHOLDER_VERSIONS) {
    return null;
  }

  let templateEtag: string | undefined;
  for (const [index, versionId] of versionIds.entries()) {
    const version = await read<{
      id?: unknown;
      annotations?: Record<string, unknown>;
      resources?: {
        bindings?: unknown;
        script?: {
          etag?: unknown;
          handlers?: unknown;
          named_handlers?: unknown;
          last_deployed_from?: unknown;
        };
      };
    }>(`${script}/versions/${encodeURIComponent(versionId)}`);
    const resources = version?.resources;
    const scriptInfo = resources?.script;
    if (
      !version ||
      version.id !== versionId ||
      !scriptInfo ||
      !Array.isArray(resources?.bindings) ||
      !isOnlyFetchHandler(scriptInfo.handlers) ||
      (scriptInfo.named_handlers !== undefined &&
        scriptInfo.named_handlers !== null &&
        (!Array.isArray(scriptInfo.named_handlers) || scriptInfo.named_handlers.length !== 0)) ||
      version.annotations?.['workers/message'] !== undefined
    ) {
      return null;
    }
    if (index === 0) {
      if (
        scriptInfo.last_deployed_from !== DASHBOARD_TEMPLATE_SOURCE ||
        resources.bindings.length !== 0
      ) {
        return null;
      }
      templateEtag = typeof scriptInfo.etag === 'string' ? scriptInfo.etag : undefined;
      continue;
    }
    // Setting a secret on the placeholder, as the first deploy may require, publishes the
    // template code again with that secret. The script etag proves the code did not change.
    if (
      templateEtag === undefined ||
      scriptInfo.etag !== templateEtag ||
      !resources.bindings.every(
        (binding: unknown) =>
          typeof binding === 'object' &&
          binding !== null &&
          'type' in binding &&
          binding.type === 'secret_text',
      )
    ) {
      return null;
    }
  }
  const versionId = String(history.at(-1)?.versions?.[0]?.version_id);

  const domains = await read<Array<unknown>>(
    `${account}/domains?service=${encodeURIComponent(input.workerName)}`,
  );
  if (!Array.isArray(domains) || domains.length !== 0) {
    return null;
  }
  const routes = await read<Array<unknown>>(
    `${account}/services/${encodeURIComponent(input.workerName)}/environments/production/routes`,
  );
  return Array.isArray(routes) && routes.length === 0 ? versionId : null;
}

function isOnlyFetchHandler(handlers: unknown): boolean {
  return Array.isArray(handlers) && handlers.length === 1 && handlers[0] === 'fetch';
}

/**
 * Check that the Worker this deploy targets is the one Workers Builds allows, as Wrangler
 * does with `WRANGLER_CI_MATCH_TAG`. Returns the confirmed Worker tag for the output entry
 * (null when there is nothing to check), or an error message. Any failure stops the deploy.
 * `placeholderVersionId` is set when the Worker is still the dashboard's hello-world
 * placeholder, which this deploy may replace as a first deployment.
 */
export async function confirmWorkersBuildsWorker(input: {
  builds: WorkersBuildsContext | null | undefined;
  workerName: string;
  accountId: string;
  apiBaseUrl: string;
  token: string | undefined;
  fetchImpl?: typeof fetch;
}): Promise<{ workerTag: string | null; placeholderVersionId: string | null } | { error: string }> {
  const matchTag = input.builds?.matchTag;
  if (!matchTag) {
    return { workerTag: null, placeholderVersionId: null };
  }
  if (!input.token) {
    return {
      error: [
        'deploy: Workers Builds supplied a Worker tag but no API token, so Void cannot confirm which Worker this build may deploy.',
        'Choose an API token in your Worker under Settings > Build > API token, then retry the build.',
      ].join('\n'),
    };
  }
  const retry = (reason: string) => ({
    error: [
      `deploy: could not confirm that Workers Builds may deploy the Worker "${input.workerName}": ${reason}`,
      'Retry the build. Nothing was built or deployed.',
    ].join('\n'),
  });
  let response: Response;
  try {
    response = await (input.fetchImpl ?? fetch)(
      `${input.apiBaseUrl}/accounts/${encodeURIComponent(input.accountId)}/workers/services/${encodeURIComponent(input.workerName)}`,
      {
        headers: { Authorization: `Bearer ${input.token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      },
    );
  } catch (error) {
    return retry(error instanceof Error ? error.message : String(error));
  }
  if (response.status === 404) {
    return {
      error: [
        `deploy: the Worker "${input.workerName}" that Workers Builds is connected to does not exist in account ${input.accountId}.`,
        'Reconnect this repository to a Worker under Settings > Build in the Cloudflare dashboard, then retry the build.',
        'Nothing was built or deployed.',
      ].join('\n'),
    };
  }
  if (response.status === 401 || response.status === 403) {
    return {
      error: [
        `deploy: the Cloudflare API token cannot read the Worker "${input.workerName}" (HTTP ${response.status}).`,
        'Give the token Workers Scripts: Edit in My Profile > API Tokens, or choose a token that has it in your Worker under Settings > Build > API token. Then retry the build.',
        'Nothing was built or deployed.',
      ].join('\n'),
    };
  }
  if (!response.ok) {
    return retry(`Cloudflare API returned HTTP ${response.status}.`);
  }
  let tag: unknown;
  try {
    const body = await response.json<{
      result?: { default_environment?: { script?: { tag?: unknown } } };
    }>();
    tag = body.result?.default_environment?.script?.tag;
  } catch {
    tag = undefined;
  }
  if (typeof tag !== 'string' || tag.length === 0) {
    return retry('Cloudflare API returned no Worker tag.');
  }
  if (tag !== matchTag) {
    return {
      error: [
        `deploy: Workers Builds did not allow this build to deploy the Worker "${input.workerName}". This happens in preview builds, which void deploy does not support yet.`,
        'Clear Enable Preview Builds under Settings > Build > Branch control in your Worker. For a production build, retry it.',
        'Nothing was built or deployed.',
      ].join('\n'),
    };
  }
  try {
    return {
      workerTag: tag,
      placeholderVersionId: await readWorkersBuildsPlaceholderVersion({
        workerName: input.workerName,
        accountId: input.accountId,
        apiBaseUrl: input.apiBaseUrl,
        token: input.token,
        fetchImpl: input.fetchImpl,
      }),
    };
  } catch (error) {
    if (error instanceof WorkersBuildsReadError) {
      return retry(`could not check whether it is still the placeholder Worker: ${error.message}`);
    }
    throw error;
  }
}

/**
 * Prove again, right before activation, that the Worker is still the placeholder that preflight
 * found, since the build takes minutes. Returns an error message when it changed.
 */
export async function reconfirmWorkersBuildsPlaceholder(input: {
  placeholderVersionId: string | null;
  workerName: string;
  accountId: string;
  apiBaseUrl: string;
  token: string | undefined;
  fetchImpl?: typeof fetch;
}): Promise<string | null> {
  if (!input.placeholderVersionId) {
    return null;
  }
  let current: string | null = null;
  if (input.token) {
    try {
      current = await readWorkersBuildsPlaceholderVersion({
        workerName: input.workerName,
        accountId: input.accountId,
        apiBaseUrl: input.apiBaseUrl,
        token: input.token,
        fetchImpl: input.fetchImpl,
      });
    } catch (error) {
      if (!(error instanceof WorkersBuildsReadError)) {
        throw error;
      }
      return [
        `deploy: could not check that the Worker "${input.workerName}" is still the placeholder Worker that Cloudflare created: ${error.message}`,
        'Retry the build. The Worker was not deployed.',
      ].join('\n');
    }
  }
  if (current === input.placeholderVersionId) {
    return null;
  }
  return [
    `deploy: the Worker "${input.workerName}" changed during the build, so it is no longer the placeholder Worker that Cloudflare created.`,
    'Retry the build. The Worker was not deployed.',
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
 *
 * Workers Builds reads these entries only after the deploy command succeeds, and records a
 * version only when `worker_tag` and `version_id` are set. `worker_name_overridden` stays false:
 * true makes Workers Builds open a pull request that renames the Worker in a Wrangler config.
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
