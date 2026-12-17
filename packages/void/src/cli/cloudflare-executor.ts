import { readFileSync, writeFileSync } from 'node:fs';
import { setGlobalProxyFromEnv } from 'node:http';
/**
 * Run typed Cloudflare operations in-process against the REST API, reporting each one the way
 * the `cf` operation child does, so deploy logic reads one result shape whichever runs it.
 */
import { VOID_SECRET_DRAFT_MESSAGE, VOID_SECRET_DRAFT_SOURCE } from '@void/deploy-cloudflare';
import type { CloudflareCommandResult, CloudflareOperation } from '@void/deploy-cloudflare';
import {
  CloudflareApiError,
  apiPath,
  cloudflareBearerAuth,
  createCloudflareApi,
} from '@void/deploy-cloudflare/api';
import type { CloudflareApi, CloudflareApiAuth } from '@void/deploy-cloudflare/api';
import { setFlagValue } from '@void/deploy-cloudflare/flags';
import { parse } from 'jsonc-parser';
import { resolve } from 'pathslash';
import { workflowSettingsFit } from '../workflows/limits.ts';
import { isD1Bookmark } from './cf-command-values.ts';
import { importD1SqlFile } from './cf-d1-import.ts';
import { getVoidUserAgent } from './cf-user-agent.ts';
import { applyD1Migrations, listPendingD1Migrations } from './cloudflare-d1-migrations.ts';
import {
  cloudflareOperationTimeoutMessage,
  cloudflareOperationTimeoutMs,
  remainingCloudflareTimeMs,
} from './cloudflare-operation-timeout.ts';
import { readCloudflareCredentials, runCloudflareAuthOperation } from './cloudflare-session.ts';
import { normalizeD1SqlLineEndings } from './d1-sql-line-endings.ts';
import { Buffer } from './node-buffer.ts';
import { resolvePinnedApiBaseUrl } from './provision.ts';
import { sanitizeTerminalLogText } from './terminal-log-text.ts';

type Json = Record<string, unknown>;

/** Where and as whom an operation runs. */
export type CloudflareExecution = Readonly<{
  /** The project root. Its cf profile holds the session. */
  root: string;
  /** The pinned account. Takes precedence over `CLOUDFLARE_ACCOUNT_ID` and the config's `account_id`. */
  accountId?: string;
  /** Defaults to `CLOUDFLARE_API_BASE_URL`, or the API for the compliance region. */
  apiBaseUrl?: string;
  /** A bearer that replaces every other credential, such as the platform operator's token. */
  apiToken?: string;
  /** Resolves relative config, SQL and migration paths. Defaults to `root`. */
  cwd?: string;
  /** Secret values and connection strings, never part of the operation itself. */
  input?: string;
  /** Write the diagnostic of a failure to the terminal unless the caller captures it. */
  capture: boolean;
}>;

/** Operations that still run in the `cf` child process until they move onto the API. */
type ChildProcessOperation = Extract<
  CloudflareOperation,
  {
    type:
      | 'versions.upload'
      | 'worker.deploy'
      | 'previews.deploy'
      | 'triggers.deploy'
      | 'deployments.status'
      | 'deployments.list'
      | 'versions.list'
      | 'versions.view'
      | 'versions.deploy';
  }
>;
type InProcessOperation = Exclude<CloudflareOperation, ChildProcessOperation>;

const CHILD_PROCESS_OPERATIONS: ReadonlySet<CloudflareOperation['type']> = new Set<
  ChildProcessOperation['type']
>([
  'versions.upload',
  'worker.deploy',
  'previews.deploy',
  'triggers.deploy',
  'deployments.status',
  'deployments.list',
  'versions.list',
  'versions.view',
  'versions.deploy',
]);

function isChildProcessOperation(
  operation: CloudflareOperation,
): operation is ChildProcessOperation {
  return CHILD_PROCESS_OPERATIONS.has(operation.type);
}

/** Cloudflare's codes for a missing R2 bucket and a missing Worker or deployment. */
const NOT_FOUND_CODES: ReadonlySet<number> = new Set([10_006, 10_007, 10_090]);

const AUTHENTICATION_REQUIRED =
  'Cloudflare authentication is required. Set CLOUDFLARE_API_TOKEN in CI, or run `void cloudflare login` in an interactive terminal.';

let proxyConfigured = false;

/**
 * Send API requests through `HTTP(S)_PROXY`, as the `cf` child did. Node's fetch ignores those
 * variables until told to read them, and the setting is process-wide.
 */
function applyProxyEnvironment(): void {
  if (proxyConfigured) {
    return;
  }
  proxyConfigured = true;
  const env = process.env;
  if (env.HTTP_PROXY || env.HTTPS_PROXY || env.http_proxy || env.https_proxy) {
    setGlobalProxyFromEnv();
  }
}

function succeeded(data?: unknown): CloudflareCommandResult {
  return { status: 0, stdout: '', stderr: '', ...(data === undefined ? {} : { data }) };
}

function failed(
  stderr: string,
  extra: Pick<CloudflareCommandResult, 'errorCode' | 'failure'> = {},
): CloudflareCommandResult {
  return {
    status: 1,
    stdout: '',
    stderr,
    ...extra,
    errors: [
      { ...(extra.errorCode === undefined ? {} : { code: extra.errorCode }), message: stderr },
    ],
  };
}

function notFound(stderr: string): CloudflareCommandResult {
  return failed(stderr, { failure: 'not-found' });
}

/** Each of Cloudflare's reasons with its code, as `cf` printed them. */
function cloudflareApiDiagnostic(error: CloudflareApiError): string {
  if (error.messages.length === 0) {
    return error.message;
  }
  return error.messages
    .map(({ code, message }) => (code ? `${message} [code: ${code}]` : message))
    .join('\n');
}

/** A refused request, reported as `cf` reported one: its code, and not-found for a missing resource. */
function refused(error: CloudflareApiError): CloudflareCommandResult {
  const errorCode = error.code;
  return failed(cloudflareApiDiagnostic(error), {
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(errorCode !== undefined && NOT_FOUND_CODES.has(errorCode)
      ? { failure: 'not-found' as const }
      : {}),
  });
}

/** An error that keeps the first few reasons Cloudflare gave, so the user can act on them. */
function cloudflareActionFailure(action: string, error: unknown): Error {
  if (!(error instanceof CloudflareApiError)) {
    return error instanceof Error ? error : new Error(String(error));
  }
  const reasons = error.messages
    .slice(0, 3)
    .map(({ code, message }) => `${code ? `code ${code}: ` : ''}${message.slice(0, 300)}`);
  return new Error(
    [`Cloudflare did not ${action} (HTTP ${error.status}).`, ...reasons].join('\n'),
    {
      cause: error,
    },
  );
}

function isJsonObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A JSON object from Cloudflare. Each caller validates the fields it reads. */
function object(value: unknown): Json {
  if (!isJsonObject(value)) {
    throw new Error('Cloudflare returned an unexpected response.');
  }
  return value;
}

/** One operation's view of its target: the generated config, the account and the API. */
class CloudflareOperationScope {
  readonly operation: InProcessOperation;
  readonly execution: CloudflareExecution;
  readonly cwd: string;
  readonly signal: AbortSignal;
  #api: Promise<{ api: CloudflareApi; auth: CloudflareApiAuth }> | undefined;

  constructor(operation: InProcessOperation, execution: CloudflareExecution, signal: AbortSignal) {
    this.operation = operation;
    this.execution = execution;
    this.cwd = execution.cwd ?? execution.root;
    this.signal = signal;
  }

  async #connect(): Promise<{ api: CloudflareApi; auth: CloudflareApiAuth }> {
    let auth: CloudflareApiAuth;
    if (this.execution.apiToken) {
      auth = cloudflareBearerAuth(this.execution.apiToken);
    } else {
      const credentials = await readCloudflareCredentials(this.execution.root);
      if (!credentials) {
        throw new Error(AUTHENTICATION_REQUIRED);
      }
      auth = credentials.auth;
    }
    applyProxyEnvironment();
    const api = createCloudflareApi({
      auth,
      baseUrl: (this.execution.apiBaseUrl ?? resolvePinnedApiBaseUrl()).replace(/\/+$/, ''),
      userAgent: getVoidUserAgent(),
    });
    return { api, auth };
  }

  async api(): Promise<CloudflareApi> {
    this.#api ??= this.#connect();
    return (await this.#api).api;
  }

  /** The request headers for uploads that bypass the API client. */
  async headers(): Promise<Record<string, string>> {
    this.#api ??= this.#connect();
    return { 'User-Agent': getVoidUserAgent(), ...(await (await this.#api).auth()) };
  }

  configPath(): string {
    const path = 'configPath' in this.operation ? this.operation.configPath : undefined;
    if (!path) {
      throw new Error('Cloudflare config path is required for this operation.');
    }
    return resolve(this.cwd, path);
  }

  config(): Json {
    return object(parse(readFileSync(this.configPath(), 'utf8')));
  }

  accountId(): string {
    const accountId =
      this.execution.accountId ||
      process.env.CLOUDFLARE_ACCOUNT_ID ||
      process.env.CF_ACCOUNT_ID ||
      this.config().account_id;
    if (typeof accountId !== 'string' || !accountId) {
      throw new Error('Cloudflare account is not pinned for this operation.');
    }
    return accountId;
  }

  workerName(): string {
    const name =
      ('workerName' in this.operation ? this.operation.workerName : undefined) ??
      this.config().name;
    if (typeof name !== 'string' || !name) {
      throw new Error('Cloudflare Worker name is missing from the generated config.');
    }
    return name;
  }

  async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    init: Omit<NonNullable<Parameters<CloudflareApi['request']>[2]>, 'signal'> = {},
  ): Promise<T> {
    return (await this.api()).request<T>(method, path, { ...init, signal: this.signal });
  }

  async list<T>(path: string, query?: Record<string, string>): Promise<Array<T>> {
    return (await this.api()).paginate<T>(path, {
      perPage: 100,
      maxPages: 100,
      signal: this.signal,
      ...(query ? { query } : {}),
    });
  }

  /** Record a created resource under its binding in the generated config. */
  updateBinding(section: string, binding: string, values: Json): void {
    const current = this.config();
    const previous: Array<unknown> = Array.isArray(current[section]) ? current[section] : [];
    const kept: Array<unknown> = [];
    let existing: Json | undefined;
    for (const entry of previous) {
      if (object(entry).binding === binding) {
        existing = object(entry);
      } else {
        kept.push(entry);
      }
    }
    current[section] = [...kept, { ...existing, binding, ...values }];
    writeFileSync(this.configPath(), `${JSON.stringify(current, null, 2)}\n`);
  }

  d1Database(token: string) {
    const entries = this.config().d1_databases;
    if (!Array.isArray(entries)) {
      throw new Error('D1 database binding is unavailable.');
    }
    const selected = entries
      .map(object)
      .find(
        (entry) =>
          entry.database_id === token || entry.database_name === token || entry.binding === token,
      );
    if (!selected || typeof selected.database_id !== 'string') {
      throw new Error('D1 database binding is unavailable.');
    }
    return {
      id: selected.database_id,
      dir: typeof selected.migrations_dir === 'string' ? selected.migrations_dir : './migrations',
      ...(typeof selected.migrations_pattern === 'string'
        ? { pattern: selected.migrations_pattern }
        : {}),
      table:
        typeof selected.migrations_table === 'string' ? selected.migrations_table : 'd1_migrations',
    };
  }

  /** Check the generated config still names the Worker and account this operation targets. */
  assertWorkerTarget(): string {
    const raw = this.config();
    const name = this.workerName();
    if (raw.name !== name) {
      throw new Error('Cloudflare Worker target changed.');
    }
    if (raw.account_id !== undefined && raw.account_id !== this.accountId()) {
      throw new Error('Cloudflare trigger target changed.');
    }
    return name;
  }
}

type AuthOperation = Extract<InProcessOperation, { type: `auth.${string}` }>;

async function auth(
  operation: AuthOperation,
  scope: CloudflareOperationScope,
): Promise<CloudflareCommandResult> {
  const { apiToken, apiBaseUrl, root } = scope.execution;
  // A pinned operator token is the session for every operation, including this one.
  if (operation.type === 'auth.token' && apiToken) {
    return succeeded({ type: 'api_token', token: apiToken });
  }
  return runCloudflareAuthOperation(root, operation, apiBaseUrl ? { apiBaseUrl } : {});
}

async function d1(
  operation: Extract<InProcessOperation, { type: `d1.${string}` }>,
  scope: CloudflareOperationScope,
): Promise<CloudflareCommandResult> {
  const databases = () => apiPath`/accounts/${scope.accountId()}/d1/database`;
  switch (operation.type) {
    case 'd1.info': {
      const list = await scope.list<unknown>(databases());
      const value = list.find((item) => object(item).name === operation.name);
      return value === undefined ? notFound('D1 database does not exist.') : succeeded(value);
    }
    case 'd1.create': {
      const database = object(
        await scope.request('POST', databases(), { json: { name: operation.name } }),
      );
      if (typeof database.uuid !== 'string') {
        throw new Error('D1 creation returned no database ID.');
      }
      scope.updateBinding('d1_databases', operation.binding, {
        database_name: operation.name,
        database_id: database.uuid,
      });
      return succeeded(database);
    }
    case 'd1.execute': {
      const database = scope.d1Database(operation.database);
      const source =
        operation.file !== undefined
          ? readFileSync(resolve(scope.cwd, operation.file), 'utf8')
          : operation.sql;
      // The query API fails on CRLF inside a trigger body.
      const sql = normalizeD1SqlLineEndings(source);
      return succeeded(
        await scope.request(
          'POST',
          apiPath`/accounts/${scope.accountId()}/d1/database/${database.id}/query`,
          { json: { sql } },
        ),
      );
    }
    case 'd1.import': {
      const database = scope.d1Database(operation.database);
      await importD1SqlFile({
        endpoint: `${(await scope.api()).baseUrl}${apiPath`/accounts/${scope.accountId()}/d1/database/${database.id}/import`}`,
        headers: await scope.headers(),
        file: resolve(scope.cwd, operation.file),
      });
      return succeeded([]);
    }
    case 'd1.migrations.list':
    case 'd1.migrations.apply': {
      const database = scope.d1Database(operation.database);
      const target = {
        api: await scope.api(),
        accountId: scope.accountId(),
        databaseId: database.id,
      };
      const source = {
        root: scope.cwd,
        dir: database.dir,
        table: database.table,
        ...(database.pattern ? { pattern: database.pattern } : {}),
      };
      if (operation.type === 'd1.migrations.apply') {
        await applyD1Migrations(target, source);
        return succeeded();
      }
      return succeeded({ pending: await listPendingD1Migrations(target, source) });
    }
    case 'd1.time-travel.bookmark': {
      const database = scope.d1Database(operation.database);
      const { bookmark } = object(
        await scope.request(
          'GET',
          apiPath`/accounts/${scope.accountId()}/d1/database/${database.id}/time_travel/bookmark`,
        ),
      );
      if (!isD1Bookmark(bookmark)) {
        throw new Error('D1 Time Travel bookmark was malformed.');
      }
      return succeeded({ bookmark });
    }
    case 'd1.time-travel.restore': {
      const database = scope.d1Database(operation.database);
      if ('bookmark' in operation.target && !isD1Bookmark(operation.target.bookmark)) {
        throw new Error('D1 Time Travel bookmark was malformed.');
      }
      const restored: unknown = await scope.request(
        'POST',
        apiPath`/accounts/${scope.accountId()}/d1/database/${database.id}/time_travel/restore`,
        { query: operation.target },
      );
      // The database is restored now, so a response without the previous bookmark is not a failure.
      const previous =
        restored && typeof restored === 'object' && 'previous_bookmark' in restored
          ? restored.previous_bookmark
          : undefined;
      return succeeded(isD1Bookmark(previous) ? { previousBookmark: previous } : {});
    }
  }
}

/**
 * Each consumer's Worker script name, or null for one that is not a Worker (HTTP pull).
 * Undefined when the list is incomplete or unreadable; only queue naming needs it.
 */
function queueConsumerWorkers(queue: Json): Array<string | null> | undefined {
  const consumers = queue.consumers;
  if (
    !Array.isArray(consumers) ||
    (queue.consumers_total_count !== undefined && queue.consumers_total_count !== consumers.length)
  ) {
    return undefined;
  }
  const workers: Array<string | null> = [];
  for (const entry of consumers) {
    const consumer = object(entry);
    const { script_name: scriptName, script } = consumer;
    // The same identity rules as consumer removal: any doubt leaves the list unread.
    if (
      (scriptName !== undefined && (typeof scriptName !== 'string' || !scriptName)) ||
      (script !== undefined && (typeof script !== 'string' || !script)) ||
      (scriptName !== undefined && script !== undefined && scriptName !== script)
    ) {
      return undefined;
    }
    const name = scriptName ?? script;
    if (typeof name === 'string' && (consumer.type === undefined || consumer.type === 'worker')) {
      workers.push(name);
    } else if (name === undefined && consumer.type === 'http_pull') {
      workers.push(null);
    } else {
      return undefined;
    }
  }
  return workers;
}

/** Every Queue in the account. Fails rather than return a list with gaps or duplicates. */
async function readAllQueues(scope: CloudflareOperationScope): Promise<Array<Json>> {
  const api = await scope.api();
  const queues: Array<Json> = [];
  const seen = new Set<string>();
  for (let page = 1; page <= 1000; page++) {
    const body = await api.requestEnvelope<unknown>(
      'GET',
      apiPath`/accounts/${scope.accountId()}/queues`,
      { query: { page }, signal: scope.signal },
    );
    const entries = body.result;
    const info = body.result_info;
    const totalPages = info?.total_pages;
    if (
      !Array.isArray(entries) ||
      info?.page !== page ||
      typeof totalPages !== 'number' ||
      !Number.isSafeInteger(totalPages) ||
      totalPages < 0 ||
      totalPages > 1000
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
    if (page >= totalPages) {
      return queues;
    }
  }
  throw new Error('Cloudflare Queue list exceeded the supported page limit.');
}

async function queues(
  operation: Extract<InProcessOperation, { type: `queues.${string}` }>,
  scope: CloudflareOperationScope,
): Promise<CloudflareCommandResult> {
  switch (operation.type) {
    case 'queues.create':
      return succeeded(
        await scope.request('POST', apiPath`/accounts/${scope.accountId()}/queues`, {
          json: { queue_name: operation.name },
        }),
      );
    case 'queues.info': {
      const queue = (await readAllQueues(scope)).find((item) => item.queue_name === operation.name);
      if (!queue) {
        return notFound('Cloudflare Queue does not exist.');
      }
      const consumers = queueConsumerWorkers(queue);
      return succeeded({
        id: queue.queue_id,
        name: queue.queue_name,
        ...(consumers ? { consumers } : {}),
      });
    }
    case 'queues.consumer.remove': {
      const queue = (await readAllQueues(scope)).find(
        (item) => item.queue_name === operation.queueName,
      );
      if (!queue || typeof queue.queue_id !== 'string') {
        return notFound('Cloudflare Queue does not exist.');
      }
      const consumersPath = apiPath`/accounts/${scope.accountId()}/queues/${queue.queue_id}/consumers`;
      const members = await scope.request<unknown>('GET', consumersPath);
      if (!Array.isArray(members)) {
        throw new Error('Queue consumer list was malformed.');
      }
      const matching: Array<Json> = [];
      for (const member of members) {
        const entry = object(member);
        const name = entry.script_name ?? entry.script;
        if (
          (entry.script_name !== undefined &&
            (typeof entry.script_name !== 'string' || !entry.script_name)) ||
          (entry.script !== undefined && (typeof entry.script !== 'string' || !entry.script)) ||
          (entry.script_name !== undefined &&
            entry.script !== undefined &&
            entry.script_name !== entry.script) ||
          (entry.type === 'worker' && name === undefined)
        ) {
          throw new Error('Queue consumer Worker identity is ambiguous.');
        }
        if (name === operation.workerName) {
          matching.push(entry);
        }
      }
      if (matching.length > 1) {
        throw new Error('Queue consumer Worker identity is ambiguous.');
      }
      for (const item of matching) {
        const consumerId = item.consumer_id;
        if (
          typeof consumerId !== 'string' ||
          !consumerId ||
          (item.type !== undefined && item.type !== 'worker')
        ) {
          throw new Error('Queue consumer ID or type is invalid.');
        }
        await scope.request('DELETE', `${consumersPath}${apiPath`/${consumerId}`}`);
      }
      return succeeded();
    }
  }
}

async function storage(
  operation: Extract<
    InProcessOperation,
    { type: `kv.${string}` | `r2.${string}` | 'hyperdrive.create' }
  >,
  scope: CloudflareOperationScope,
): Promise<CloudflareCommandResult> {
  const account = () => apiPath`/accounts/${scope.accountId()}`;
  switch (operation.type) {
    case 'kv.namespace.create': {
      const namespace = object(
        await scope.request('POST', `${account()}/storage/kv/namespaces`, {
          json: { title: operation.name },
        }),
      );
      if (typeof namespace.id !== 'string') {
        throw new Error('KV creation returned no namespace ID.');
      }
      scope.updateBinding('kv_namespaces', operation.binding, { id: namespace.id });
      return succeeded(namespace);
    }
    case 'r2.bucket.info':
      return succeeded(
        await scope.request('GET', `${account()}${apiPath`/r2/buckets/${operation.name}`}`),
      );
    case 'r2.bucket.create': {
      const bucket = await scope.request<unknown>('POST', `${account()}/r2/buckets`, {
        json: {
          name: operation.name,
          ...(operation.locationHint ? { locationHint: operation.locationHint } : {}),
          storageClass: 'Standard',
        },
      });
      scope.updateBinding('r2_buckets', operation.binding, { bucket_name: operation.name });
      return succeeded(bucket);
    }
    case 'hyperdrive.create': {
      const url = new URL(scope.execution.input ?? '');
      const name = operation.name;
      let created: Json;
      try {
        created = object(
          await scope.request('POST', `${account()}/hyperdrive/configs`, {
            json: {
              name,
              origin: {
                host: url.hostname,
                port: Number(url.port || (url.protocol.startsWith('mysql') ? 3306 : 5432)),
                database: decodeURIComponent(url.pathname.replace(/^\//, '')),
                scheme: url.protocol.replace(':', ''),
                user: decodeURIComponent(url.username),
                password: decodeURIComponent(url.password),
              },
            },
          }),
        );
      } catch (error) {
        // Cloudflare's reason can quote the connection string, password included.
        if (error instanceof CloudflareApiError) {
          return failed('Hyperdrive creation failed.');
        }
        throw error;
      }
      if (typeof created.id !== 'string') {
        throw new Error('Hyperdrive creation returned no ID.');
      }
      scope.updateBinding('hyperdrive', operation.binding, { id: created.id });
      return succeeded({ id: created.id, name });
    }
  }
}

/** The zone ID for exactly this domain name in the account, or undefined when it is not a zone. */
async function findZoneId(
  scope: CloudflareOperationScope,
  domain: string,
): Promise<string | undefined> {
  const name = domain.toLowerCase();
  const zones = await scope.request<Array<{ id: string; name: string }>>('GET', '/zones', {
    query: { name, 'account.id': scope.accountId() },
  });
  return zones.find((zone) => zone.name.toLowerCase() === name)?.id;
}

async function requireZoneId(scope: CloudflareOperationScope, domain: string): Promise<string> {
  const zone = await findZoneId(scope, domain);
  if (!zone) {
    throw new Error(`Zone not found: ${domain}`);
  }
  return zone;
}

/** The zone that holds a mail domain: the domain itself or its nearest parent that is a zone. */
async function emailZoneId(scope: CloudflareOperationScope, domain: string): Promise<string> {
  const labels = domain.split('.');
  for (let offset = 0; offset <= labels.length - 2; offset++) {
    const zone = await findZoneId(scope, labels.slice(offset).join('.'));
    if (zone) {
      return zone;
    }
  }
  throw new Error(`Cloudflare Email zone for ${domain} was not found.`);
}

async function email(
  operation: Extract<InProcessOperation, { type: `email.${string}` }>,
  scope: CloudflareOperationScope,
): Promise<CloudflareCommandResult> {
  const { domain } = operation;
  switch (operation.type) {
    case 'email.routing.settings': {
      const zone = await findZoneId(scope, domain);
      return succeeded(
        zone === undefined
          ? null
          : await scope.request('GET', apiPath`/zones/${zone}/email/routing`),
      );
    }
    case 'email.routing.enable': {
      const zone = await requireZoneId(scope, domain);
      return succeeded(
        await scope.request('POST', apiPath`/zones/${zone}/email/routing/dns`, {
          json: { name: domain },
        }),
      );
    }
    case 'email.routing.rules.list': {
      const zone = await requireZoneId(scope, domain);
      return succeeded(await scope.list(apiPath`/zones/${zone}/email/routing/rules`));
    }
    case 'email.sending.settings': {
      const zone = await emailZoneId(scope, domain);
      const subdomains = await scope.request<unknown>(
        'GET',
        apiPath`/zones/${zone}/email/sending/subdomains`,
      );
      if (!Array.isArray(subdomains)) {
        throw new Error('Email Sending subdomains were malformed.');
      }
      return succeeded(subdomains.map(object).find((item) => item.name === domain) ?? null);
    }
    case 'email.sending.enable': {
      const zone = await emailZoneId(scope, domain);
      return succeeded(
        await scope.request('POST', apiPath`/zones/${zone}/email/sending/subdomains`, {
          json: { name: domain },
        }),
      );
    }
  }
}

function workerWithoutDeploymentMessage(worker: string): string {
  return [
    `Cloudflare Worker "${worker}" exists but has no deployment, so Void cannot set its secrets.`,
    'If a deploy or secret command is running for this Worker, wait for it to finish and run this command again.',
    `Otherwise, run \`void deploy\` first. If the deploy stops because a required secret is missing, delete the Worker "${worker}" in the Cloudflare dashboard (Workers & Pages) and run this command again.`,
  ].join('\n');
}

/**
 * Set secrets on a Worker that has no deployed code yet.
 *
 * Cloudflare keeps secrets on deployed Worker versions, so the secrets go live inside an empty
 * placeholder that the first `void deploy` replaces. Deploy that placeholder only to a Worker this
 * command created: when a first `void deploy` or another secret command creates the Worker after
 * the 10007, a placeholder would replace that app or its secrets. The Worker create fails (409)
 * when the name is taken, and the placeholder and its secrets go live in one request.
 *
 * A Worker that exists without a deployment (another command is setting it up, or an earlier one
 * failed after the create) cannot tell those cases apart, so this fails with the recovery steps.
 */
async function setSecretsOnWorkerWithoutCode(
  scope: CloudflareOperationScope,
  worker: string,
  values: Record<string, string>,
  retry: () => Promise<CloudflareCommandResult>,
): Promise<CloudflareCommandResult> {
  const workers = apiPath`/accounts/${scope.accountId()}/workers/workers`;
  try {
    await scope.request('POST', workers, {
      json: { name: worker, subdomain: { enabled: false, previews_enabled: false } },
    });
  } catch (error) {
    if (!(error instanceof CloudflareApiError) || error.status !== 409) {
      throw cloudflareActionFailure('create the Worker', error);
    }
    const retried = await retry();
    // 10007 or 10013: the Worker still has no deployment.
    if (retried.status === 0 || (retried.errorCode !== 10_007 && retried.errorCode !== 10_013)) {
      return retried;
    }
    return failed(workerWithoutDeploymentMessage(worker));
  }
  try {
    await scope.request('POST', `${workers}${apiPath`/${worker}/versions`}`, {
      query: { deploy: true },
      json: {
        main_module: 'index.js',
        modules: [
          {
            name: 'index.js',
            content_type: 'application/javascript+module',
            content_base64: Buffer.from(VOID_SECRET_DRAFT_SOURCE).toString('base64'),
          },
        ],
        compatibility_date: scope.config().compatibility_date ?? '2025-01-01',
        bindings: Object.entries(values).map(([name, text]) => ({
          type: 'secret_text',
          name,
          text,
        })),
        annotations: { 'workers/message': VOID_SECRET_DRAFT_MESSAGE },
      },
    });
  } catch (error) {
    throw cloudflareActionFailure('deploy the secret placeholder', error);
  }
  return succeeded();
}

/** Run a request, reporting a refusal as a result so the caller can read its code. */
async function attempt(request: () => Promise<void>): Promise<CloudflareCommandResult> {
  try {
    await request();
    return succeeded();
  } catch (error) {
    if (error instanceof CloudflareApiError) {
      return refused(error);
    }
    throw error;
  }
}

async function secrets(
  operation: Extract<InProcessOperation, { type: `secret.${string}` }>,
  scope: CloudflareOperationScope,
): Promise<CloudflareCommandResult> {
  const worker = scope.workerName();
  const script = apiPath`/accounts/${scope.accountId()}/workers/scripts/${worker}`;
  // A Worker without code (10007) gets its secrets inside a placeholder deployment instead.
  const apply = async (
    values: Record<string, string>,
    request: () => Promise<void>,
  ): Promise<CloudflareCommandResult> => {
    const action = () => attempt(request);
    const first = await action();
    if (first.status === 0 || first.errorCode !== 10_007) {
      return first;
    }
    return setSecretsOnWorkerWithoutCode(scope, worker, values, action);
  };
  switch (operation.type) {
    case 'secret.list':
      return succeeded(await scope.request('GET', `${script}/secrets`));
    case 'secret.put': {
      // Callers may end the value with one newline, as a terminal prompt does.
      const value = (scope.execution.input ?? '').replace(/\n$/, '');
      return apply({ [operation.name]: value }, () =>
        scope.request('PUT', `${script}/secrets`, {
          json: { name: operation.name, type: 'secret_text', text: value },
        }),
      );
    }
    case 'secret.bulk': {
      const values = object(JSON.parse(scope.execution.input ?? 'null'));
      const texts: Record<string, string> = {};
      const patch: Record<string, { type: 'secret_text'; text: string }> = {};
      for (const [name, text] of Object.entries(values)) {
        if (typeof text !== 'string') {
          throw new Error('Secret values must be strings.');
        }
        texts[name] = text;
        patch[name] = { type: 'secret_text', text };
      }
      return apply(texts, () =>
        scope.request('PATCH', `${script}/secrets-bulk`, {
          rawBody: {
            body: JSON.stringify({ secrets: patch }),
            contentType: 'application/merge-patch+json',
          },
        }),
      );
    }
    case 'secret.delete':
      await scope.request('DELETE', `${script}${apiPath`/secrets/${operation.name}`}`);
      return succeeded();
  }
}

async function clearWorkflowSchedules(
  operation: Extract<InProcessOperation, { type: 'triggers.clear-workflow-schedules' }>,
  scope: CloudflareOperationScope,
): Promise<CloudflareCommandResult> {
  const { workerName: worker, workflowName: workflow, className } = operation;
  const path = apiPath`/accounts/${scope.accountId()}/workflows/${workflow}`;
  let active: Json;
  try {
    active = object(await scope.request('GET', path));
  } catch (error) {
    if (
      error instanceof CloudflareApiError &&
      error.status === 404 &&
      error.codes.includes(10_200)
    ) {
      return succeeded(false);
    }
    throw error;
  }
  if (
    active.name !== workflow ||
    typeof active.script_name !== 'string' ||
    typeof active.class_name !== 'string'
  ) {
    throw new Error(`Cloudflare returned an invalid owner for Workflow ${workflow}.`);
  }
  // The old name can have moved to another Worker or class since this version ran.
  if (
    active.script_name !== worker ||
    active.class_name !== className ||
    active.schedules === undefined
  ) {
    return succeeded(false);
  }
  if (!Array.isArray(active.schedules)) {
    throw new Error(`Cloudflare returned invalid schedules for Workflow ${workflow}.`);
  }
  if (operation.inspectOnly || !active.schedules.length) {
    return succeeded(active.schedules.length > 0);
  }
  try {
    await scope.request('PUT', path, {
      json: {
        script_name: worker,
        class_name: className,
        schedules: [],
        limits: operation.limits,
        concurrency: operation.concurrency,
        default_retention: operation.default_retention,
      },
    });
  } catch (error) {
    throw cloudflareActionFailure(`clear schedules for Cloudflare Workflow ${workflow}`, error);
  }
  return succeeded();
}

async function triggers(
  operation: Extract<InProcessOperation, { type: `triggers.${string}` }>,
  scope: CloudflareOperationScope,
): Promise<CloudflareCommandResult> {
  const name = scope.assertWorkerTarget();
  if (operation.type === 'triggers.clear-workflow-schedules') {
    return clearWorkflowSchedules(operation, scope);
  }
  const script = apiPath`/accounts/${scope.accountId()}/workers/scripts/${name}`;
  if (operation.type === 'triggers.clear-crons') {
    const { schedules } = object(await scope.request('PUT', `${script}/schedules`, { json: [] }));
    if (!Array.isArray(schedules) || schedules.length !== 0) {
      throw new Error('Cloudflare did not clear the Worker Cron Triggers.');
    }
    return succeeded();
  }
  await scope.request('PUT', `${script}/domains/records`, {
    json: {
      override_scope: true,
      override_existing_origin: false,
      override_existing_dns_record: false,
      origins: [],
    },
  });
  return succeeded();
}

/** Read one tail frame as text, whichever framing the WebSocket delivered. */
async function tailFrameText(data: unknown): Promise<string> {
  if (typeof data === 'string') {
    return data;
  }
  if (data instanceof Blob) {
    return data.text();
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(data);
  }
  throw new Error('Unsupported Cloudflare tail frame.');
}

/** Print one tail event. Request URLs, logs and exceptions carry visitor data, so control sequences are dropped. */
function printTailEvent(text: string): void {
  const event = object(JSON.parse(text));
  const detail = object(event.event ?? {});
  const request = object(detail.request ?? {});
  const prefix =
    typeof request.url === 'string'
      ? `${typeof request.method === 'string' ? request.method : 'GET'} ${request.url}`
      : typeof detail.queue === 'string'
        ? `Queue ${detail.queue}`
        : typeof detail.mailFrom === 'string'
          ? `Email from ${detail.mailFrom}`
          : 'Worker event';
  const outcome = typeof event.outcome === 'string' ? event.outcome : 'unknown';
  process.stdout.write(
    `${sanitizeTerminalLogText(prefix)} - ${outcome} @ ${new Date(Number(event.eventTimestamp)).toLocaleString()}\n`,
  );
  if (Array.isArray(event.logs)) {
    for (const entry of event.logs) {
      const line = object(entry);
      const message = Array.isArray(line.message) ? line.message.join(' ') : '';
      const level = typeof line.level === 'string' ? line.level : 'log';
      process.stdout.write(`  (${level}) ${sanitizeTerminalLogText(message)}\n`);
    }
  }
  if (Array.isArray(event.exceptions)) {
    for (const entry of event.exceptions) {
      const exception = object(entry);
      const name = typeof exception.name === 'string' ? exception.name : 'Error';
      const message = typeof exception.message === 'string' ? exception.message : '';
      process.stderr.write(`  ${sanitizeTerminalLogText(`${name}: ${message}`)}\n`);
    }
  }
}

/**
 * Stream a Worker's live events to the terminal through a tail session until the stream closes or
 * the user stops it. The session is deleted on the way out.
 */
async function tail(
  operation: Extract<InProcessOperation, { type: 'tail' }>,
  scope: CloudflareOperationScope,
): Promise<CloudflareCommandResult> {
  const worker = scope.workerName();
  const raw = scope.config();
  if (worker !== raw.name) {
    throw new Error('Cloudflare tail target is not pinned.');
  }
  const filters: Array<Json> = [];
  if (operation.search) {
    filters.push({ query: operation.search });
  }
  if (operation.versionId) {
    filters.push({ scriptVersion: operation.versionId });
  }
  if (operation.status === 'error') {
    filters.push({ outcome: ['exception', 'exceededCpu', 'exceededMemory', 'unknown'] });
  }
  const api = await scope.api();
  const tails = apiPath`/accounts/${scope.accountId()}/workers/scripts/${worker}/tails`;
  const stopped = new AbortController();
  let socket: WebSocket | undefined;
  let finish: (() => void) | undefined;
  const stop = () => {
    stopped.abort();
    socket?.close();
    finish?.();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let session: { id: string; url: string } | undefined;
  try {
    let created: Json;
    try {
      created = object(
        await api.request('POST', tails, { json: { filters }, signal: stopped.signal }),
      );
    } catch (error) {
      if (error instanceof CloudflareApiError) {
        return failed('Could not start the Cloudflare Worker tail.');
      }
      throw error;
    }
    if (typeof created.id !== 'string' || typeof created.url !== 'string') {
      throw new Error('Cloudflare Worker tail response was incomplete.');
    }
    session = { id: created.id, url: created.url };
    if (stopped.signal.aborted) {
      return succeeded();
    }
    const url = session.url;
    await new Promise<void>((resolveStream, rejectStream) => {
      finish = resolveStream;
      let printed = Promise.resolve();
      const connection = new WebSocket(url, 'trace-v1');
      socket = connection;
      connection.addEventListener('open', () => {
        connection.send(JSON.stringify({ debug: false }));
      });
      connection.addEventListener('message', (event) => {
        // Frames print in arrival order even when a Blob takes a turn to read.
        printed = printed
          .then(async () => printTailEvent(await tailFrameText(event.data)))
          .catch(() => {
            process.stderr.write('Cloudflare returned a malformed tail event.\n');
          });
      });
      connection.addEventListener('error', () =>
        rejectStream(new Error('Cloudflare Worker tail connection failed.')),
      );
      connection.addEventListener('close', () => void printed.then(resolveStream));
    });
  } catch (error) {
    if (stopped.signal.aborted) {
      return succeeded();
    }
    throw error;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    socket?.close();
    if (session) {
      await api
        .request('DELETE', `${tails}${apiPath`/${session.id}`}`, { deadlineMs: 5000 })
        .catch(() => {});
    }
    // Node's WebSocket can stay in CLOSING after the session is deleted, holding the process
    // open. Ctrl+C ends the command, as it did when the tail ran in its own process.
    if (stopped.signal.aborted) {
      process.exit(0);
    }
  }
  return succeeded();
}

async function accountReads(
  operation: Extract<
    InProcessOperation,
    {
      type: 'workflows.entitlement' | 'flagship.app.get' | 'flagship.flag.set' | 'previews.delete';
    }
  >,
  scope: CloudflareOperationScope,
): Promise<CloudflareCommandResult> {
  const account = apiPath`/accounts/${scope.accountId()}`;
  switch (operation.type) {
    case 'workflows.entitlement': {
      const entitlements = await scope.request<unknown>('GET', `${account}/entitlements`);
      if (!Array.isArray(entitlements)) {
        throw new Error('Cloudflare returned an invalid account entitlement list.');
      }
      const active = entitlements.map(object).filter((entry) => !entry.deleted_date);
      const allocation = (id: string) => {
        const entry = active.find((item) => item.id === id);
        return entry && object(entry.allocation);
      };
      const count = (id: string): number | undefined => {
        const limit = allocation(id);
        if (!limit) {
          return undefined;
        }
        if (
          limit.type !== 'max_count' ||
          typeof limit.value !== 'number' ||
          !Number.isSafeInteger(limit.value) ||
          limit.value < 0
        ) {
          throw new Error(`Cloudflare returned an invalid allocation for ${id}.`);
        }
        return limit.value;
      };
      const concurrency = count('workflows.max_concurrent_instances');
      const plan = allocation('workers.enabled');
      const paid =
        concurrency !== undefined
          ? concurrency >= 10_000
          : operation.fedramp || (plan?.type === 'bool' && plan.value === true);
      return succeeded(
        workflowSettingsFit(operation, {
          paid,
          concurrency,
          steps: count('workflows.max_step_count'),
        }),
      );
    }
    case 'flagship.app.get': {
      const { id } = object(
        await scope.request('GET', `${account}${apiPath`/flagship/apps/${operation.appId}`}`),
      );
      if (id !== operation.appId) {
        throw new Error('Cloudflare returned a different Flagship app ID.');
      }
      return succeeded(id);
    }
    case 'flagship.flag.set': {
      type FlagRequest = Parameters<typeof setFlagValue>[0];
      const app = `${account}${apiPath`/flagship/apps/${operation.appId}`}`;
      const request: FlagRequest = (path, init) =>
        scope.request<Awaited<ReturnType<FlagRequest>>>(
          init?.method === 'POST' || init?.method === 'PATCH' || init?.method === 'PUT'
            ? init.method
            : 'GET',
          `${app}${path}`,
          typeof init?.body === 'string'
            ? { rawBody: { body: init.body, contentType: 'application/json' } }
            : {},
        );
      await setFlagValue(request, operation.key, operation.value, {
        replaceDefinition: operation.replaceDefinition,
      });
      return succeeded();
    }
    case 'previews.delete':
      await scope.request(
        'DELETE',
        `${account}${apiPath`/workers/workers/${scope.workerName()}/previews/${operation.previewName}`}`,
      );
      return succeeded();
  }
}

/** The account reads that take nothing but the account. */
async function accountList(
  type: 'd1.list' | 'kv.namespace.list' | 'containers.list' | 'workers.subdomain.get',
  scope: CloudflareOperationScope,
): Promise<CloudflareCommandResult> {
  const account = apiPath`/accounts/${scope.accountId()}`;
  switch (type) {
    case 'd1.list':
      return succeeded(await scope.list(`${account}/d1/database`));
    case 'kv.namespace.list':
      return succeeded(
        await scope.list(`${account}/storage/kv/namespaces`, { order: 'id', direction: 'asc' }),
      );
    case 'containers.list':
      return succeeded(await scope.request('GET', `${account}/containers/applications`));
    case 'workers.subdomain.get': {
      const { subdomain } = object(await scope.request('GET', `${account}/workers/subdomain`));
      if (typeof subdomain !== 'string' || !subdomain.trim()) {
        throw new Error('Cloudflare returned an invalid account workers.dev subdomain.');
      }
      return succeeded({ subdomain });
    }
  }
}

function dispatch(
  operation: InProcessOperation,
  scope: CloudflareOperationScope,
): Promise<CloudflareCommandResult> {
  switch (operation.type) {
    case 'd1.list':
    case 'kv.namespace.list':
    case 'containers.list':
    case 'workers.subdomain.get':
      return accountList(operation.type, scope);
    case 'auth.whoami':
    case 'auth.login':
    case 'auth.logout':
    case 'auth.token':
      return auth(operation, scope);
    case 'd1.info':
    case 'd1.create':
    case 'd1.execute':
    case 'd1.import':
    case 'd1.migrations.list':
    case 'd1.migrations.apply':
    case 'd1.time-travel.bookmark':
    case 'd1.time-travel.restore':
      return d1(operation, scope);
    case 'kv.namespace.create':
    case 'r2.bucket.info':
    case 'r2.bucket.create':
    case 'hyperdrive.create':
      return storage(operation, scope);
    case 'queues.info':
    case 'queues.create':
    case 'queues.consumer.remove':
      return queues(operation, scope);
    case 'email.routing.settings':
    case 'email.routing.enable':
    case 'email.routing.rules.list':
    case 'email.sending.settings':
    case 'email.sending.enable':
      return email(operation, scope);
    case 'secret.list':
    case 'secret.bulk':
    case 'secret.put':
    case 'secret.delete':
      return secrets(operation, scope);
    case 'triggers.clear-crons':
    case 'triggers.clear-domains':
    case 'triggers.clear-workflow-schedules':
      return triggers(operation, scope);
    case 'tail':
      return tail(operation, scope);
    case 'workflows.entitlement':
    case 'flagship.app.get':
    case 'flagship.flag.set':
    case 'previews.delete':
      return accountReads(operation, scope);
  }
}

/**
 * Run an operation against the Cloudflare API in-process. The kinds that still need the `cf`
 * child process run through `runInChild` instead.
 */
export async function executeCloudflareOperation(
  operation: CloudflareOperation,
  execution: CloudflareExecution,
  runInChild: (operation: ChildProcessOperation) => Promise<CloudflareCommandResult>,
): Promise<CloudflareCommandResult> {
  if (isChildProcessOperation(operation)) {
    return runInChild(operation);
  }
  const result = await executeCloudflareOperationInProcess(operation, execution);
  if (!execution.capture && result.stderr) {
    process.stderr.write(result.stderr.endsWith('\n') ? result.stderr : `${result.stderr}\n`);
  }
  return result;
}

/** Run an operation that never needs the `cf` child against the Cloudflare API. */
export async function executeCloudflareOperationInProcess(
  operation: InProcessOperation,
  execution: CloudflareExecution,
): Promise<CloudflareCommandResult> {
  const deadline = new AbortController();
  let timeoutMs: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A tail streams until the user stops it.
    if (operation.type !== 'tail') {
      timeoutMs = remainingCloudflareTimeMs(cloudflareOperationTimeoutMs(operation.type));
      timer = setTimeout(() => deadline.abort(), timeoutMs);
    }
    return await dispatch(
      operation,
      new CloudflareOperationScope(operation, execution, deadline.signal),
    );
  } catch (error) {
    if (deadline.signal.aborted && timeoutMs !== undefined) {
      const message = cloudflareOperationTimeoutMessage(operation.type, timeoutMs);
      return { status: 1, stdout: '', stderr: message, error: message };
    }
    if (error instanceof CloudflareApiError) {
      return refused(error);
    }
    return failed(error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timer);
  }
}
