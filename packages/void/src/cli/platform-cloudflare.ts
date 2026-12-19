import { createHash, randomUUID } from 'node:crypto';
import {
  apiPath,
  CloudflareApiError,
  cloudflareBearerAuth,
  createCloudflareApi,
} from '@void/deploy-cloudflare/api';
import type {
  CloudflareApi,
  CloudflareApiMethod,
  CloudflareApiQuery,
  CloudflareApiRequestInit,
  CloudflarePaginationInit,
} from '@void/deploy-cloudflare/api';
import { withCloudflareCliHeaders } from './cloudflare-request-headers.ts';
import { formatUrl } from './output.ts';
import {
  describePlatformCredential,
  formatPlatformCredentialDenials,
  platformCredentialHelp,
} from './platform-credential-label.ts';
import type {
  PlatformCredentialDenial,
  PlatformCredentialLabel,
} from './platform-credential-label.ts';
import { resolvePinnedApiBaseUrl } from './provision.ts';

// oxlint-disable-next-line quality/no-unknown-returns -- Endpoint-specific readers validate the fields they need.
export type ReadCloudflare = (path: string) => Promise<unknown>;

/**
 * A Cloudflare API error the installer can show as is: the message names the
 * provider's codes, the status and the request, and on 401 or 403 the
 * credential Cloudflare rejected. The codes and messages stay on the error.
 */
export class PlatformCloudflareApiError extends CloudflareApiError {
  /** The path the client requested, without its query string. */
  readonly requestPath?: string;
  /** The credential Cloudflare rejected, when the client knows it. */
  readonly credential?: PlatformCredentialLabel;

  constructor(
    message: string,
    status: number,
    requestPath?: string,
    credential?: PlatformCredentialLabel,
    /** The core client's error, whose codes and messages this one keeps. */
    response?: CloudflareApiError,
  ) {
    super(message, {
      status,
      codes: response?.codes,
      messages: response?.messages,
      request: response?.request,
      retryAfterMs: response?.retryAfterMs,
    });
    this.name = 'PlatformCloudflareApiError';
    this.requestPath = requestPath;
    if (credential) {
      this.credential = credential;
    }
  }
}

export class PlatformCloudflarePrerequisiteError extends PlatformCloudflareApiError {
  override readonly cause: PlatformCloudflareApiError;

  constructor(message: string, cause: PlatformCloudflareApiError) {
    super(message, cause.status, cause.requestPath, undefined, cause);
    this.name = 'PlatformCloudflarePrerequisiteError';
    this.cause = cause;
  }
}

export class PlatformWorkerCustomDomainsChangedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PlatformWorkerCustomDomainsChangedError';
  }
}

export class PlatformWorkerRoutesChangedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PlatformWorkerRoutesChangedError';
  }
}

/**
 * The runtime token cannot read the shared email zone. The operator can add
 * the permission to the same token, so callers keep its saved value.
 */
export class PlatformRuntimeTokenEmailPermissionError extends Error {
  /** Cloudflare answered HTTP 401 at least once: it did not accept the token. */
  readonly tokenNotValid: boolean;
  /** Each email check Cloudflare denied. */
  readonly denials: ReadonlyArray<PlatformCredentialDenial>;

  constructor(
    message: string,
    tokenNotValid: boolean,
    options?: ErrorOptions,
    denials: ReadonlyArray<PlatformCredentialDenial> = [],
  ) {
    super(message, options);
    this.name = 'PlatformRuntimeTokenEmailPermissionError';
    this.tokenNotValid = tokenNotValid;
    this.denials = denials;
  }
}

export type CloudflareAccount = Readonly<{ id: string; name: string }>;
/** A key from a KV listing; `metadata` is whatever was stored with it, or undefined. */
export type CloudflareKvKey = Readonly<{ name: string; metadata?: unknown }>;
export type CloudflareKvBulkEntry = Readonly<{
  key: string;
  value: string;
  metadata?: unknown;
  /** Seconds until the pair expires (at least 60). */
  expiration_ttl?: number;
}>;
/** Largest number of pairs or keys one KV bulk request accepts. */
const KV_BULK_LIMIT = 10_000;
export type CloudflareNamedResource = Readonly<{
  /** When Cloudflare created it, where the API reports that. */
  createdAt?: string;
  fingerprint?: string;
  id: string;
  name: string;
}>;
export type CloudflareHyperdriveOriginLocation = Readonly<
  { host: string; serviceId?: never } | { serviceId: string; host?: never }
>;
type CloudflareHyperdriveDatabase = Readonly<{
  database: string;
  scheme: 'postgresql';
  user: string | null;
}>;
type CloudflareHyperdriveHostOrigin = CloudflareHyperdriveDatabase &
  Readonly<{
    accessClientId?: string;
    host: string;
    serviceId?: never;
    /** Tunnel-backed origins get their database port from the tunnel service. */
    port: number | null;
  }>;
export type CloudflareHyperdriveOrigin =
  | CloudflareHyperdriveHostOrigin
  | (CloudflareHyperdriveDatabase & Readonly<{ serviceId: string; host?: never }>);
export type CloudflareHyperdriveConfig = CloudflareNamedResource &
  Readonly<{
    origin: CloudflareHyperdriveOrigin;
    cachingDisabled?: boolean;
    /** The soft cap on connections Hyperdrive opens to the origin, when Cloudflare reports one. */
    originConnectionLimit?: number;
  }>;
export type CloudflareDnsRecord = CloudflareNamedResource &
  Readonly<{
    content: string;
    proxied: boolean;
    type: string;
  }>;
export type CloudflareZone = Readonly<{
  id: string;
  name: string;
  nameServers: ReadonlyArray<string>;
  status: string;
}>;
export type CloudflareWorkerDomain = Readonly<{
  hostname: string;
  id: string;
  service: string;
  zoneName?: string;
}>;
export type CloudflareWorkerCustomDomainOrigin = Readonly<{
  enabled?: boolean;
  hostname: string;
  previewsEnabled?: boolean;
  zoneId?: string;
  zoneName?: string;
}>;
export type CloudflareWorkerRoute = Readonly<{
  id: string;
  pattern: string;
  script: string | null;
}>;
export type CloudflareWorkerServiceRoute = Readonly<{
  pattern: string;
  zoneName: string;
}>;
/** What still depends on a Worker, as `wrangler delete` reads it before forcing. */
export type CloudflareWorkerDependents = Readonly<{
  /**
   * Workers that use it through a service binding, a Durable Object namespace
   * it implements, a dispatch namespace outbound, or as their tail Worker.
   */
  workers: ReadonlyArray<string>;
  /** A Pages project binds to it; Cloudflare does not name the project. */
  pagesFunction: boolean;
}>;
/** A Worker binding as `/settings` reports it; `text` for plain text, `service` for a service binding. */
export type CloudflareWorkerBinding = Readonly<{
  type: string;
  name: string;
  text?: string;
  service?: string;
  environment?: string;
  entrypoint?: string;
}>;
export type CloudflareQueueConsumer = Readonly<{
  id: string;
  /** Worker that consumes the Queue (`script_name`); null for an HTTP pull consumer. */
  script: string | null;
}>;
export type PlatformAccessResourceKind = 'application' | 'service-token';
export type CloudflareEmailRoutingCatchAll = Readonly<{
  enabled: boolean;
  /** The Worker that receives mail; null unless its only action is one Worker. */
  workerName: string | null;
}>;
export type CloudflareEmailRoutingRule = CloudflareEmailRoutingCatchAll & Readonly<{ id: string }>;
export type PlatformManagedWorkerTraffic = Readonly<{
  customDomains: ReadonlyArray<Readonly<{ hostname: string; service: string }>>;
  routes: ReadonlyArray<Readonly<{ pattern: string; script: string }>>;
}>;

export type PlatformRuntimeTokenPreflightClient = Pick<
  PlatformCloudflareClient,
  'listHyperdriveConfigs' | 'request'
>;

export async function verifyPlatformRuntimeTokenPermissions(
  client: PlatformRuntimeTokenPreflightClient,
  input: {
    accountId: string;
    applicationDomain: string;
    /** Deploys create each project's AI Search namespace with this token. */
    aiSearch?: boolean;
    /** Projects get Artifacts namespaces, which the API cleans up with this token. */
    artifacts?: boolean;
    customDomains: boolean;
    /** Where the token came from, so a failure can name it. */
    credential?: PlatformCredentialLabel;
    /** The shared email zone, only when platform email is on. */
    emailZoneId?: string;
    /** Deploys create each project's pipeline with this token. */
    pipelines?: boolean;
    /** Deploys create each project's Vectorize indexes with this token. */
    vectorize?: boolean;
    zoneId: string | null;
  },
): Promise<void> {
  const credential = input.credential ?? { role: 'runtime' };
  // Run every check, so one error lists every missing permission. Only an
  // authorization answer shows a missing permission; anything else stops.
  const denials: Array<PlatformCredentialDenial & { error: PlatformCloudflareApiError }> = [];
  let emailDenial: PlatformRuntimeTokenEmailPermissionError | undefined;
  let aiSearchServiceToken = false;
  // Callers keep a token that only lacks email access, so this error keeps
  // its own class when email is the only problem.
  const deniedError = (): Error | undefined =>
    denials.length === 0
      ? emailDenial
      : new Error(
          `platform: ${formatPlatformCredentialDenials(credential, [...denials, ...(emailDenial?.denials ?? [])])}`,
          { cause: denials[0].error },
        );
  const check = async <Result>(permission: string, action: () => Promise<Result>) => {
    try {
      await action();
    } catch (error) {
      if (
        error instanceof PlatformCloudflareApiError &&
        (error.status === 401 || error.status === 403)
      ) {
        denials.push({ error, permission, status: error.status });
        return;
      }
      // Report a denial already seen, so callers still see the rejected token.
      throw deniedError() ?? runtimeTokenPreflightError(permission, error, credential);
    }
  };

  await check('Account → Hyperdrive → Write', () => client.listHyperdriveConfigs(input.accountId));

  // A read cannot prove Edit access, but it finds a token without the Artifacts permission
  // before project deletion and transfers need it.
  if (input.artifacts) {
    await check('Account → Artifacts → Write', () =>
      client.request(`${apiPath`/accounts/${input.accountId}/artifacts/namespaces`}?limit=1`),
    );
  }

  if (input.aiSearch) {
    await check('Account → AI Search → Write', async () => {
      const aiSearch = apiPath`/accounts/${input.accountId}/ai-search`;
      await client.request(`${aiSearch}/namespaces?per_page=1`);
      const serviceTokens = await client.request<ReadonlyArray<unknown>>(
        `${aiSearch}/tokens?per_page=1`,
      );
      aiSearchServiceToken = serviceTokens.length > 0;
    });
  }

  if (input.pipelines) {
    await check('Account → Pipelines → Write', () =>
      client.request(`${apiPath`/accounts/${input.accountId}/pipelines/v1/streams`}?per_page=1`),
    );
  }

  if (input.vectorize) {
    await check('Account → Vectorize → Write', () =>
      client.request(apiPath`/accounts/${input.accountId}/vectorize/v2/indexes`),
    );
  }

  if (input.emailZoneId) {
    try {
      await verifyPlatformRuntimeTokenEmailPermissions(client, {
        accountId: input.accountId,
        credential,
        zoneId: input.emailZoneId,
      });
    } catch (error) {
      if (!(error instanceof PlatformRuntimeTokenEmailPermissionError)) {
        throw error;
      }
      emailDenial = error;
    }
  }

  if (input.zoneId) {
    const zoneId = input.zoneId;
    const probeUrl = `https://${input.applicationDomain}/.well-known/void/runtime-token-preflight-${randomUUID()}`;
    await check('Zone → Cache Purge → Purge', () =>
      client.request(apiPath`/zones/${zoneId}/purge_cache`, {
        body: JSON.stringify({ files: [probeUrl] }),
        method: 'POST',
      }),
    );
    if (input.customDomains) {
      await check('Zone → SSL and Certificates → Edit', () =>
        client.request(`${apiPath`/zones/${zoneId}/custom_hostnames`}?per_page=1`),
      );
    }
  }

  const denied = deniedError();
  if (denied) {
    throw denied;
  }
  // Projects hold their namespace binding directly, and `create({ type: 'r2', source })` reads any
  // bucket in the account through the account's service token.
  if (aiSearchServiceToken) {
    throw new Error(
      'platform: This Cloudflare account has an AI Search service token, which lets every project that binds AI Search index any R2 bucket in the account, including other projects’ files. Delete the token in the Cloudflare dashboard under AI Search, or install the platform in an account of its own, then retry.',
    );
  }
}

/**
 * Shared email setup uses the runtime token after the platform pauses traffic.
 * Read-only requests find a missing Email Routing permission before that. A
 * read cannot prove Edit access. Email Sending is not checked, because its
 * answer depends on the account plan.
 */
export async function verifyPlatformRuntimeTokenEmailPermissions(
  client: Pick<PlatformCloudflareClient, 'request'>,
  input: {
    accountId: string;
    /** Where the token came from, so a failure can name it. */
    credential?: PlatformCredentialLabel;
    zoneId: string;
    /**
     * The token is the one saved on this machine, and the run does not send
     * it to the platform Workers. They can use a different token.
     */
    savedToken?: boolean;
  },
): Promise<void> {
  const zone = apiPath`/zones/${input.zoneId}`;
  const probes = [
    ['Zone → Zone → Read', zone],
    ['Zone → Zone Settings → Edit', `${zone}/email/routing`],
    ['Zone → Email Routing Rules → Edit', `${zone}/email/routing/rules?per_page=5`],
    [
      'Account → Email Routing Addresses → Edit',
      `${apiPath`/accounts/${input.accountId}/email/routing/addresses`}?per_page=5`,
    ],
  ] as const;
  const denials: Array<PlatformCredentialDenial> = [];
  let denial: PlatformCloudflareApiError | undefined;
  let tokenNotValid = false;
  for (const [permission, path] of probes) {
    try {
      await client.request(path);
    } catch (error) {
      // Only an authorization answer shows a missing permission. A rate limit,
      // a Cloudflare outage or a network failure does not stop the command.
      if (
        error instanceof PlatformCloudflareApiError &&
        (error.status === 401 || error.status === 403)
      ) {
        denials.push({ permission, status: error.status });
        denial ??= error;
        // A token that is not valid gets 403 on the zone read, but 401 on
        // the Email Routing reads. A valid token without access gets 403.
        tokenNotValid ||= error.status === 401;
      }
    }
  }
  if (denial) {
    const denied = `Cloudflare denied: ${denials.map((entry) => entry.permission).join(', ')} (HTTP ${denial.status}).`;
    const name = describePlatformCredential(
      input.savedToken
        ? { role: 'runtime', source: 'saved' }
        : (input.credential ?? { role: 'runtime' }),
    );
    throw new PlatformRuntimeTokenEmailPermissionError(
      input.savedToken
        ? `platform: The ${name} cannot use platform email. ${denied} Void checked this token because VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN is not set. If the platform uses a different runtime token, set VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN to that token, and Void checks that token instead. Otherwise, check that the zone permissions of the saved token include the email zone ${input.zoneId}. To add a missing permission, edit the token in the Cloudflare dashboard. The token value stays the same. Then run the command again.`
        : `platform: The ${name} cannot use platform email. ${denied} Check that the token is valid and that its zone permissions include the email zone ${input.zoneId}. To add a missing permission, edit the token in the Cloudflare dashboard. The token value stays the same. Or set VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN to a valid token that has these permissions. Then run the command again.`,
      tokenNotValid,
      { cause: denial },
      denials,
    );
  }
}

function runtimeTokenPreflightError(
  permission: string,
  cause: unknown,
  credential: PlatformCredentialLabel,
): Error {
  const status = cause instanceof PlatformCloudflareApiError ? cause.status : null;
  const name = describePlatformCredential(credential);
  const message =
    status === 429
      ? `Cloudflare rate-limited the check of the ${name} for ${permission} (HTTP 429). Retry shortly; this does not mean the token is missing a permission.`
      : `Could not complete the check of the ${name} for ${permission}${status === null ? '' : ` (Cloudflare HTTP ${status})`}. Retry the check; this failure does not establish that a permission is missing.`;
  return new Error(`platform: ${message}`, { cause });
}

/** The installer waits on an operator, so it gives each request less time than Cloudflare's own deadline. */
const PLATFORM_CLOUDFLARE_DEADLINE_MS = 30_000;

/** A request sent through {@link PlatformCloudflareClient.request}. */
export type PlatformCloudflareRequestInit = Readonly<{
  method?: CloudflareApiMethod;
  /** A string is sent as JSON unless `headers` name another content type. */
  body?: string | FormData;
  headers?: HeadersInit;
  signal?: AbortSignal;
}>;

/**
 * The installer's Cloudflare API, on the shared client. Reads are retried after
 * a 5xx or a dropped connection and every request after a 429. Failures become
 * {@link PlatformCloudflareApiError}s that name the request and, on 401 or 403,
 * the credential.
 */
export class PlatformCloudflareClient {
  readonly apiBaseUrl: string;
  readonly #api: CloudflareApi;
  readonly #fetcher?: typeof fetch;
  readonly #token: string;
  readonly #aiGatewayClient?: PlatformCloudflareClient;
  readonly #credential?: PlatformCredentialLabel;

  constructor(
    token: string,
    options?: {
      apiBase?: string;
      fetcher?: typeof fetch;
      aiGatewayToken?: string;
      /** Where the AI Gateway token came from. */
      aiGatewayCredential?: PlatformCredentialLabel;
      /**
       * Where the token came from. A 401 or 403 answer then names it and
       * says what to do.
       */
      credential?: PlatformCredentialLabel;
    },
  ) {
    if (!token) {
      throw new Error(
        'platform: CLOUDFLARE_API_TOKEN is required. The installed control plane also uses this scoped token to provision app resources.',
      );
    }
    this.#token = token;
    this.apiBaseUrl = (options?.apiBase ?? resolvePinnedApiBaseUrl()).replace(/\/+$/, '');
    this.#fetcher = options?.fetcher;
    this.#credential = options?.credential;
    this.#api = createCloudflareApi({
      auth: cloudflareBearerAuth(token),
      baseUrl: this.apiBaseUrl,
      deadlineMs: PLATFORM_CLOUDFLARE_DEADLINE_MS,
      headers: { accept: 'application/json' },
      fetch: withCloudflareCliHeaders(options?.fetcher),
    });
    if (options?.aiGatewayToken) {
      const aiGatewayCredential = options.aiGatewayCredential ?? { role: 'runtime' };
      this.#aiGatewayClient = new PlatformCloudflareClient(options.aiGatewayToken, {
        apiBase: this.apiBaseUrl,
        fetcher: this.#fetcher,
        credential: {
          ...aiGatewayCredential,
          aiGatewayFor: this.#credential ?? { role: 'management' },
        },
      });
    }
  }

  /** Keep operator auth for infrastructure; use the existing runtime credential only for AI Gateway. */
  withAiGatewayToken(
    token: string,
    credential?: PlatformCredentialLabel,
  ): PlatformCloudflareClient {
    return new PlatformCloudflareClient(this.#token, {
      apiBase: this.apiBaseUrl,
      fetcher: this.#fetcher,
      aiGatewayToken: token,
      ...(credential ? { aiGatewayCredential: credential } : {}),
      ...(this.#credential ? { credential: this.#credential } : {}),
    });
  }

  /** Send a request and return the envelope's `result`. A query string in `path` is kept. */
  request<T>(path: string, init: PlatformCloudflareRequestInit = {}): Promise<T> {
    const headers = Object.fromEntries(new Headers(init.headers));
    return this.#request<T>(init.method ?? 'GET', path, {
      headers,
      ...(typeof init.body === 'string'
        ? {
            rawBody: {
              body: init.body,
              contentType: headers['content-type'] ?? 'application/json',
            },
          }
        : init.body
          ? { form: init.body }
          : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    });
  }

  #request<T>(
    method: CloudflareApiMethod,
    path: string,
    init?: CloudflareApiRequestInit,
  ): Promise<T> {
    return this.#platformErrors(method, path, () => this.#api.request<T>(method, path, init));
  }

  #paginate<T>(path: string, init: CloudflarePaginationInit): Promise<Array<T>> {
    return this.#platformErrors('GET', path, () => this.#api.paginate<T>(path, init));
  }

  /** One page of a cursor-paged list; the caller decides when to stop. */
  async #listPage<T>(
    path: string,
    query: CloudflareApiQuery,
  ): Promise<{ items: ReadonlyArray<T>; cursor: string }> {
    const envelope = await this.#platformErrors('GET', path, () =>
      this.#api.requestEnvelope<ReadonlyArray<T>>('GET', path, { query }),
    );
    if (!Array.isArray(envelope.result)) {
      throw new Error(`platform: Cloudflare returned a list that is not an array for ${path}.`);
    }
    return { items: envelope.result, cursor: envelope.result_info?.cursor ?? '' };
  }

  async #platformErrors<T>(
    method: CloudflareApiMethod,
    path: string,
    send: () => Promise<T>,
  ): Promise<T> {
    try {
      return await send();
    } catch (error) {
      throw error instanceof CloudflareApiError ? this.#apiError(error, method, path) : error;
    }
  }

  /**
   * The installer's error for a failed request. On 401 or 403 it names the
   * credential Cloudflare rejected and how to fix it; a missing account
   * prerequisite gets its own guidance. Callers decide on the status and path.
   */
  #apiError(
    error: CloudflareApiError,
    method: CloudflareApiMethod,
    path: string,
  ): PlatformCloudflareApiError {
    const { status } = error;
    const requestPath = path.split('?')[0];
    const details =
      error.messages.length > 0
        ? error.messages
            .map((entry) => (entry.code ? `${entry.message} (code ${entry.code})` : entry.message))
            .join(', ')
        : error.message.replace(/^Cloudflare API error: /, '');
    const message = `Cloudflare API error: ${details} (HTTP ${status}; ${method} ${requestPath}).`;
    const credential =
      this.#credential && (status === 401 || status === 403) ? this.#credential : undefined;
    const labeled = new PlatformCloudflareApiError(
      credential
        ? `${message} ${platformCredentialHelp(credential, status, requestPath)}`
        : message,
      status,
      requestPath,
      credential,
      error,
    );
    const prerequisite = cloudflarePrerequisiteHelp(error.codes, status, requestPath);
    return prerequisite ? new PlatformCloudflarePrerequisiteError(prerequisite, labeled) : labeled;
  }

  /** A text body that is not an envelope, such as a KV value; null when it does not exist. */
  async #readOptionalText(path: string): Promise<string | null> {
    try {
      return await this.#platformErrors('GET', path, () => this.#api.requestText('GET', path));
    } catch (error) {
      if (error instanceof PlatformCloudflareApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  async listAccounts(): Promise<ReadonlyArray<CloudflareAccount>> {
    const entries = await this.#paginate<{ id?: unknown; name?: unknown }>('/accounts', {
      perPage: 50,
    });
    return entries.map((entry) => ({
      id: requiredString(entry.id, 'Cloudflare account id'),
      name: requiredString(entry.name, 'Cloudflare account name'),
    }));
  }

  async getWorkersSubdomain(accountId: string): Promise<string> {
    const setupUrl = `https://dash.cloudflare.com/${encodeURIComponent(accountId)}/workers-and-pages`;
    let result: { subdomain?: unknown } | null;
    try {
      result = await this.#request<{ subdomain?: unknown } | null>(
        'GET',
        apiPath`/accounts/${accountId}/workers/subdomain`,
      );
    } catch (error) {
      const apiError = error instanceof PlatformCloudflareApiError ? error : undefined;
      const status = apiError?.status ?? null;
      const reason = status === null ? 'the request failed' : `HTTP ${status}`;
      // Keep the name of the rejected credential: the CLI prints only this message.
      const guidance =
        status === 401 || status === 403
          ? apiError?.credential
            ? platformCredentialHelp(apiError.credential, status, apiError.requestPath)
            : 'Check your Cloudflare login or API token permissions for this account, then rerun the command.'
          : status === 404
            ? `Open ${setupUrl} once to provision your account for Workers automatically, then retry the install.`
            : 'Rerun the command. If the dashboard already shows a subdomain, no Workers onboarding change is needed.';
      throw new Error(
        `platform: Could not read the workers.dev subdomain for account ${accountId} (${reason}). ${guidance}`,
        { cause: error },
      );
    }
    if (typeof result?.subdomain !== 'string' || result.subdomain.trim() === '') {
      throw new Error(
        `platform: This Cloudflare account does not have a workers.dev subdomain. Open ${setupUrl}, finish Workers onboarding, choose a subdomain, and rerun the command.`,
      );
    }
    return result.subdomain.trim();
  }

  async listAiGateways(accountId: string): Promise<ReadonlyArray<CloudflareNamedResource>> {
    if (this.#aiGatewayClient) {
      return this.#aiGatewayClient.listAiGateways(accountId);
    }
    const entries = await this.#paginate<{ created_at?: unknown; id?: unknown }>(
      apiPath`/accounts/${accountId}/ai-gateway/gateways`,
      { perPage: 50 },
    );
    return entries.map((entry) => ({
      ...withCreatedAt(entry.created_at),
      id: requiredString(entry.id, 'AI Gateway id'),
      name: requiredString(entry.id, 'AI Gateway id'),
    }));
  }

  async createAiGateway(accountId: string, id: string): Promise<CloudflareNamedResource> {
    if (this.#aiGatewayClient) {
      return this.#aiGatewayClient.createAiGateway(accountId, id);
    }
    const result = await this.#request<{ id?: unknown }>(
      'POST',
      apiPath`/accounts/${accountId}/ai-gateway/gateways`,
      {
        json: {
          cache_invalidate_on_update: false,
          cache_ttl: null,
          collect_logs: true,
          id,
          rate_limiting_interval: null,
          rate_limiting_limit: null,
        },
      },
    );
    return {
      id: requiredString(result.id, 'AI Gateway id'),
      name: id,
    };
  }

  async findZone(accountId: string, name: string): Promise<CloudflareZone | null> {
    const result = await this.#request<ReadonlyArray<Record<string, unknown>>>('GET', '/zones', {
      query: { 'account.id': accountId, name, per_page: 50 },
    });
    const exact = result.find((zone) => zone.name === name);
    return exact ? parseZone(exact) : null;
  }

  async createZone(accountId: string, name: string): Promise<CloudflareZone> {
    return parseZone(
      await this.#request<Record<string, unknown>>('POST', '/zones', {
        json: { account: { id: accountId }, name, type: 'full' },
      }),
    );
  }

  async findZoneForHostname(accountId: string, hostname: string): Promise<CloudflareZone | null> {
    const labels = hostname.split('.');
    for (let index = 0; index <= labels.length - 2; index++) {
      const zone = await this.findZone(accountId, labels.slice(index).join('.'));
      if (zone) {
        return zone;
      }
    }
    return null;
  }

  async listWorkerDomains(accountId: string): Promise<ReadonlyArray<CloudflareWorkerDomain>> {
    const result = await this.#paginate<Record<string, unknown>>(
      apiPath`/accounts/${accountId}/workers/domains`,
      { perPage: 100 },
    );
    return result.map((entry) => ({
      hostname: requiredString(entry.hostname, 'Worker custom domain hostname'),
      id: requiredString(entry.id, 'Worker custom domain id'),
      service: requiredString(entry.service, 'Worker custom domain service'),
      ...(typeof entry.zone_name === 'string' ? { zoneName: entry.zone_name } : {}),
    }));
  }

  /**
   * Add missing Custom Domains without replacing the Worker's existing set or
   * authorizing takeover of another Worker origin or DNS record. Wrangler
   * enables destructive overrides automatically without a TTY, so the
   * installer deliberately owns this mutation through the API instead.
   */
  async publishWorkerCustomDomainsSafely(
    accountId: string,
    workerName: string,
    origins: ReadonlyArray<CloudflareWorkerCustomDomainOrigin>,
  ): Promise<void> {
    const before = await this.listWorkerDomains(accountId);
    const pending = origins.filter((origin) => {
      const matches = before.filter((domain) => domain.hostname === origin.hostname);
      if (matches.length > 1 || matches.some((domain) => domain.service !== workerName)) {
        throw new PlatformWorkerCustomDomainsChangedError(
          `platform: Custom Domain ${JSON.stringify(origin.hostname)} changed concurrently before publication; refusing to replace its traffic state.`,
        );
      }
      return matches.length === 0;
    });
    if (pending.length === 0) {
      return;
    }
    try {
      await this.#request(
        'PUT',
        apiPath`/accounts/${accountId}/workers/scripts/${workerName}/domains/records`,
        {
          json: {
            override_scope: false,
            override_existing_origin: false,
            override_existing_dns_record: false,
            origins: pending.map((origin) => ({
              hostname: origin.hostname,
              ...(origin.zoneId ? { zone_id: origin.zoneId } : {}),
              ...(origin.zoneName ? { zone_name: origin.zoneName } : {}),
              ...(origin.enabled === undefined ? {} : { enabled: origin.enabled }),
              ...(origin.previewsEnabled === undefined
                ? {}
                : { previews_enabled: origin.previewsEnabled }),
            })),
          },
        },
      );
    } catch (error) {
      throw new PlatformWorkerCustomDomainsChangedError(
        `platform: Custom Domain publication for Worker ${JSON.stringify(workerName)} had an ambiguous outcome; retaining live domains for safe reconciliation.`,
        { cause: error },
      );
    }

    const inventory = await this.listWorkerDomains(accountId);
    const everyExpectedDomainIsUniqueAndOwned = origins.every(
      ({ hostname }) =>
        inventory.filter((domain) => domain.hostname === hostname && domain.service === workerName)
          .length === 1,
    );
    if (!everyExpectedDomainIsUniqueAndOwned) {
      throw new PlatformWorkerCustomDomainsChangedError(
        `platform: Worker ${JSON.stringify(workerName)} Custom Domains changed concurrently after publication; refusing to overwrite the newer traffic state.`,
      );
    }
  }

  async listWorkerRoutes(zoneId: string): Promise<ReadonlyArray<CloudflareWorkerRoute>> {
    const result = await this.#request<ReadonlyArray<Record<string, unknown>>>(
      'GET',
      apiPath`/zones/${zoneId}/workers/routes`,
    );
    return result.map((entry) => ({
      id: requiredString(entry.id, 'Worker route id'),
      pattern: requiredString(entry.pattern, 'Worker route pattern'),
      script: typeof entry.script === 'string' ? entry.script : null,
    }));
  }

  async publishWorkerRoutesSafely(
    zoneId: string,
    workerName: string,
    patterns: ReadonlyArray<string>,
  ): Promise<void> {
    const before = await this.listWorkerRoutes(zoneId);
    const pending = patterns.filter((pattern) => {
      const matches = before.filter((route) => route.pattern === pattern);
      if (matches.length > 1 || matches.some((route) => route.script !== workerName)) {
        throw new PlatformWorkerRoutesChangedError(
          `platform: Worker route ${JSON.stringify(pattern)} changed concurrently before publication; refusing to replace its traffic state.`,
        );
      }
      return matches.length === 0;
    });
    for (const pattern of pending) {
      try {
        await this.#request('POST', apiPath`/zones/${zoneId}/workers/routes`, {
          json: { pattern, script: workerName },
        });
      } catch (error) {
        throw new PlatformWorkerRoutesChangedError(
          `platform: Worker route publication for ${JSON.stringify(pattern)} had an ambiguous outcome; retaining live routes for safe reconciliation.`,
          { cause: error },
        );
      }
    }
    const after = await this.listWorkerRoutes(zoneId);
    for (const pattern of patterns) {
      const matches = after.filter((route) => route.pattern === pattern);
      if (matches.length !== 1 || matches[0].script !== workerName) {
        throw new PlatformWorkerRoutesChangedError(
          `platform: Worker route ${JSON.stringify(pattern)} changed concurrently after publication; retaining live routes for safe reconciliation.`,
        );
      }
    }
  }

  async listWorkerServiceRoutes(
    accountId: string,
    workerName: string,
  ): Promise<ReadonlyArray<CloudflareWorkerServiceRoute>> {
    const result = await this.#request<ReadonlyArray<Record<string, unknown>>>(
      'GET',
      apiPath`/accounts/${accountId}/workers/services/${workerName}/environments/production/routes`,
      { query: { show_zonename: true } },
    );
    return result.map((entry) => ({
      pattern: requiredString(entry.pattern, 'Worker service route pattern'),
      zoneName: requiredString(entry.zone_name, 'Worker service route zone name'),
    }));
  }

  async listDnsRecords(zoneId: string, name: string): Promise<ReadonlyArray<CloudflareDnsRecord>> {
    const result = await this.#request<ReadonlyArray<Record<string, unknown>>>(
      'GET',
      apiPath`/zones/${zoneId}/dns_records`,
      { query: { name, per_page: 100 } },
    );
    return result.map(parseDnsRecord);
  }

  /** Read deployed edge certificates; requesting a pack is not proof of issuance. */
  async hasActiveCertificateForHostname(zoneId: string, hostname: string): Promise<boolean> {
    const expected = hostname.toLowerCase().replace(/\.$/, '');
    const covers = (value: unknown): boolean => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
      }
      const cert = value as Record<string, unknown>;
      if (cert.status !== 'active' || !Array.isArray(cert.hosts)) {
        return false;
      }
      if (
        cert.expires_on !== undefined &&
        (typeof cert.expires_on !== 'string' ||
          !Number.isFinite(Date.parse(cert.expires_on)) ||
          Date.parse(cert.expires_on) <= Date.now())
      ) {
        return false;
      }
      return cert.hosts.some(
        (host) => typeof host === 'string' && host.toLowerCase().replace(/\.$/, '') === expected,
      );
    };
    const packs = await this.#paginate<Record<string, unknown>>(
      apiPath`/zones/${zoneId}/ssl/certificate_packs`,
      { perPage: 50, maxPages: 200, query: { deploy: 'production' } },
    );
    for (const pack of packs) {
      if (Array.isArray(pack.certificates) && pack.certificates.some(covers)) {
        return true;
      }
    }
    const custom = await this.#paginate<Record<string, unknown>>(
      apiPath`/zones/${zoneId}/custom_certificates`,
      { perPage: 50, maxPages: 200 },
    );
    return custom.some(covers);
  }

  async createDnsRecord(zoneId: string, name: string): Promise<CloudflareDnsRecord> {
    return parseDnsRecord(
      await this.#request<Record<string, unknown>>('POST', apiPath`/zones/${zoneId}/dns_records`, {
        json: { content: '100::', name, proxied: true, ttl: 1, type: 'AAAA' },
      }),
    );
  }

  async listKvNamespaces(
    accountId: string,
    title?: string,
  ): Promise<ReadonlyArray<CloudflareNamedResource>> {
    const entries = await this.#paginate<{ id?: unknown; title?: unknown }>(
      apiPath`/accounts/${accountId}/storage/kv/namespaces`,
      { perPage: 100 },
    );
    const namespaces = entries.map((entry) => ({
      id: requiredString(entry.id, 'KV namespace id'),
      name: requiredString(entry.title, 'KV namespace title'),
    }));
    // The KV API lists all namespaces; it does not filter by a `title` parameter.
    // Filter only after pagination and validation, without hiding real duplicates.
    return title ? namespaces.filter((namespace) => namespace.name === title) : namespaces;
  }

  async createKvNamespace(accountId: string, title: string): Promise<CloudflareNamedResource> {
    const result = await this.#request<{ id?: unknown; title?: unknown }>(
      'POST',
      apiPath`/accounts/${accountId}/storage/kv/namespaces`,
      { json: { title } },
    );
    return {
      id: requiredString(result.id, 'KV namespace id'),
      name: typeof result.title === 'string' ? result.title : title,
    };
  }

  /** R2 pages by the last bucket name and answers a list or `{ buckets }`, so it has its own loop. */
  async listR2Buckets(accountId: string): Promise<ReadonlyArray<CloudflareNamedResource>> {
    type Bucket = { creation_date?: unknown; name?: unknown };
    const buckets: Array<Bucket> = [];
    let startAfter = '';
    for (;;) {
      const result = await this.#request<
        { buckets?: ReadonlyArray<Bucket> } | ReadonlyArray<Bucket>
      >('GET', apiPath`/accounts/${accountId}/r2/buckets`, {
        query: {
          direction: 'asc',
          order: 'name',
          per_page: 1000,
          ...(startAfter ? { start_after: startAfter } : {}),
        },
      });
      const page = Array.isArray(result)
        ? (result as ReadonlyArray<Bucket>)
        : 'buckets' in result
          ? (result.buckets ?? [])
          : [];
      buckets.push(...page);
      if (page.length < 1000) {
        break;
      }
      const next = requiredString(page.at(-1)?.name, 'R2 bucket name');
      if (next === startAfter) {
        throw new Error('platform: Cloudflare returned a non-advancing R2 bucket page.');
      }
      startAfter = next;
    }
    return buckets.map((entry) => {
      const name = requiredString(entry.name, 'R2 bucket name');
      return {
        fingerprint: requiredString(entry.creation_date, 'R2 bucket creation date'),
        id: name,
        name,
      };
    });
  }

  async createR2Bucket(accountId: string, name: string): Promise<CloudflareNamedResource> {
    const result = await this.#request<{ creation_date?: unknown; name?: unknown }>(
      'POST',
      apiPath`/accounts/${accountId}/r2/buckets`,
      { json: { name } },
    );
    const resultName = typeof result.name === 'string' ? result.name : name;
    const fingerprint =
      typeof result.creation_date === 'string' && result.creation_date
        ? result.creation_date
        : (await this.listR2Buckets(accountId)).find((bucket) => bucket.name === resultName)
            ?.fingerprint;
    if (!fingerprint) {
      throw new Error(
        `platform: Cloudflare created R2 bucket ${JSON.stringify(resultName)} without returning a verifiable creation fingerprint.`,
      );
    }
    return {
      fingerprint,
      id: resultName,
      name: resultName,
    };
  }

  async listQueues(
    accountId: string,
    name: string,
  ): Promise<ReadonlyArray<CloudflareNamedResource>> {
    const result = await this.#request<ReadonlyArray<{ queue_id?: unknown; queue_name?: unknown }>>(
      'GET',
      apiPath`/accounts/${accountId}/queues`,
      { query: { name, per_page: 100 } },
    );
    return result.map((entry) => ({
      id: requiredString(entry.queue_id, 'Queue id'),
      name: requiredString(entry.queue_name, 'Queue name'),
    }));
  }

  async createQueue(accountId: string, name: string): Promise<CloudflareNamedResource> {
    const result = await this.#request<{ queue_id?: unknown; queue_name?: unknown }>(
      'POST',
      apiPath`/accounts/${accountId}/queues`,
      { json: { queue_name: name } },
    );
    return {
      id: requiredString(result.queue_id, 'Queue id'),
      name: typeof result.queue_name === 'string' ? result.queue_name : name,
    };
  }

  async listDispatchNamespaces(accountId: string): Promise<ReadonlyArray<CloudflareNamedResource>> {
    const result = await this.#request<
      ReadonlyArray<{ namespace_id?: unknown; namespace_name?: unknown }>
    >('GET', apiPath`/accounts/${accountId}/workers/dispatch/namespaces`);
    return result.map((entry) => ({
      id: requiredString(entry.namespace_id, 'Dispatch namespace id'),
      name: requiredString(entry.namespace_name, 'Dispatch namespace name'),
    }));
  }

  async createDispatchNamespace(accountId: string, name: string): Promise<CloudflareNamedResource> {
    const result = await this.#request<{ namespace_id?: unknown; namespace_name?: unknown }>(
      'POST',
      apiPath`/accounts/${accountId}/workers/dispatch/namespaces`,
      { json: { name } },
    );
    return {
      id: requiredString(result.namespace_id, 'Dispatch namespace id'),
      name: typeof result.namespace_name === 'string' ? result.namespace_name : name,
    };
  }

  async listHyperdriveConfigs(accountId: string): Promise<ReadonlyArray<CloudflareNamedResource>> {
    const entries = await this.#paginate<{ id?: unknown; name?: unknown }>(
      apiPath`/accounts/${accountId}/hyperdrive/configs`,
      { perPage: 50 },
    );
    return entries.map((entry) => ({
      id: requiredString(entry.id, 'Hyperdrive id'),
      name: requiredString(entry.name, 'Hyperdrive name'),
    }));
  }

  async getHyperdriveConfig(accountId: string, id: string): Promise<CloudflareHyperdriveConfig> {
    const result = await this.#request<Record<string, unknown>>(
      'GET',
      apiPath`/accounts/${accountId}/hyperdrive/configs/${id}`,
    );
    return parseHyperdriveConfig(result);
  }

  async createHyperdrive(
    accountId: string,
    name: string,
    connectionString: string,
  ): Promise<CloudflareNamedResource> {
    const parsed = parsePostgresConnectionString(connectionString);
    const result = await this.#request<{ id?: unknown; name?: unknown }>(
      'POST',
      apiPath`/accounts/${accountId}/hyperdrive/configs`,
      {
        json: {
          name,
          caching: { disabled: true },
          origin: {
            database: parsed.database,
            host: parsed.host,
            password: parsed.password,
            port: parsed.port,
            scheme: 'postgresql',
            user: parsed.user,
          },
          ...(parsed.mtls ? { mtls: parsed.mtls } : {}),
        },
      },
    );
    return {
      id: requiredString(result.id, 'Hyperdrive id'),
      name: typeof result.name === 'string' ? result.name : name,
    };
  }

  async listWorkerNames(accountId: string): Promise<ReadonlyArray<string>> {
    const result = await this.#request<ReadonlyArray<{ id?: unknown }>>(
      'GET',
      apiPath`/accounts/${accountId}/workers/scripts`,
    );
    return result.map((entry) => requiredString(entry.id, 'Worker name'));
  }

  async disableHyperdriveCaching(accountId: string, id: string): Promise<void> {
    await this.#request('PATCH', apiPath`/accounts/${accountId}/hyperdrive/configs/${id}`, {
      json: { caching: { disabled: true } },
    });
  }

  async setHyperdriveOriginConnectionLimit(
    accountId: string,
    id: string,
    limit: number,
  ): Promise<void> {
    await this.#request('PATCH', apiPath`/accounts/${accountId}/hyperdrive/configs/${id}`, {
      json: { origin_connection_limit: limit },
    });
  }

  async putKvValue(
    accountId: string,
    namespaceId: string,
    key: string,
    value: string,
  ): Promise<void> {
    await this.#request(
      'PUT',
      apiPath`/accounts/${accountId}/storage/kv/namespaces/${namespaceId}/values/${key}`,
      { rawBody: { body: value, contentType: 'application/json' } },
    );
  }

  /** Every key under `prefix`, with its metadata, across all list pages. */
  async listKvKeys(
    accountId: string,
    namespaceId: string,
    prefix: string,
  ): Promise<ReadonlyArray<CloudflareKvKey>> {
    // KV pages by `limit` and `cursor`, not `per_page`, so it has its own loop.
    const path = apiPath`/accounts/${accountId}/storage/kv/namespaces/${namespaceId}/keys`;
    const keys: Array<CloudflareKvKey> = [];
    const seenCursors = new Set<string>();
    let cursor = '';
    for (;;) {
      const page = await this.#listPage<{ name?: unknown; metadata?: unknown }>(path, {
        prefix,
        limit: 1000,
        ...(cursor ? { cursor } : {}),
      });
      for (const entry of page.items) {
        const name = requiredString(entry.name, 'KV key name');
        keys.push(entry.metadata === undefined ? { name } : { name, metadata: entry.metadata });
      }
      if (!page.cursor) {
        return keys;
      }
      if (seenCursors.has(page.cursor)) {
        throw new Error('platform: Cloudflare returned a repeated KV key cursor.');
      }
      seenCursors.add(page.cursor);
      cursor = page.cursor;
    }
  }

  /** Writes up to KV_BULK_LIMIT pairs per request; fails if any key is not written. */
  async putKvBulk(
    accountId: string,
    namespaceId: string,
    entries: ReadonlyArray<CloudflareKvBulkEntry>,
  ): Promise<void> {
    for (let offset = 0; offset < entries.length; offset += KV_BULK_LIMIT) {
      const result = await this.#request<KvBulkResult>(
        'PUT',
        apiPath`/accounts/${accountId}/storage/kv/namespaces/${namespaceId}/bulk`,
        { json: entries.slice(offset, offset + KV_BULK_LIMIT) },
      );
      assertKvBulkComplete(result, 'write');
    }
  }

  /** Deletes up to KV_BULK_LIMIT keys per request; a missing key counts as deleted. */
  async deleteKvBulk(
    accountId: string,
    namespaceId: string,
    keys: ReadonlyArray<string>,
  ): Promise<void> {
    for (let offset = 0; offset < keys.length; offset += KV_BULK_LIMIT) {
      const result = await this.#request<KvBulkResult>(
        'POST',
        apiPath`/accounts/${accountId}/storage/kv/namespaces/${namespaceId}/bulk/delete`,
        { json: keys.slice(offset, offset + KV_BULK_LIMIT) },
      );
      assertKvBulkComplete(result, 'delete');
    }
  }

  getKvValue(accountId: string, namespaceId: string, key: string): Promise<string | null> {
    return this.#readOptionalText(
      apiPath`/accounts/${accountId}/storage/kv/namespaces/${namespaceId}/values/${key}`,
    );
  }

  async putR2Object(
    accountId: string,
    bucketName: string,
    key: string,
    value: string,
  ): Promise<void> {
    const path = `${apiPath`/accounts/${accountId}/r2/buckets/${bucketName}/objects`}/${encodeR2ObjectKey(key)}`;
    const response = await this.#platformErrors('PUT', path, () =>
      this.#api.requestResponse('PUT', path, {
        rawBody: { body: value, contentType: 'application/json' },
      }),
    );
    await response.body?.cancel();
  }

  getR2Object(accountId: string, bucketName: string, key: string): Promise<string | null> {
    return this.#readOptionalText(
      `${apiPath`/accounts/${accountId}/r2/buckets/${bucketName}/objects`}/${encodeR2ObjectKey(key)}`,
    );
  }

  async deleteR2Object(accountId: string, bucketName: string, key: string): Promise<void> {
    try {
      await this.deleteR2Objects(accountId, bucketName, [key]);
    } catch (error) {
      if (error instanceof PlatformCloudflareApiError && error.status === 404) {
        return;
      }
      throw error;
    }
  }

  async hasWorkerDurableObjectBinding(
    accountId: string,
    workerName: string,
    className: string,
  ): Promise<boolean> {
    const { bindings } = await this.#request<{
      bindings: ReadonlyArray<{ type: string; class_name?: string; script_name?: string }>;
    }>('GET', apiPath`/accounts/${accountId}/workers/scripts/${workerName}/settings`);
    return bindings.some(
      (binding) =>
        binding.type === 'durable_object_namespace' &&
        binding.class_name === className &&
        (binding.script_name === undefined || binding.script_name === workerName),
    );
  }

  async getWorkerPlainTextBindings(
    accountId: string,
    workerName: string,
  ): Promise<Readonly<Record<string, string>>> {
    const settings = await this.#request<{
      bindings?: ReadonlyArray<{ name?: unknown; text?: unknown; type?: unknown }>;
    }>('GET', apiPath`/accounts/${accountId}/workers/scripts/${workerName}/settings`);
    const bindings: Record<string, string> = {};
    for (const binding of settings.bindings ?? []) {
      if (
        binding.type === 'plain_text' &&
        typeof binding.name === 'string' &&
        typeof binding.text === 'string'
      ) {
        bindings[binding.name] = binding.text;
      }
    }
    return bindings;
  }

  /** Every binding of a Worker; null when the Worker does not exist. */
  async getWorkerBindings(
    accountId: string,
    workerName: string,
  ): Promise<ReadonlyArray<CloudflareWorkerBinding> | null> {
    let settings: { bindings?: ReadonlyArray<CloudflareWorkerBinding> };
    try {
      settings = await this.#request(
        'GET',
        apiPath`/accounts/${accountId}/workers/scripts/${workerName}/settings`,
      );
    } catch (error) {
      if (error instanceof PlatformCloudflareApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
    return settings.bindings ?? [];
  }

  /**
   * Where the last change to a Worker came from, for example `cf_cli`, `dash`
   * (Cloudflare dashboard) or `api` (Workers API). Null when the Worker does
   * not exist or Cloudflare does not report it.
   */
  async getWorkerLastDeployedFrom(accountId: string, workerName: string): Promise<string | null> {
    let service: { default_environment?: { script?: { last_deployed_from?: unknown } } } | null;
    try {
      service = await this.#request(
        'GET',
        apiPath`/accounts/${accountId}/workers/services/${workerName}`,
      );
    } catch (error) {
      if (error instanceof PlatformCloudflareApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
    const source = service?.default_environment?.script?.last_deployed_from;
    return typeof source === 'string' && source !== '' ? source : null;
  }

  async deleteKvValue(accountId: string, namespaceId: string, key: string): Promise<void> {
    await this.#deleteIfPresent(
      apiPath`/accounts/${accountId}/storage/kv/namespaces/${namespaceId}/values/${key}`,
    );
  }

  async emptyR2Bucket(
    accountId: string,
    bucketName: string,
    preservedKeys: ReadonlySet<string> = new Set(),
    /** Runs before each page of deletes; throw to stop emptying the bucket. */
    beforeDelete?: () => Promise<void>,
  ): Promise<void> {
    const path = apiPath`/accounts/${accountId}/r2/buckets/${bucketName}/objects`;
    let cursor = '';
    const observedCursors = new Set<string>();
    for (;;) {
      let page: { items: ReadonlyArray<{ key?: unknown }>; cursor: string };
      try {
        page = await this.#listPage<{ key?: unknown }>(path, {
          per_page: 1000,
          ...(cursor ? { cursor } : {}),
        });
      } catch (error) {
        if (error instanceof PlatformCloudflareApiError && error.status === 404) {
          return;
        }
        throw error;
      }
      const keys = page.items
        .map((object) => requiredString(object.key, 'R2 object key'))
        .filter((key) => !preservedKeys.has(key));
      if (keys.length > 0) {
        await beforeDelete?.();
      }
      for (let offset = 0; offset < keys.length; offset += 1000) {
        await this.deleteR2Objects(accountId, bucketName, keys.slice(offset, offset + 1000));
      }
      if (!page.cursor) {
        return;
      }
      if (observedCursors.has(page.cursor)) {
        throw new Error('platform: Cloudflare returned a repeated R2 object cursor.');
      }
      observedCursors.add(page.cursor);
      cursor = page.cursor;
    }
  }

  private async deleteR2Objects(
    accountId: string,
    bucketName: string,
    keys: ReadonlyArray<string>,
  ): Promise<void> {
    if (keys.length === 0) {
      return;
    }
    const deleted = await this.#request<ReadonlyArray<{ key?: unknown }>>(
      'DELETE',
      apiPath`/accounts/${accountId}/r2/buckets/${bucketName}/objects`,
      { json: keys },
    );
    const deletedKeys = new Set(
      deleted.map((entry) => requiredString(entry.key, 'deleted R2 object key')),
    );
    const missing = keys.find((key) => !deletedKeys.has(key));
    if (missing !== undefined) {
      throw new Error('platform: Cloudflare did not confirm every requested R2 object deletion.');
    }
  }

  async deleteResource(
    accountId: string,
    resource: Readonly<{ id: string; kind: string; name: string }>,
    zoneId?: string,
  ): Promise<void> {
    const { kind } = resource;
    if (kind === 'ai-gateway' && this.#aiGatewayClient) {
      return this.#aiGatewayClient.deleteResource(accountId, resource, zoneId);
    }
    // Cloudflare addresses dispatch namespaces and Workers by name; every
    // other kind by id.
    const key = kind === 'dispatch-namespace' || kind === 'worker' ? resource.name : resource.id;
    const path = deletionPath(kind, accountId, key, zoneId);
    if (!path) {
      throw new Error(`platform: Unsupported Cloudflare deletion kind ${kind}.`);
    }
    await this.#deleteIfPresent(path);
  }

  /**
   * DELETE one resource by the key Cloudflare addresses it with. Only
   * `forceDeleteWorker` sends `force`; otherwise Cloudflare refuses a
   * resource another Worker still uses. A 404 means it is already gone, and
   * any 2xx answer means it was deleted: some endpoints answer without a
   * `result` or a body.
   */
  async #deleteIfPresent(path: string): Promise<void> {
    try {
      const response = await this.#platformErrors('DELETE', path, () =>
        this.#api.requestResponse('DELETE', path),
      );
      await response.body?.cancel();
    } catch (error) {
      if (error instanceof PlatformCloudflareApiError && error.status === 404) {
        return;
      }
      throw error;
    }
  }

  async deleteWorkerRoute(zoneId: string, routeId: string): Promise<void> {
    await this.#deleteIfPresent(apiPath`/zones/${zoneId}/workers/routes/${routeId}`);
  }

  async deleteWorkerDomain(accountId: string, domainId: string): Promise<void> {
    await this.#deleteIfPresent(apiPath`/accounts/${accountId}/workers/domains/${domainId}`);
  }

  async listQueueConsumers(
    accountId: string,
    queueId: string,
  ): Promise<ReadonlyArray<CloudflareQueueConsumer>> {
    const result = await this.#request<ReadonlyArray<Record<string, unknown>>>(
      'GET',
      apiPath`/accounts/${accountId}/queues/${queueId}/consumers`,
    );
    return result.map((entry) => ({
      id: requiredString(entry.consumer_id, 'Queue consumer id'),
      // The API documents `script_name`; Wrangler still reads `script` and
      // `service`. A Worker consumer without a name would keep its Worker
      // and Queue from being deleted, so refuse it instead of skipping it.
      script:
        entry.type === 'http_pull'
          ? null
          : requiredString(
              entry.script_name ?? entry.script ?? entry.service,
              'Queue consumer Worker name',
            ),
    }));
  }

  async listWorkerDependents(
    accountId: string,
    workerName: string,
  ): Promise<CloudflareWorkerDependents> {
    type Reference = Readonly<{ script?: unknown; service?: unknown }>;
    const references = await this.#request<{
      dispatch_outbounds?: ReadonlyArray<Reference>;
      durable_objects?: ReadonlyArray<Reference>;
      services?: { incoming?: ReadonlyArray<Reference>; pages_function?: unknown };
    }>('GET', apiPath`/accounts/${accountId}/workers/scripts/${workerName}/references`);
    const tails = await this.#request<ReadonlyArray<{ producer?: Reference }>>(
      'GET',
      apiPath`/accounts/${accountId}/workers/tails/by-consumer/${workerName}`,
    );
    const name = (reference: Reference | undefined) =>
      requiredString(reference?.script ?? reference?.service, 'Dependent Worker name');
    const workers = [
      ...(references.services?.incoming ?? []).map(name),
      // A Worker lists the Durable Object namespaces it implements itself.
      ...(references.durable_objects ?? []).map(name).filter((entry) => entry !== workerName),
      ...(references.dispatch_outbounds ?? []).map(name),
      ...tails.map((tail) => name(tail.producer)),
    ];
    return {
      pagesFunction: references.services?.pages_function === true,
      workers: [...new Set(workers)],
    };
  }

  /**
   * DELETE a Worker even though other Workers still bind to it. Cloudflare
   * leaves those bindings pointing at nothing, so callers first check that
   * every dependent is going away too.
   */
  async forceDeleteWorker(accountId: string, workerName: string): Promise<void> {
    await this.#deleteIfPresent(
      `${apiPath`/accounts/${accountId}/workers/scripts/${workerName}`}?force=true`,
    );
  }

  async deleteQueueConsumer(accountId: string, queueId: string, consumerId: string): Promise<void> {
    await this.#deleteIfPresent(
      apiPath`/accounts/${accountId}/queues/${queueId}/consumers/${consumerId}`,
    );
  }

  async listDispatchNamespaceScripts(
    accountId: string,
    namespace: string,
  ): Promise<ReadonlyArray<string>> {
    const result = await this.#request<ReadonlyArray<{ id?: unknown }>>(
      'GET',
      apiPath`/accounts/${accountId}/workers/dispatch/namespaces/${namespace}/scripts`,
    );
    return result.map((entry) => requiredString(entry.id, 'Dispatch namespace script name'));
  }

  /** Change settings of one namespace script. Omitted fields, such as bindings, are kept. */
  async patchDispatchNamespaceScriptSettings(
    accountId: string,
    namespace: string,
    scriptName: string,
    settings: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const form = new FormData();
    form.set(
      'settings',
      new Blob([JSON.stringify(settings)], { type: 'application/json' }),
      'settings.json',
    );
    await this.#request(
      'PATCH',
      apiPath`/accounts/${accountId}/workers/dispatch/namespaces/${namespace}/scripts/${scriptName}/settings`,
      { form },
    );
  }

  async deleteDispatchNamespaceScript(
    accountId: string,
    namespace: string,
    scriptName: string,
  ): Promise<void> {
    await this.#deleteIfPresent(
      apiPath`/accounts/${accountId}/workers/dispatch/namespaces/${namespace}/scripts/${scriptName}`,
    );
  }

  /** Read one Access application or service token; null when it is gone. */
  async getAccessResource(
    accountId: string,
    kind: PlatformAccessResourceKind,
    id: string,
  ): Promise<CloudflareNamedResource | null> {
    try {
      const result = await this.#request<{ id?: unknown; name?: unknown }>(
        'GET',
        accessResourcePath(accountId, kind, id),
      );
      return {
        id: requiredString(result.id, 'Access resource id'),
        name: requiredString(result.name, 'Access resource name'),
      };
    } catch (error) {
      if (error instanceof PlatformCloudflareApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  async deleteAccessResource(
    accountId: string,
    kind: PlatformAccessResourceKind,
    id: string,
  ): Promise<void> {
    await this.#deleteIfPresent(accessResourcePath(accountId, kind, id));
  }

  /** Email Routing rules in a zone, without the catch-all, which has its own endpoint. */
  async listEmailRoutingRules(zoneId: string): Promise<ReadonlyArray<CloudflareEmailRoutingRule>> {
    const entries = await this.#paginate<Record<string, unknown>>(
      apiPath`/zones/${zoneId}/email/routing/rules`,
      { perPage: 50 },
    );
    return entries.flatMap((entry) =>
      !(Array.isArray(entry.matchers) ? entry.matchers : []).some(
        (matcher: unknown) => (matcher as { type?: unknown } | null)?.type === 'all',
      )
        ? [
            {
              // `tag` is the deprecated name of `id`.
              id: requiredString(entry.id ?? entry.tag, 'Email Routing rule id'),
              ...parseEmailRoutingTarget(entry),
            },
          ]
        : [],
    );
  }

  async deleteEmailRoutingRule(zoneId: string, ruleId: string): Promise<void> {
    await this.#deleteIfPresent(apiPath`/zones/${zoneId}/email/routing/rules/${ruleId}`);
  }

  /** The zone's Email Routing catch-all rule; null when the zone has none. */
  async getEmailRoutingCatchAll(zoneId: string): Promise<CloudflareEmailRoutingCatchAll | null> {
    try {
      return parseEmailRoutingTarget(
        await this.#request<Record<string, unknown>>(
          'GET',
          apiPath`/zones/${zoneId}/email/routing/rules/catch_all`,
        ),
      );
    } catch (error) {
      if (error instanceof PlatformCloudflareApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  /** Point the catch-all back at its disabled default, which drops mail. */
  async resetEmailRoutingCatchAll(zoneId: string): Promise<void> {
    await this.#request('PUT', apiPath`/zones/${zoneId}/email/routing/rules/catch_all`, {
      json: {
        matchers: [{ type: 'all' }],
        actions: [{ type: 'drop' }],
        enabled: false,
      },
    });
  }
}

function accessResourcePath(
  accountId: string,
  kind: PlatformAccessResourceKind,
  id: string,
): string {
  return kind === 'application'
    ? apiPath`/accounts/${accountId}/access/apps/${id}`
    : apiPath`/accounts/${accountId}/access/service_tokens/${id}`;
}

function parseEmailRoutingTarget(rule: Record<string, unknown>): CloudflareEmailRoutingCatchAll {
  const actions = Array.isArray(rule.actions) ? (rule.actions as Array<unknown>) : [];
  const action =
    actions.length === 1 ? (actions[0] as { type?: unknown; value?: unknown } | null) : null;
  const value = Array.isArray(action?.value) ? (action.value as Array<unknown>) : [];
  return {
    enabled: rule.enabled === true,
    workerName:
      action?.type === 'worker' && value.length === 1 && typeof value[0] === 'string'
        ? value[0]
        : null,
  };
}

function deletionPath(
  kind: string,
  accountId: string,
  key: string,
  zoneId: string | undefined,
): string | null {
  switch (kind) {
    case 'kv-namespace':
      return apiPath`/accounts/${accountId}/storage/kv/namespaces/${key}`;
    case 'dns-record':
      return zoneId ? apiPath`/zones/${zoneId}/dns_records/${key}` : null;
    case 'ai-gateway':
      return apiPath`/accounts/${accountId}/ai-gateway/gateways/${key}`;
    case 'r2-bucket':
      return apiPath`/accounts/${accountId}/r2/buckets/${key}`;
    case 'queue':
      return apiPath`/accounts/${accountId}/queues/${key}`;
    case 'dispatch-namespace':
      return apiPath`/accounts/${accountId}/workers/dispatch/namespaces/${key}`;
    case 'hyperdrive':
      return apiPath`/accounts/${accountId}/hyperdrive/configs/${key}`;
    case 'worker':
      return apiPath`/accounts/${accountId}/workers/scripts/${key}`;
    case 'zone':
      return apiPath`/zones/${key}`;
    default:
      return null;
  }
}

function cloudflarePrerequisiteHelp(
  codes: ReadonlyArray<number>,
  status: number,
  path: string,
): string | undefined {
  if (status !== 403) {
    return;
  }
  const [, scope, accountId, service, resource] = path.split('/');
  if (scope !== 'accounts' || !accountId) {
    return;
  }
  if (service === 'r2' && codes.includes(10_042)) {
    return (
      'Cloudflare R2 is not enabled for this account (code 10042). ' +
      `Complete R2 activation at ${formatUrl(`https://dash.cloudflare.com/${accountId}/r2/overview`)}, then retry the same command.`
    );
  }
  if (service === 'workers' && resource === 'dispatch' && codes.includes(10_121)) {
    return (
      'Cloudflare Workers for Platforms requires a paid subscription for this account (code 10121). ' +
      `Enable it at ${formatUrl(`https://dash.cloudflare.com/${accountId}/workers-for-platforms`)}. ` +
      'Enterprise customers can contact their account team. Then retry the same command.'
    );
  }
}

function encodeR2ObjectKey(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/');
}

/**
 * An AI Gateway creation time as ISO 8601 UTC. Cloudflare reports it without a
 * zone ("2026-10-05 18:29:14"), which JavaScript would read as local time.
 */
function withCreatedAt(value: unknown) {
  if (typeof value !== 'string') {
    return {};
  }
  const zoneless = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value);
  const time = Date.parse(zoneless ? `${value.replace(' ', 'T')}Z` : value);
  return Number.isNaN(time) ? {} : { createdAt: new Date(time).toISOString() };
}

type KvBulkResult = { successful_key_count?: unknown; unsuccessful_keys?: unknown } | null;

/** A bulk call answers 200 even when some keys failed; treat any failed key as an error. */
function assertKvBulkComplete(result: KvBulkResult, operation: 'write' | 'delete'): void {
  const failed = result?.unsuccessful_keys;
  if (failed !== undefined && failed !== null && (!Array.isArray(failed) || failed.length > 0)) {
    const count = Array.isArray(failed) ? failed.length : 'some';
    throw new Error(
      `platform: Cloudflare did not ${operation} ${count} KV keys in a bulk request.`,
    );
  }
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new Error(`platform: ${label} is missing from the Cloudflare response.`);
  }
  return value;
}

function parseZone(value: Record<string, unknown>): CloudflareZone {
  return {
    id: requiredString(value.id, 'Zone id'),
    name: requiredString(value.name, 'Zone name'),
    nameServers: Array.isArray(value.name_servers)
      ? value.name_servers.filter((entry): entry is string => typeof entry === 'string')
      : [],
    status: requiredString(value.status, 'Zone status'),
  };
}

function parseDnsRecord(value: Record<string, unknown>): CloudflareDnsRecord {
  return {
    content: requiredString(value.content, 'DNS record content'),
    id: requiredString(value.id, 'DNS record id'),
    name: requiredString(value.name, 'DNS record name'),
    proxied: value.proxied === true,
    type: requiredString(value.type, 'DNS record type'),
  };
}

type PostgresConnectionSettings = {
  database: string;
  host: string;
  mtls?: Readonly<{ sslmode: 'require' }>;
  password: string;
  port: number;
  user: string;
};

export function parsePostgresConnectionString(value: string): PostgresConnectionSettings {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('platform: DATABASE_URL must be a PostgreSQL connection string.');
  }
  if ((url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') || !url.hostname) {
    throw new Error('platform: DATABASE_URL must use postgres:// or postgresql://.');
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!url.username || !url.password || !database) {
    throw new Error('platform: DATABASE_URL must include username, password, host, and database.');
  }
  const port = url.port ? Number(url.port) : 5432;
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new Error('platform: DATABASE_URL has an invalid PostgreSQL port.');
  }
  const sslmode = url.searchParams.get('sslmode');
  let mtls: Readonly<{ sslmode: 'require' }> | undefined;
  if (sslmode) {
    if (sslmode !== 'require' && sslmode !== 'verify-ca' && sslmode !== 'verify-full') {
      throw new Error(
        'platform: Unsupported sslmode. Cloudflare Hyperdrive supports "require", "verify-ca", or "verify-full".',
      );
    }
    // Hyperdrive accepts its verify modes only with an uploaded CA certificate ID, which a
    // connection URL cannot carry. `require` is Hyperdrive's TLS mode that validates the server
    // certificate against public CAs; Void's own database connections still use the URL's mode.
    mtls = { sslmode: 'require' };
  }
  return {
    database,
    host: url.hostname,
    ...(mtls ? { mtls } : {}),
    password: decodeURIComponent(url.password),
    port,
    user: decodeURIComponent(url.username),
  };
}

export function hyperdriveOriginFromConnectionString(
  value: string,
): CloudflareHyperdriveHostOrigin {
  const parsed = parsePostgresConnectionString(value);
  return {
    database: parsed.database,
    host: parsed.host.toLowerCase(),
    port: parsed.port,
    scheme: 'postgresql',
    user: parsed.user,
  };
}

export function hyperdriveOriginConfigHash(origin: CloudflareHyperdriveOrigin): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        database: origin.database,
        ...(origin.serviceId !== undefined
          ? { serviceId: origin.serviceId.toLowerCase() }
          : { host: origin.host.toLowerCase(), port: origin.port }),
        scheme: 'postgresql',
        user: origin.user,
        ...(origin.serviceId === undefined && origin.accessClientId
          ? { accessClientId: origin.accessClientId }
          : {}),
      }),
    )
    .digest('hex');
}

export function hyperdriveOriginLocationMatches(
  live: CloudflareHyperdriveOriginLocation,
  expected: CloudflareHyperdriveOriginLocation,
): boolean {
  return expected.serviceId !== undefined
    ? live.serviceId?.toLowerCase() === expected.serviceId.toLowerCase()
    : live.host?.toLowerCase() === expected.host.toLowerCase();
}

export function hyperdriveOriginMatches(
  live: CloudflareHyperdriveOrigin,
  expected: CloudflareHyperdriveHostOrigin,
): boolean {
  return (
    live.serviceId === undefined &&
    live.database === expected.database &&
    live.host.toLowerCase() === expected.host.toLowerCase() &&
    live.port === expected.port &&
    live.accessClientId === expected.accessClientId &&
    live.scheme === expected.scheme &&
    (live.user === null || live.user === expected.user)
  );
}

function parseHyperdriveConfig(value: Record<string, unknown>): CloudflareHyperdriveConfig {
  const origin = value.origin;
  if (!origin || typeof origin !== 'object' || Array.isArray(origin)) {
    throw new Error('platform: Cloudflare Hyperdrive config has no origin metadata.');
  }
  const record = origin as Record<string, unknown>;
  const scheme = requiredString(record.scheme, 'Hyperdrive origin scheme').toLowerCase();
  if (scheme !== 'postgres' && scheme !== 'postgresql') {
    throw new Error(`platform: Unsupported Hyperdrive origin scheme ${JSON.stringify(scheme)}.`);
  }
  const database: CloudflareHyperdriveDatabase = {
    database: requiredString(record.database, 'Hyperdrive origin database'),
    scheme: 'postgresql',
    user: typeof record.user === 'string' && record.user ? record.user : null,
  };
  let parsedOrigin: CloudflareHyperdriveOrigin;
  if (record.service_id !== null && record.service_id !== undefined) {
    const serviceId = requiredString(record.service_id, 'Hyperdrive origin service ID');
    if (
      (record.host !== null && record.host !== undefined) ||
      (record.port !== null && record.port !== undefined) ||
      (record.access_client_id !== null && record.access_client_id !== undefined)
    ) {
      throw new Error(
        'platform: Cloudflare Hyperdrive config mixes Workers VPC and host origin fields.',
      );
    }
    parsedOrigin = { ...database, serviceId };
  } else {
    const accessClientId =
      typeof record.access_client_id === 'string' && record.access_client_id
        ? record.access_client_id
        : undefined;
    const port =
      accessClientId && (record.port === null || record.port === undefined)
        ? null
        : typeof record.port === 'number' || typeof record.port === 'string'
          ? Number(record.port)
          : Number.NaN;
    if (port !== null && (!Number.isInteger(port) || port <= 0 || port > 65_535)) {
      throw new Error('platform: Cloudflare Hyperdrive config has an invalid origin port.');
    }
    parsedOrigin = {
      ...database,
      host: requiredString(record.host, 'Hyperdrive origin host').toLowerCase(),
      port,
      ...(accessClientId ? { accessClientId } : {}),
    };
  }
  return {
    id: requiredString(value.id, 'Hyperdrive id'),
    name: requiredString(value.name, 'Hyperdrive name'),
    cachingDisabled:
      !!value.caching &&
      typeof value.caching === 'object' &&
      !Array.isArray(value.caching) &&
      (value.caching as Record<string, unknown>).disabled === true,
    origin: parsedOrigin,
    ...(typeof value.origin_connection_limit === 'number' &&
    Number.isInteger(value.origin_connection_limit) &&
    value.origin_connection_limit > 0
      ? { originConnectionLimit: value.origin_connection_limit }
      : {}),
  };
}
