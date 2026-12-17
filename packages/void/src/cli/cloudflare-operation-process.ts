#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { setGlobalProxyFromEnv } from 'node:http';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
/**
 * Execute the typed Cloudflare operations that still need the pinned provider CLI: Worker
 * uploads, trigger deploys, and deployment and version history. Every other operation runs
 * in-process through cloudflare-executor.ts. Captured results use one structured envelope.
 */
import {
  cloudflareVersionMessageReference,
  cloudflareWorkerSettingsFromSnapshot,
} from '@void/deploy-cloudflare';
import type {
  CloudflareCommandResult as Result,
  CloudflareOperation,
} from '@void/deploy-cloudflare';
import { parse } from 'jsonc-parser';
import { dirname, join, resolve } from 'pathslash';
import { CF_VERSION_SOURCE_MAX_OUTPUT_BYTES, readCfUploadOutput } from './cf-command-values.ts';
import { getCfCliVersion, getVoidUserAgent } from './cf-user-agent.ts';
import { withCloudflareVersionMessage } from './cf-version-message.ts';
import { publishCloudflareWorkerSettings } from './cf-worker-settings.ts';
import { platformWorkerUploadAttribution } from './platform-worker-user-agent.ts';

type Json = Record<string, unknown>;

const cf = join(dirname(fileURLToPath(import.meta.resolve('cf/package.json'))), 'bin', 'cf');
const operation = (() => {
  try {
    const argument = process.argv[2];
    const fileFlag = '--operation-file=';
    const encoded = argument?.startsWith(fileFlag)
      ? readFileSync(argument.slice(fileFlag.length), 'utf8')
      : argument;
    const parsed: unknown = JSON.parse(encoded ?? 'null');
    return parsed;
  } catch {
    return null;
  }
})() as CloudflareOperation;
// This dedicated transport process uses the same OAuth store for login,
// deployment, and ancillary API calls. API-token overrides still win.
process.env.CLOUDFLARE_AUTH_USE_KEYRING ??= 'true';
// Proxy configuration is scoped to this disposable transport process.
if (hasProxyEnvironment(process.env)) {
  setGlobalProxyFromEnv();
}

function hasProxyEnvironment(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.HTTP_PROXY || env.HTTPS_PROXY || env.http_proxy || env.https_proxy);
}

function apiBaseUrl(): string {
  return (process.env.CLOUDFLARE_API_BASE_URL ?? 'https://api.cloudflare.com/client/v4').replace(
    /\/$/,
    '',
  );
}

function cfEnvironment(): NodeJS.ProcessEnv {
  // The pinned bin otherwise delegates to any cf installed by the project.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CF_DELEGATION: '1',
    CLI_VERSION: getCfCliVersion(
      operation.type === 'versions.upload' || operation.type === 'worker.deploy'
        ? platformWorkerUploadAttribution(config())
        : undefined,
    ),
    CF_SEND_TELEMETRY: 'false',
    CF_NO_OSC_PROGRESS: '1',
    CLOUDFLARE_AUTH_USE_KEYRING: process.env.CLOUDFLARE_AUTH_USE_KEYRING,
  };
  // cf uses Node's built-in fetch for API operations. Node does not consult
  // HTTP(S)_PROXY for fetch unless its environment proxy support is enabled.
  // Match the proxy handling of our direct API reads below.
  if (hasProxyEnvironment(env)) {
    env.NODE_USE_ENV_PROXY = '1';
  }
  for (const [canonical, alias] of [
    ['CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN'],
    ['CLOUDFLARE_API_KEY', 'CF_API_KEY'],
    ['CLOUDFLARE_EMAIL', 'CF_EMAIL'],
    ['CLOUDFLARE_ACCOUNT_ID', 'CF_ACCOUNT_ID'],
  ]) {
    if (!env[canonical] && env[alias]) {
      env[canonical] = env[alias];
    }
  }
  return env;
}

function result(status: number, stdout = '', stderr = '', data?: unknown): Result {
  const code = /\[(?:code:\s*)?(\d{4,})\]/.exec(stderr);
  const errorCode = code ? Number(code[1]) : undefined;
  return {
    status,
    stdout,
    stderr,
    ...(data !== undefined ? { data } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...([10_006, 10_007, 10_090].includes(errorCode ?? 0) ? { failure: 'not-found' as const } : {}),
  };
}

function runCf(
  command: Array<string>,
  {
    cwd = process.cwd(),
    timeoutMs,
    maxOutputBytes = 32 * 1024 * 1024,
    interactive = false,
  }: {
    cwd?: string;
    timeoutMs?: number;
    maxOutputBytes?: number;
    interactive?: boolean;
  } = {},
): Result {
  const env = cfEnvironment();
  env.CF_QUIET = '1';
  const child = spawnSync(process.execPath, [cf, ...command], {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    maxBuffer: maxOutputBytes,
    timeout: timeoutMs,
    // An interactive command shares this process's terminal, so cf can ask there.
    stdio: interactive ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
  const stderr = [
    child.stderr || '',
    child.error?.message || '',
    child.signal ? `Cloudflare CLI terminated by ${child.signal}.` : '',
  ]
    .filter(Boolean)
    .join('\n')
    .replaceAll(/\[(\d{4,})\]/g, '[code: $1]');
  if (child.signal || child.error || child.status === null) {
    return {
      status: 1,
      stdout: '',
      stderr,
      signal: child.signal,
      error:
        child.error?.message ??
        (child.signal ? undefined : 'Cloudflare CLI did not report an exit status.'),
    };
  }
  return result(child.status, child.stdout ?? '', stderr);
}

async function withBuildOutput(
  raw: Json,
  sourceMain: string | null,
  action: (directory: string, annotation: string | undefined) => Result,
  options: { message?: string; deferWorkflowSchedules?: ReadonlyArray<string> } = {},
): Promise<Result> {
  const scratch = mkdtempSync(join(tmpdir(), 'void-cf-command-'));
  try {
    const main = 'index.js';
    if (sourceMain) {
      copyFileSync(sourceMain, join(scratch, main));
    } else {
      const { VOID_SECRET_DRAFT_SOURCE } = await import('@void/deploy-cloudflare');
      writeFileSync(join(scratch, main), VOID_SECRET_DRAFT_SOURCE);
    }
    writeFileSync(
      join(scratch, 'wrangler.json'),
      JSON.stringify({ ...raw, main, compatibility_date: raw.compatibility_date ?? '2025-01-01' }),
      { mode: 0o600 },
    );
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? raw.account_id;
    if (typeof accountId !== 'string' || !accountId) {
      throw new Error('Cloudflare account is not pinned for Worker deployment.');
    }
    const { prepareCfBuildOutput } = await import('./cf-build-output.ts');
    const output = await prepareCfBuildOutput(scratch, accountId);
    if (!output) {
      throw new Error('Could not prepare the Cloudflare Worker build output.');
    }
    try {
      return await withCloudflareVersionMessage(
        output.directory,
        options,
        async (directory, annotation) => {
          await assertExistingProvisionableResources(directory, accountId);
          return action(directory, annotation);
        },
      );
    } finally {
      await output.dispose();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// oxlint-disable-next-line quality/no-unknown-returns -- Each command validates the JSON fields it reads.
function parsedJson(value: string): unknown {
  return JSON.parse(value) as unknown;
}

function object(value: unknown): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Cloudflare returned an unexpected response.');
  }
  return value as Json;
}

function configPath(): string | undefined {
  return 'configPath' in operation ? operation.configPath : undefined;
}
function config(): Json {
  const path = configPath();
  if (!path) {
    throw new Error('Cloudflare config path is required for this operation.');
  }
  return object(parse(readFileSync(path, 'utf8')));
}
function workerName(): string {
  const name = ('workerName' in operation ? operation.workerName : undefined) ?? config().name;
  if (typeof name !== 'string' || !name) {
    throw new Error('Cloudflare Worker name is missing from the generated config.');
  }
  return name;
}

function cleanJson<Output>(command: Array<string>, transform?: (value: unknown) => Output): Result {
  const called = runCf(command);
  if (called.status !== 0 || !transform) {
    return called;
  }
  return result(0, `${JSON.stringify(transform(parsedJson(called.stdout)))}\n`, called.stderr);
}

function accountId(): string {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? config().account_id;
  if (typeof accountId !== 'string' || !accountId) {
    throw new Error('Cloudflare account is not pinned for API inspection.');
  }
  return accountId;
}

/** Account API reads and trigger replacements use the same pinned credentials and request bounds. */
function fetchCloudflareResource(
  url: string,
  headers: Record<string, string>,
  replacement?: unknown,
): Promise<Response> {
  return fetch(url, {
    method: replacement === undefined ? 'GET' : 'PUT',
    headers:
      replacement === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(replacement),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
}

async function cloudflareApiGet(
  path: string,
  failure: string,
  extraHeaders: Record<string, string> = {},
): Promise<Json> {
  const url = `${apiBaseUrl()}${path}`;
  const response = await fetchCloudflareResource(url, { ...(await apiHeaders()), ...extraHeaders });
  const body = object(await response.json());
  if (!response.ok || body.success !== true) {
    throw new Error(`${failure} (HTTP ${response.status})`);
  }
  return body;
}

async function assertExistingProvisionableResources(
  directory: string,
  account: string,
): Promise<void> {
  // cf 1.0.0-beta.5 turns on Wrangler's automatic provisioning for every
  // prebuilt upload, with no exposed flag to turn it off. A named R2 bucket,
  // Queue, or dispatch namespace may otherwise be created during an upload.
  const { readBuildOutput } = await import('@cloudflare/build-output-utils');
  const built = await readBuildOutput(directory);
  const bindings = built.workers.default.config.env ?? {};
  const queueNames = new Set<string>();
  const accountPath = `/accounts/${encodeURIComponent(account)}`;
  for (const [bindingName, value] of Object.entries(bindings)) {
    const binding = object(value);
    const identifier = (key: string): string => {
      const id = binding[key];
      if (typeof id !== 'string' || !id) {
        throw new Error(
          `Cloudflare binding ${bindingName} has no ${key}; refusing automatic provisioning.`,
        );
      }
      return id;
    };
    if (binding.type === 'kv' || binding.type === 'd1') {
      identifier('id');
    } else if (binding.type === 'r2') {
      const name = identifier('name');
      const jurisdiction = binding.jurisdiction;
      if (jurisdiction !== undefined && typeof jurisdiction !== 'string') {
        throw new Error(`Cloudflare R2 binding ${bindingName} has an invalid jurisdiction.`);
      }
      await cloudflareApiGet(
        `${accountPath}/r2/buckets/${encodeURIComponent(name)}`,
        `Cloudflare R2 bucket ${name} is unavailable; refusing automatic provisioning.`,
        jurisdiction ? { 'cf-r2-jurisdiction': jurisdiction } : {},
      );
    } else if (binding.type === 'queue') {
      queueNames.add(identifier('name'));
    } else if (binding.type === 'dispatch-namespace') {
      const name = identifier('namespace');
      await cloudflareApiGet(
        `${accountPath}/workers/dispatch/namespaces/${encodeURIComponent(name)}`,
        `Cloudflare dispatch namespace ${name} is unavailable; refusing automatic provisioning.`,
      );
    } else if (binding.type === 'ai-search-namespace') {
      const name = identifier('namespace');
      await cloudflareApiGet(
        `${accountPath}/ai-search/namespaces/${encodeURIComponent(name)}`,
        `Cloudflare AI Search namespace ${name} is unavailable; refusing automatic provisioning.`,
      );
    } else if (binding.type === 'agent-memory') {
      const name = identifier('namespace');
      await cloudflareApiGet(
        `${accountPath}/agent-memory/namespaces/${encodeURIComponent(name)}`,
        `Cloudflare Agent Memory namespace ${name} is unavailable; refusing automatic provisioning.`,
      );
    } else if (binding.type === 'flagship') {
      identifier('id');
    }
  }
  if (queueNames.size > 0) {
    const existing = new Set((await readAllQueues()).map((queue) => queue.queue_name));
    for (const name of queueNames) {
      if (!existing.has(name)) {
        throw new Error(
          `Cloudflare Queue ${name} is unavailable; refusing automatic provisioning.`,
        );
      }
    }
  }
}

async function readVersionResources(worker: string, versionId: string): Promise<Json> {
  const body = await cloudflareApiGet(
    `/accounts/${encodeURIComponent(accountId())}/workers/scripts/${encodeURIComponent(worker)}/versions/${encodeURIComponent(versionId)}`,
    'Cloudflare did not return Worker version resources.',
  );
  const resources = object(object(body.result).resources);
  if (!Array.isArray(resources.bindings) || !resources.script || !resources.script_runtime) {
    throw new Error('Cloudflare Worker version resources were incomplete.');
  }
  return resources;
}

let cachedApiHeaders: Promise<Record<string, string>> | undefined;

/** This process runs one operation, so the credential is read once. */
function apiHeaders(): Promise<Record<string, string>> {
  cachedApiHeaders ??= readApiHeaders();
  return cachedApiHeaders;
}

async function readApiHeaders(): Promise<Record<string, string>> {
  const key = process.env.CLOUDFLARE_API_KEY ?? process.env.CF_API_KEY;
  const email = process.env.CLOUDFLARE_EMAIL ?? process.env.CF_EMAIL;
  // Prefer an API token, as cf does, so direct requests use the same credential as cf commands.
  const token = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN;
  if (key && email && !token) {
    return { 'User-Agent': getVoidUserAgent(), 'X-Auth-Key': key, 'X-Auth-Email': email };
  }
  const credential = await sessionCredential();
  if (!('token' in credential)) {
    throw new Error('Cloudflare session bearer is unavailable.');
  }
  return { 'User-Agent': getVoidUserAgent(), Authorization: `Bearer ${credential.token}` };
}

const NO_OAUTH_BEARER = 'Cloudflare session has no OAuth bearer.';

async function sessionCredential(): Promise<
  { type: 'oauth' | 'api_token'; token: string } | { failure: string }
> {
  const token = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN;
  if (token) {
    return { type: 'api_token', token };
  }
  const identity = runCf(['auth', 'whoami']);
  if (identity.status !== 0) {
    // Forward cf's own reason; the parent scrubs and bounds it before showing it.
    return {
      failure: [
        `cf auth whoami exited with code ${String(identity.status)}.`,
        identity.stderr.trim(),
      ]
        .filter(Boolean)
        .join('\n'),
    };
  }
  const state = object(parsedJson(identity.stdout));
  if (state.authenticated !== true || state.tokenValid !== true) {
    return { failure: NO_OAUTH_BEARER };
  }
  const { readCfSessionCredential } = await import('./cf-session.ts');
  const credential = readCfSessionCredential(process.cwd(), state);
  return credential ? { type: 'oauth', token: credential } : { failure: NO_OAUTH_BEARER };
}

async function readAllQueues(): Promise<Array<Json>> {
  // cf queues list has no page option, so read the API's paginated response directly.
  const queues: Array<Json> = [];
  const seen = new Set<string>();
  for (let page = 1; page <= 1000; page++) {
    const body = await cloudflareApiGet(
      `/accounts/${encodeURIComponent(accountId())}/queues?page=${page}`,
      'Cloudflare did not return the Queue list.',
    );
    const entries = body.result;
    const info = object(body.result_info);
    if (
      !Array.isArray(entries) ||
      !Number.isSafeInteger(info.page) ||
      info.page !== page ||
      !Number.isSafeInteger(info.total_pages) ||
      (info.total_pages as number) < 0 ||
      (info.total_pages as number) > 1000
    ) {
      throw new Error('Cloudflare returned incomplete Queue pagination.');
    }
    for (const entry of entries) {
      const queue = object(entry);
      if (
        typeof queue.queue_id !== 'string' ||
        typeof queue.queue_name !== 'string' ||
        seen.has(queue.queue_id)
      ) {
        throw new Error('Cloudflare returned an invalid Queue list.');
      }
      seen.add(queue.queue_id);
      queues.push(queue);
    }
    if (page >= (info.total_pages as number)) {
      return queues;
    }
  }
  throw new Error('Cloudflare Queue list exceeded the supported page limit.');
}

async function workerHistory(): Promise<Result> {
  const worker = workerName();
  switch (operation.type) {
    case 'deployments.status':
    case 'deployments.list': {
      const called = runCf(['workers', 'deployments', 'list', '--worker', worker]);
      if (called.status !== 0) {
        return called;
      }
      const deployments = object(parsedJson(called.stdout)).deployments;
      if (!Array.isArray(deployments)) {
        throw new Error('Worker deployments were malformed.');
      }
      return operation.type === 'deployments.list'
        ? result(0, '', called.stderr, deployments)
        : deployments[0]
          ? result(0, '', called.stderr, deployments[0])
          : result(1, '', 'Worker has no active deployment.');
    }
    case 'versions.list':
      return cleanJson(['workers', 'versions', 'list', '--worker-id', worker], (value) => {
        if (!Array.isArray(value)) {
          throw new Error('Worker versions were malformed.');
        }
        return value.map((entry) => {
          const version = object(entry);
          return { ...version, metadata: { created_on: version.created_on } };
        });
      });
    case 'versions.view': {
      const versionId = operation.versionId;
      const called = runCf(
        [
          'workers',
          'versions',
          'get',
          versionId,
          '--worker-id',
          worker,
          ...(operation.includeSource ? ['--include', 'modules'] : []),
        ],
        operation.includeSource
          ? { timeoutMs: 30_000, maxOutputBytes: CF_VERSION_SOURCE_MAX_OUTPUT_BYTES }
          : undefined,
      );
      if (called.status !== 0) {
        return called;
      }
      const version = object(parsedJson(called.stdout));
      const bindings = version.bindings === undefined ? [] : version.bindings;
      if (version.id !== versionId || !Array.isArray(bindings)) {
        throw new Error('Worker version bindings were malformed.');
      }
      if (operation.includeSource) {
        return result(0, '', called.stderr, { ...version, bindings });
      }
      const resources = await readVersionResources(worker, versionId);
      return result(0, '', called.stderr, { ...version, bindings, resources });
    }
    case 'versions.deploy': {
      const versions = operation.versions.map((value) => ({
        version_id: value.versionId,
        percentage: value.percentage,
      }));
      if (
        !versions.length ||
        versions.some(
          (value) =>
            !/^[-a-f\d]{36}$/i.test(value.version_id) ||
            !Number.isFinite(value.percentage) ||
            value.percentage < 0 ||
            value.percentage > 100,
        ) ||
        Math.abs(versions.reduce((sum, value) => sum + value.percentage, 0) - 100) > 0.001
      ) {
        throw new Error('Cloudflare deployment percentages must total 100.');
      }
      return runCf([
        'workers',
        'deployments',
        'create',
        '--worker',
        worker,
        '--body',
        JSON.stringify({
          strategy: 'percentage',
          versions,
          ...(operation.message
            ? {
                annotations: {
                  'workers/message':
                    cloudflareVersionMessageReference(operation.message) ?? operation.message,
                },
              }
            : {}),
        }),
        ...(operation.bypassDeploymentChecks ? ['--bypass-deployment-checks'] : []),
      ]);
    }
    default:
      throw new Error('Unsupported Cloudflare Worker history operation.');
  }
}

async function workerChanges(): Promise<Result> {
  const raw = config();
  const name = workerName();
  if (raw.name !== name) {
    throw new Error('Cloudflare Worker target changed.');
  }
  if (operation.type === 'triggers.deploy') {
    const deployed = await withBuildOutput(raw, null, (directory) =>
      runCf(['workers', 'triggers', 'deploy', '--prebuilt'], { cwd: directory }),
    );
    const settings = deployed.status === 0 ? cloudflareWorkerSettingsFromSnapshot(raw) : null;
    if (settings) {
      await publishCloudflareWorkerSettings({
        apiBaseUrl: apiBaseUrl(),
        accountId: accountId(),
        workerName: name,
        settings,
        headers: await apiHeaders(),
      });
    }
    return deployed;
  }
  if (operation.type === 'versions.upload' || operation.type === 'worker.deploy') {
    const path = configPath();
    if (!path) {
      throw new Error('Cloudflare Worker upload requires a configuration path.');
    }
    if (typeof raw.main !== 'string' || !raw.main || raw.no_bundle !== true) {
      throw new Error('Cloudflare Worker upload requires a prebuilt platform Worker.');
    }
    const source = resolve(dirname(path), raw.main);
    const request = operation;
    const called = await withBuildOutput(
      raw,
      source,
      (directory, annotation) =>
        runCf(
          [
            ...(request.type === 'worker.deploy' ? ['deploy'] : ['workers', 'versions', 'create']),
            '--prebuilt',
            // One argv item, so a message that starts with "-" is not read as a flag.
            ...(annotation ? [`--message=${annotation}`] : []),
            ...(request.secretsFilePath ? ['--secrets-file', request.secretsFilePath] : []),
          ],
          { cwd: directory, interactive: request.interactive === true },
        ),
      request,
    );
    // cf wrote an interactive upload to the terminal, so only its exit status is known.
    if (called.status !== 0 || request.interactive === true) {
      return called;
    }
    // cf renders uploads for the terminal; decode once at the process boundary.
    // Callers receive an identity and URLs, never a fabricated CLI transcript.
    let uploaded: Json = {};
    try {
      uploaded = object(parsedJson(called.stdout));
    } catch {
      /* Human upload presentation. */
    }
    const printed = readCfUploadOutput(called);
    const versionId = uploaded.version_id ?? uploaded.id ?? uploaded.versionId ?? printed.versionId;
    if (typeof versionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(versionId)) {
      throw new Error('Cloudflare did not return the uploaded Worker version ID.');
    }
    const previewUrl =
      typeof uploaded.preview_url === 'string' ? uploaded.preview_url : printed.previewUrl;
    const workersDevUrl =
      typeof uploaded.workers_dev_url === 'string'
        ? uploaded.workers_dev_url
        : printed.workersDevUrl;
    return result(0, '', called.stderr, {
      versionId,
      ...(previewUrl ? { previewUrl } : {}),
      ...(workersDevUrl ? { workersDevUrl } : {}),
    });
  }
  throw new Error('Unsupported Cloudflare Worker operation.');
}

async function main(): Promise<Result> {
  if (process.argv.length !== 3) {
    throw new Error('Exactly one typed Cloudflare operation is required.');
  }
  if (!operation || typeof operation !== 'object' || typeof operation.type !== 'string') {
    throw new Error('Cloudflare operation is required.');
  }
  switch (operation.type) {
    case 'deployments.status':
    case 'deployments.list':
    case 'versions.list':
    case 'versions.view':
    case 'versions.deploy':
      return workerHistory();
    case 'triggers.deploy':
    case 'worker.deploy':
    case 'versions.upload':
      return workerChanges();
    default:
      // Every other operation runs in-process (cloudflare-executor.ts); Previews deploy from
      // the prepared Build Output.
      throw new Error(`Cloudflare operation ${operation.type} does not run in this process.`);
  }
}

// An interactive upload writes to the terminal, not a result envelope.
const terminalOperation =
  (operation?.type === 'versions.upload' || operation?.type === 'worker.deploy') &&
  operation.interactive === true;
try {
  const output = await main();
  if (!terminalOperation) {
    let data = output.data;
    let humanOutput = '';
    if (data === undefined && output.stdout.trim()) {
      try {
        data = parsedJson(output.stdout);
      } catch {
        humanOutput = output.stdout;
      }
    }
    process.stdout.write(
      JSON.stringify({
        operationResult: 1,
        ...(output.signal ? { signal: output.signal } : {}),
        ...(output.error ? { error: output.error } : {}),
        ...(data !== undefined ? { data } : {}),
        ...(output.errorCode !== undefined ? { errorCode: output.errorCode } : {}),
        ...(output.failure ? { failure: output.failure } : {}),
        ...(output.stderr ? { errors: [{ code: output.errorCode, message: output.stderr }] } : {}),
        ...(humanOutput ? { output: humanOutput } : {}),
      }) + '\n',
    );
  }
  if (output.stderr) {
    process.stderr.write(output.stderr);
  }
  process.exitCode = output.status;
} catch (error) {
  const message = error instanceof Error ? error.message : 'Cloudflare operation failed.';
  if (!terminalOperation) {
    process.stdout.write(JSON.stringify({ operationResult: 1, errors: [{ message }] }) + '\n');
  }
  process.stderr.write(message);
  process.exitCode = 1;
}
