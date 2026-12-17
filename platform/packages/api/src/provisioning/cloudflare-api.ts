import { isRecord } from '@void/deploy-core';
import type { R2LocationHint } from '@void/deploy-core';

export const CF_API_BASE = 'https://api.cloudflare.com/client/v4/accounts';
const CF_ZONE_API_BASE = 'https://api.cloudflare.com/client/v4/zones';
const EXACT_NAME_PAGE_CAP = 100;

type CfApiResult<T> = Readonly<{
  success: boolean;
  errors: ReadonlyArray<{ code: number; message: string }>;
  result: T;
  result_info?: {
    cursor?: string | null;
    per_page?: number | null;
    total_count?: number | null;
    total_pages?: number | null;
  };
}>;

/**
 * Error thrown by `cfFetch` when the Cloudflare API returns a non-success
 * envelope. Exposes the HTTP `status` so callers can branch on the wire-level
 * code (e.g. treat 409 as a concurrent-create race) rather than relying on
 * fragile message matching. The `.message` format is preserved verbatim
 * (`Cloudflare API error: <joined messages>`) so existing string-based
 * detection keeps working as a defense-in-depth fallback.
 */
export class CloudflareApiError extends Error {
  readonly status: number;
  /** The envelope's numeric error codes (empty for hand-built errors). */
  readonly codes: ReadonlyArray<number>;
  /**
   * The method and path, such as `POST /client/v4/zones/<id>/purge_cache`. Kept out of
   * the message because some routes show it to tenants and the path holds platform IDs.
   */
  readonly request: string | undefined;
  constructor(
    message: string,
    status: number,
    codes: ReadonlyArray<number> = [],
    request?: string,
  ) {
    super(message);
    this.name = 'CloudflareApiError';
    this.status = status;
    this.codes = codes;
    this.request = request;
  }
}

/**
 * Whether an HTTP status refuses the request outright. A timeout (408) or rate limit
 * (429) leaves a write's outcome open, and a 5xx may have applied it.
 */
export function isDefinitiveRefusalStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * Whether Cloudflare itself refused the request. Only a parsed envelope with error codes
 * proves that: an HTML or plain-text 4xx may come from a proxy or the edge in front of
 * the API, so the write's outcome stays open.
 */
export function isDefinitiveCloudflareRefusal(error: unknown): error is CloudflareApiError {
  return (
    error instanceof CloudflareApiError &&
    error.codes.length > 0 &&
    isDefinitiveRefusalStatus(error.status)
  );
}

const BODY_SNIPPET_LENGTH = 200;

/**
 * Reads a Cloudflare v4 envelope, the one place every client parses one. A body that
 * is not an envelope (an HTML page from Cloudflare's edge, a plain-text 429) or a
 * failure without error messages becomes a `CloudflareApiError` naming the status and
 * the start of the body, so the operator can see what failed. Every error carries the
 * request it answers.
 */
export async function readCloudflareEnvelope<T>(
  response: Response,
  method: string,
  url: string,
): Promise<CfApiResult<T>> {
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON; reported below with the start of the body.
  }
  const envelope = isRecord(body) && typeof body.success === 'boolean' ? body : null;
  if (envelope?.success === true && response.ok) {
    return envelope as CfApiResult<T>;
  }
  const errors = (Array.isArray(envelope?.errors) ? envelope.errors : []).filter(isRecord);
  const codes = errors.flatMap((error) => (typeof error.code === 'number' ? [error.code] : []));
  const messages = errors.flatMap((error) =>
    typeof error.message === 'string' ? [error.message] : [],
  );
  const request = `${method} ${new URL(url).pathname}`;
  if (messages.length > 0) {
    throw new CloudflareApiError(
      `Cloudflare API error: ${messages.join(', ')}`,
      response.status,
      codes,
      request,
    );
  }
  const snippet = text.replaceAll(/\s+/g, ' ').trim();
  const shortened =
    snippet.length > BODY_SNIPPET_LENGTH ? `${snippet.slice(0, BODY_SNIPPET_LENGTH)}…` : snippet;
  throw new CloudflareApiError(
    `Cloudflare API error: HTTP ${response.status}` + (shortened ? `: ${shortened}` : ''),
    response.status,
    codes,
    request,
  );
}

export class InvalidHyperdriveConnectionStringError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidHyperdriveConnectionStringError';
  }
}

export type CfFetchOptions = Readonly<{
  /**
   * Sees the raw response before its body is parsed and returns the one to parse; a throw
   * stops the call.
   * Capped reads pass the read budget's `checkResponse`, so a 429 with any
   * body (plain text, empty) is recorded with its `Retry-After`.
   */
  checkResponse?: (response: Response) => Promise<Response>;
}>;

export async function cfFetch<T>(
  url: string,
  apiToken: string,
  init?: RequestInit,
  options: CfFetchOptions = {},
): Promise<T> {
  const { result } = await cfFetchEnvelope<T>(url, apiToken, init, options);
  return result;
}

async function cfFetchEnvelope<T>(
  url: string,
  apiToken: string,
  init?: RequestInit,
  options: CfFetchOptions = {},
): Promise<CfApiResult<T>> {
  const deadline = new AbortController();
  const method = init?.method ?? 'GET';
  const pathname = new URL(url).pathname;
  const timer = setTimeout(() => {
    deadline.abort(
      new Error(
        `Cloudflare API request timed out after 60 seconds: ${method} ${pathname}.` +
          (method === 'GET' || method === 'HEAD'
            ? ''
            : ' The write may have succeeded; inspect its state before retrying.'),
      ),
    );
  }, 60_000);
  const signal = init?.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal;
  try {
    signal.throwIfAborted();
    const headers = new Headers(init?.headers);
    if (!headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${apiToken}`);
    }
    if (!headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const response = await fetch(url, {
      ...init,
      signal,
      headers,
    });
    const checked = (await options.checkResponse?.(response)) ?? response;
    // Keep the same deadline through the body read: receiving headers does
    // not prove a stalled provider response has completed. Never replay writes.
    return await readCloudflareEnvelope<T>(checked, method, url);
  } catch (error) {
    if (deadline.signal.aborted && !init?.signal?.aborted) {
      throw deadline.signal.reason;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export type D1DatabaseInfo = Readonly<{
  uuid: string;
  name: string;
}>;

export async function createD1Database(
  accountId: string,
  apiToken: string,
  name: string,
  options: { readReplication?: boolean } = {},
): Promise<D1DatabaseInfo> {
  return cfFetch<D1DatabaseInfo>(`${CF_API_BASE}/${accountId}/d1/database`, apiToken, {
    method: 'POST',
    body: JSON.stringify({
      name,
      ...(options.readReplication !== undefined && {
        read_replication: { mode: options.readReplication ? 'auto' : 'disabled' },
      }),
    }),
  });
}

export async function setD1ReadReplication(
  accountId: string,
  apiToken: string,
  databaseId: string,
  readReplication: boolean,
): Promise<void> {
  await cfFetch<D1DatabaseInfo>(`${CF_API_BASE}/${accountId}/d1/database/${databaseId}`, apiToken, {
    method: 'PUT',
    body: JSON.stringify({ read_replication: { mode: readReplication ? 'auto' : 'disabled' } }),
  });
}

export type KVNamespaceInfo = Readonly<{
  id: string;
  title: string;
}>;

export async function createKVNamespace(
  accountId: string,
  apiToken: string,
  title: string,
): Promise<KVNamespaceInfo> {
  return cfFetch<KVNamespaceInfo>(`${CF_API_BASE}/${accountId}/storage/kv/namespaces`, apiToken, {
    method: 'POST',
    body: JSON.stringify({ title }),
  });
}

type FlagshipApp = Readonly<{ id: string; name: string }>;

function flagshipAppsUrl(accountId: string) {
  return `${CF_API_BASE}/${encodeURIComponent(accountId)}/flagship/apps`;
}

export function flagshipAppUrl(accountId: string, appId: string): string {
  return `${flagshipAppsUrl(accountId)}/${encodeURIComponent(appId)}`;
}

export async function ensureFlagshipApp(
  accountId: string,
  apiToken: string,
  name: string,
): Promise<{ id: string; created: boolean }> {
  const url = flagshipAppsUrl(accountId);
  const pageUrl = new URL(url);
  const seenCursors = new Set<string>();
  let found: FlagshipApp | undefined;
  while (true) {
    const page = await cfFetchEnvelope<ReadonlyArray<FlagshipApp>>(pageUrl.href, apiToken);
    for (const app of page.result) {
      if (app.name === name) {
        if (found) {
          throw new Error(
            `Multiple Flagship apps are named "${name}". Resolve the duplicates before deploying again.`,
          );
        }
        found = app;
      }
    }
    const cursor = page.result_info?.cursor;
    if (!cursor) {
      break;
    }
    if (seenCursors.has(cursor)) {
      throw new Error('Cloudflare returned a repeated cursor when listing Flagship apps.');
    }
    seenCursors.add(cursor);
    pageUrl.searchParams.set('cursor', cursor);
  }
  const app =
    found ??
    (await cfFetch<FlagshipApp>(url, apiToken, {
      method: 'POST',
      body: JSON.stringify({ name }),
    }));
  if (typeof app?.id !== 'string' || !app.id) {
    throw new Error(`Cloudflare did not return the ID for Flagship app "${name}".`);
  }
  return { id: app.id, created: !found };
}

export async function deleteFlagshipApp(
  accountId: string,
  apiToken: string,
  appId: string,
): Promise<void> {
  await cfFetch(flagshipAppUrl(accountId, appId), apiToken, { method: 'DELETE' });
}

export type R2BucketInfo = Readonly<{
  name: string;
}>;

export async function createR2Bucket(
  accountId: string,
  apiToken: string,
  name: string,
  locationHint?: R2LocationHint,
): Promise<R2BucketInfo> {
  return cfFetch<R2BucketInfo>(`${CF_API_BASE}/${accountId}/r2/buckets`, apiToken, {
    method: 'POST',
    body: JSON.stringify({ name, ...(locationHint ? { locationHint } : {}) }),
  });
}

/**
 * Pages through a Cloudflare list endpoint for the item named exactly `name`.
 * KV lists all namespaces, D1 searches names, and Queues filters by exact name.
 * Check the returned name before adopting any resource. Names are unique
 * per account, so the first exact match is the only one.
 */
async function findByExactName<T>(
  url: string,
  apiToken: string,
  name: string,
  nameOf: (item: T) => string,
  perPage: number,
): Promise<T | undefined> {
  let seen = 0;
  let previous: string | undefined;
  for (let page = 1; page <= EXACT_NAME_PAGE_CAP; page++) {
    const pageUrl = new URL(url);
    pageUrl.searchParams.set('page', String(page));
    pageUrl.searchParams.set('per_page', String(perPage));
    const { result, result_info: info } = await cfFetchEnvelope<ReadonlyArray<T>>(
      pageUrl.href,
      apiToken,
    );
    const match = result.find((item) => nameOf(item) === name);
    if (match) {
      return match;
    }
    seen += result.length;
    // An endpoint that ignores `page` repeats the same list; it has been read.
    const signature = JSON.stringify(result);
    // Prefer the provider's totals; it may serve fewer items per page than asked.
    const pageSize = info?.per_page ?? perPage;
    const done =
      result.length === 0 ||
      signature === previous ||
      (typeof info?.total_pages === 'number'
        ? page >= info.total_pages
        : typeof info?.total_count === 'number'
          ? seen >= info.total_count
          : result.length < pageSize);
    if (done) {
      return undefined;
    }
    previous = signature;
  }
  throw new Error(
    `Cloudflare returned more than ${EXACT_NAME_PAGE_CAP} pages looking for ${name}.`,
  );
}

export async function getD1DatabaseByName(
  accountId: string,
  apiToken: string,
  name: string,
): Promise<D1DatabaseInfo> {
  const params = new URLSearchParams({ name });
  const match = await findByExactName<D1DatabaseInfo>(
    `${CF_API_BASE}/${accountId}/d1/database?${params}`,
    apiToken,
    name,
    (database) => database.name,
    1000,
  );
  if (!match) {
    throw new Error(`D1 database not found: ${name}`);
  }
  return match;
}

export async function getKVNamespaceByTitle(
  accountId: string,
  apiToken: string,
  title: string,
): Promise<KVNamespaceInfo> {
  const match = await findByExactName<KVNamespaceInfo>(
    `${CF_API_BASE}/${accountId}/storage/kv/namespaces`,
    apiToken,
    title,
    (namespace) => namespace.title,
    1000,
  );
  if (!match) {
    throw new Error(`KV namespace not found: ${title}`);
  }
  return match;
}

export async function getQueueByName(
  accountId: string,
  apiToken: string,
  name: string,
): Promise<QueueInfo> {
  const params = new URLSearchParams({ name });
  // One shared account holds every project's queues; 100 per page × the page
  // cap covers the 10,000-queue account limit. The CLI sends the same size.
  const match = await findByExactName<QueueInfo>(
    `${CF_API_BASE}/${accountId}/queues?${params}`,
    apiToken,
    name,
    (queue) => queue.queue_name,
    100,
  );
  if (!match) {
    throw new Error(`Queue not found: ${name}`);
  }
  return match;
}

export async function deleteD1Database(
  accountId: string,
  apiToken: string,
  databaseId: string,
): Promise<void> {
  await cfFetch(`${CF_API_BASE}/${accountId}/d1/database/${databaseId}`, apiToken, {
    method: 'DELETE',
  });
}

export async function deleteKVNamespace(
  accountId: string,
  apiToken: string,
  namespaceId: string,
): Promise<void> {
  await cfFetch(`${CF_API_BASE}/${accountId}/storage/kv/namespaces/${namespaceId}`, apiToken, {
    method: 'DELETE',
  });
}

export async function deleteR2Bucket(
  accountId: string,
  apiToken: string,
  bucketName: string,
): Promise<void> {
  await cfFetch(`${CF_API_BASE}/${accountId}/r2/buckets/${bucketName}`, apiToken, {
    method: 'DELETE',
  });
}

// --- Queues ---

export type QueueInfo = Readonly<{
  queue_id: string;
  queue_name: string;
}>;

export async function createQueue(
  accountId: string,
  apiToken: string,
  name: string,
): Promise<QueueInfo> {
  return cfFetch<QueueInfo>(`${CF_API_BASE}/${accountId}/queues`, apiToken, {
    method: 'POST',
    body: JSON.stringify({ queue_name: name }),
  });
}

export type QueueConsumerSettings = Readonly<{
  batch_size?: number;
  max_wait_time_ms?: number;
  max_concurrency?: number;
  max_retries?: number;
  retry_delay?: number;
}>;

export type QueueConsumerInfo = Readonly<{
  consumer_id: string;
  // CF Queues API asymmetry: POST/PUT bodies use `script_name`, but
  // GET /queues/{id}/consumers returns the subscribed worker under
  // `script`. Reading `script_name` would return `undefined` for every
  // consumer and misreport a same-script re-deploy as an ownership conflict.
  script: string;
  type: string;
  settings: QueueConsumerSettings;
}>;

/** Read this script's exact consumer state without touching another owner. */
export async function snapshotQueueConsumer(
  accountId: string,
  apiToken: string,
  queueId: string,
  scriptName: string,
): Promise<QueueConsumerInfo | null> {
  const consumers = await cfFetch<ReadonlyArray<QueueConsumerInfo>>(
    `${CF_API_BASE}/${accountId}/queues/${queueId}/consumers`,
    apiToken,
  );
  return consumers.find((consumer) => consumer.script === scriptName) ?? null;
}

/** Remove only this script's consumer, leaving a conflicting owner untouched. */
export async function removeQueueConsumer(
  accountId: string,
  apiToken: string,
  queueId: string,
  scriptName: string,
): Promise<void> {
  const existing = await snapshotQueueConsumer(accountId, apiToken, queueId, scriptName);
  if (!existing) {
    return;
  }
  await cfFetch(
    `${CF_API_BASE}/${accountId}/queues/${queueId}/consumers/${existing.consumer_id}`,
    apiToken,
    { method: 'DELETE' },
  );
}

/** Restore a consumer snapshot exactly, or restore its prior absence. */
export async function restoreQueueConsumer(
  accountId: string,
  apiToken: string,
  queueId: string,
  scriptName: string,
  snapshot: QueueConsumerInfo | null,
): Promise<void> {
  if (!snapshot) {
    await removeQueueConsumer(accountId, apiToken, queueId, scriptName);
    return;
  }
  const consumersUrl = `${CF_API_BASE}/${accountId}/queues/${queueId}/consumers`;
  const current = await snapshotQueueConsumer(accountId, apiToken, queueId, scriptName);
  const body = JSON.stringify({
    script_name: snapshot.script,
    type: snapshot.type,
    settings: snapshot.settings,
  });
  if (current) {
    await cfFetch(`${consumersUrl}/${current.consumer_id}`, apiToken, { method: 'PUT', body });
  } else {
    await cfFetch(consumersUrl, apiToken, { method: 'POST', body });
  }
}

/**
 * Result of a queue consumer upsert. `created` = a new consumer was
 * registered. `updated` = our script already owned the consumer (settings
 * may have been PUT). `conflict` = a different script owns the consumer;
 * caller must decide whether to fail or surface a warning. Queue names are
 * derived from projectId so the conflict path is only reachable when a
 * rogue consumer was registered out-of-band.
 */
export type AddQueueConsumerResult =
  | { status: 'created' }
  | { status: 'updated' }
  | { status: 'conflict'; ownerScript: string };

/**
 * Create or update a queue consumer. POST creates on first deploy; on
 * subsequent deploys the POST fails with "already exists" and we PUT
 * to update settings instead.
 */
export async function addQueueConsumer(
  accountId: string,
  apiToken: string,
  queueId: string,
  scriptName: string,
  settings?: QueueConsumerSettings,
): Promise<AddQueueConsumerResult> {
  const consumersUrl = `${CF_API_BASE}/${accountId}/queues/${queueId}/consumers`;
  const consumerBody = {
    script_name: scriptName,
    type: 'worker',
    ...(settings && { settings }),
  };

  try {
    await cfFetch(consumersUrl, apiToken, {
      method: 'POST',
      body: JSON.stringify(consumerBody),
    });
    return { status: 'created' };
  } catch (err) {
    if (
      !(err instanceof Error) ||
      (!err.message.toLowerCase().includes('already exists') &&
        !err.message.toLowerCase().includes('already has a consumer'))
    ) {
      throw err;
    }
  }

  // Consumer exists — find ours and update settings
  const consumers = await cfFetch<ReadonlyArray<QueueConsumerInfo>>(consumersUrl, apiToken);
  const existingConsumer = consumers.find((consumer) => consumer.script === scriptName);

  if (!existingConsumer) {
    // A different script owns this consumer. Surface the owner so the
    // caller can emit a deploy warning; do not throw — the deploy should
    // still complete so other queues in the same manifest can succeed.
    const ownerScript = consumers[0]?.script ?? 'unknown';
    return { status: 'conflict', ownerScript };
  }

  if (settings) {
    await cfFetch(`${consumersUrl}/${existingConsumer.consumer_id}`, apiToken, {
      method: 'PUT',
      body: JSON.stringify(consumerBody),
    });
  }
  return { status: 'updated' };
}

export async function deleteQueue(
  accountId: string,
  apiToken: string,
  queueId: string,
): Promise<void> {
  await cfFetch(`${CF_API_BASE}/${accountId}/queues/${queueId}`, apiToken, {
    method: 'DELETE',
  });
}

type DispatchWorkerBinding = Readonly<{
  type: string;
  name: string;
  text?: string;
}>;

export type ProxyTokenLookup =
  | { kind: 'found'; token: string }
  | { kind: 'missing' }
  | { kind: 'error'; error: Error };

/**
 * Read the `__VOID_PROXY_TOKEN` plain-text binding that was baked into a
 * user worker at deploy time. Used on rollback/backfill so we hand
 * dispatch the EXACT token the target worker expects, rather than
 * re-deriving from the current `JWT_SECRET` — which would 401 if the
 * secret had rotated since that deployment was live.
 *
 * Returns a typed result so callers can distinguish:
 *   - `found`: use the baked token as-is.
 *   - `missing`: bindings list returned but no `__VOID_PROXY_TOKEN` —
 *     a legacy worker. Callers may fall back to re-derivation with a
 *     visible warning.
 *   - `error`: CF API failure (rate limit, transport, auth, 5xx).
 *     Callers MUST NOT fall back silently — a transient error must
 *     not end up writing a mismatched token that 401s after a
 *     `JWT_SECRET` rotation.
 */
export async function getDispatchWorkerProxyToken(
  accountId: string,
  apiToken: string,
  dispatchNamespace: string,
  scriptName: string,
): Promise<ProxyTokenLookup> {
  const url = `${CF_API_BASE}/${accountId}/workers/dispatch/namespaces/${dispatchNamespace}/scripts/${scriptName}/bindings`;
  let bindings: ReadonlyArray<DispatchWorkerBinding>;
  try {
    bindings = await cfFetch<ReadonlyArray<DispatchWorkerBinding>>(url, apiToken);
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    return { kind: 'error', error };
  }
  const token = bindings.find(
    (binding) => binding.type === 'plain_text' && binding.name === '__VOID_PROXY_TOKEN',
  )?.text;
  if (!token) {
    return { kind: 'missing' };
  }
  return { kind: 'found', token };
}

// --- Custom Hostnames (CF for SaaS) ---

export type CustomHostnameInfo = Readonly<{
  id: string;
  hostname: string;
  status: string;
  created_at?: string;
  ssl: Readonly<{
    status: string;
    method?: 'http' | 'txt' | 'email';
    type?: string;
    txt_name?: string;
    txt_value?: string;
    validation_records?: ReadonlyArray<
      Readonly<{
        txt_name?: string;
        txt_value?: string;
        status?: string;
      }>
    >;
  }>;
  ownership_verification?: Readonly<{
    type: 'txt';
    name: string;
    value: string;
  }>;
  // CF's HTTP-based ownership challenge. Returned alongside (or instead of)
  // the TXT `ownership_verification` depending on the hostname's state. The
  // activation gate must treat the presence of EITHER as "ownership not yet
  // settled" — keying on the TXT field alone would let an HTTP-satisfiable
  // (wildcard-routable) ownership slip through.
  ownership_verification_http?: Readonly<{
    http_url: string;
    http_body: string;
  }>;
  custom_metadata?: Readonly<Record<string, string>>;
  verification_errors?: ReadonlyArray<string>;
}>;

// Do NOT add `custom_metadata` here — it's a paid Enterprise SSL-for-SaaS
// add-on that our CF account is not provisioned for. Sending the field
// makes CF reject every create with "No custom metadata access has been
// allocated for this zone or account", breaking `void domain add`.
// Forensic attribution is already persisted server-side in the `domains`
// table (project_id, user_id, created_at) keyed by cf_hostname_id.
export async function createCustomHostname(
  zoneId: string,
  apiToken: string,
  hostname: string,
): Promise<CustomHostnameInfo> {
  return cfFetch<CustomHostnameInfo>(`${CF_ZONE_API_BASE}/${zoneId}/custom_hostnames`, apiToken, {
    method: 'POST',
    body: JSON.stringify({
      hostname,
      ssl: { method: 'http', type: 'dv' },
    }),
  });
}

export async function getCustomHostnameByHostname(
  zoneId: string,
  apiToken: string,
  hostname: string,
): Promise<CustomHostnameInfo | null> {
  const params = new URLSearchParams({
    hostname,
    per_page: '50',
  });
  const matches = await cfFetch<ReadonlyArray<CustomHostnameInfo>>(
    `${CF_ZONE_API_BASE}/${zoneId}/custom_hostnames?${params}`,
    apiToken,
  );
  return matches.find((match) => match.hostname === hostname) ?? null;
}

export async function getCustomHostname(
  zoneId: string,
  apiToken: string,
  hostnameId: string,
  options?: CfFetchOptions,
): Promise<CustomHostnameInfo> {
  return cfFetch<CustomHostnameInfo>(
    `${CF_ZONE_API_BASE}/${zoneId}/custom_hostnames/${hostnameId}`,
    apiToken,
    undefined,
    options,
  );
}

// Re-send the SSL block via PATCH to re-trigger HTTP DCV. Void's flow is
// add-domain-first: `void domain add` creates the custom hostname with
// `ssl.method:'http'` BEFORE the user points the CNAME at `cname.void.app`.
// Per CF's Create Custom Hostname API docs, "If `http` is used and the domain
// is not already pointing to the Managed CNAME host, the PATCH method must be
// used once it is" to complete validation. Our cron/status path otherwise only
// GETs the hostname, so an add-first domain that the user later fixes can stay
// pending forever (or get CF-deleted after 7 days). A no-change PATCH re-sends
// the same `ssl` block, which both re-triggers HTTP DCV and resets CF's decaying
// validation-retry backoff (per CF's realtime-validation behavior).
export async function patchCustomHostname(
  zoneId: string,
  apiToken: string,
  hostnameId: string,
): Promise<CustomHostnameInfo> {
  return cfFetch<CustomHostnameInfo>(
    `${CF_ZONE_API_BASE}/${zoneId}/custom_hostnames/${hostnameId}`,
    apiToken,
    {
      method: 'PATCH',
      body: JSON.stringify({ ssl: { method: 'http', type: 'dv' } }),
    },
  );
}

export async function deleteCustomHostname(
  zoneId: string,
  apiToken: string,
  hostnameId: string,
): Promise<void> {
  await cfFetch(`${CF_ZONE_API_BASE}/${zoneId}/custom_hostnames/${hostnameId}`, apiToken, {
    method: 'DELETE',
  });
}

// --- Hyperdrive ---

export type HyperdriveInfo = Readonly<{
  id: string;
  name: string;
}>;

type HyperdriveOrigin = Readonly<{
  database: string;
  host: string;
  password: string;
  port?: number;
  scheme: 'postgres' | 'postgresql' | 'mysql';
  user: string;
}>;

type HyperdriveConfigPayload = Readonly<{
  name?: string;
  origin: HyperdriveOrigin;
}>;

function decodeUrlPart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new InvalidHyperdriveConnectionStringError(
      'Invalid Hyperdrive connection string encoding.',
    );
  }
}

export function parseHyperdriveConnectionString(connectionString: string): HyperdriveConfigPayload {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new InvalidHyperdriveConnectionStringError('Invalid Hyperdrive connection string.');
  }

  const scheme = url.protocol.slice(0, -1);
  if (scheme !== 'postgres' && scheme !== 'postgresql' && scheme !== 'mysql') {
    throw new InvalidHyperdriveConnectionStringError(
      'Connection string must start with "postgres://", "postgresql://", or "mysql://".',
    );
  }
  if (!url.hostname) {
    throw new InvalidHyperdriveConnectionStringError(
      'Hyperdrive connection string must include a host.',
    );
  }
  if (!url.username) {
    throw new InvalidHyperdriveConnectionStringError(
      'Hyperdrive connection string must include a user.',
    );
  }
  if (!url.password) {
    throw new InvalidHyperdriveConnectionStringError(
      'Hyperdrive connection string must include a password.',
    );
  }

  const database = decodeUrlPart(url.pathname.replace(/^\/+/, ''));
  if (!database) {
    throw new InvalidHyperdriveConnectionStringError(
      'Hyperdrive connection string must include a database name.',
    );
  }

  const port = url.port ? Number(url.port) : scheme === 'mysql' ? 3306 : 5432;
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new InvalidHyperdriveConnectionStringError(
      'Hyperdrive connection string port is invalid.',
    );
  }

  const sslmode = url.searchParams.get('sslmode');
  if (sslmode && sslmode !== 'require' && sslmode !== 'verify-ca' && sslmode !== 'verify-full') {
    throw new InvalidHyperdriveConnectionStringError(
      'Unsupported sslmode. Cloudflare Hyperdrive supports "require", "verify-ca", or "verify-full".',
    );
  }
  // No `mtls` is sent. A new Hyperdrive gets Cloudflare's default `require` mode, and a PUT
  // keeps the TLS settings already on the Hyperdrive. The verify modes need a CA certificate
  // uploaded to Cloudflare, which a URL cannot carry; `sslrootcert` names a file on the client.

  return {
    origin: {
      database,
      host: url.hostname,
      password: decodeUrlPart(url.password),
      port,
      scheme,
      user: decodeUrlPart(url.username),
    },
  };
}

export async function createHyperdrive(
  accountId: string,
  apiToken: string,
  name: string,
  connectionString: string,
): Promise<HyperdriveInfo> {
  const payload = {
    name,
    caching: { disabled: true },
    ...parseHyperdriveConnectionString(connectionString),
  };
  return cfFetch<HyperdriveInfo>(`${CF_API_BASE}/${accountId}/hyperdrive/configs`, apiToken, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updateHyperdrive(
  accountId: string,
  apiToken: string,
  hyperdriveId: string,
  connectionString: string,
  name?: string,
): Promise<HyperdriveInfo> {
  const payload = {
    ...(name === undefined ? {} : { name }),
    caching: { disabled: true },
    ...parseHyperdriveConnectionString(connectionString),
  };
  return cfFetch<HyperdriveInfo>(
    `${CF_API_BASE}/${accountId}/hyperdrive/configs/${hyperdriveId}`,
    apiToken,
    {
      method: 'PUT',
      body: JSON.stringify(payload),
    },
  );
}

/**
 * Hyperdrive never invalidates cached reads when the app writes, so project
 * databases run uncached. A config may predate this setting, so deploys
 * converge it. PATCH changes caching only and needs no origin password.
 */
export async function ensureHyperdriveCachingDisabled(
  accountId: string,
  apiToken: string,
  hyperdriveId: string,
): Promise<void> {
  const url = `${CF_API_BASE}/${accountId}/hyperdrive/configs/${hyperdriveId}`;
  const config = await cfFetch<Readonly<{ caching?: Readonly<{ disabled?: boolean }> }>>(
    url,
    apiToken,
  );
  if (config.caching?.disabled === true) {
    return;
  }
  await cfFetch(url, apiToken, {
    method: 'PATCH',
    body: JSON.stringify({ caching: { disabled: true } }),
  });
}

export async function deleteHyperdrive(
  accountId: string,
  apiToken: string,
  hyperdriveId: string,
): Promise<void> {
  await cfFetch(`${CF_API_BASE}/${accountId}/hyperdrive/configs/${hyperdriveId}`, apiToken, {
    method: 'DELETE',
  });
}

export async function getHyperdriveByName(
  accountId: string,
  apiToken: string,
  name: string,
): Promise<HyperdriveInfo> {
  const result = await cfFetch<ReadonlyArray<HyperdriveInfo>>(
    `${CF_API_BASE}/${accountId}/hyperdrive/configs`,
    apiToken,
  );
  const match = result.find((hyperdrive) => hyperdrive.name === name);
  if (!match) {
    throw new Error(`Hyperdrive config not found: ${name}`);
  }
  return match;
}

// --- Cache Purge ---

export async function purgeZoneCache(
  zoneId: string,
  apiToken: string,
  files: ReadonlyArray<string>,
): Promise<void> {
  // CF API allows max 100 URLs per purge request (Free/Pro/Business)
  for (let i = 0; i < files.length; i += 100) {
    const batch = files.slice(i, i + 100);
    await cfFetch(`${CF_ZONE_API_BASE}/${zoneId}/purge_cache`, apiToken, {
      method: 'POST',
      body: JSON.stringify({ files: batch }),
    });
  }
}

// --- Artifacts ---

/** Runs a Cloudflare delete, treating an object that is already gone as deleted. */
export async function ignoreMissingCloudflareObject(operation: () => Promise<void>): Promise<void> {
  try {
    await operation();
  } catch (error) {
    if (error instanceof CloudflareApiError && error.status === 404) {
      return;
    }
    throw error;
  }
}

/**
 * Cloudflare calls one step of an Artifacts cleanup job makes at most. Every call uses the
 * runtime token's 1,200 calls per 5 minutes, which deploys share, so a namespace with thousands
 * of repositories is worked through over many scheduled runs instead of in one burst.
 */
export const ARTIFACTS_CALLS_PER_STEP = 100;

/** Repositories one revocation step lists at a time; each costs at least one token list. */
const ARTIFACTS_REPOS_PER_TOKEN_PASS = 20;
const ARTIFACTS_TOKENS_PER_PAGE = 100;

/** How far one Artifacts cleanup step got. */
export type ArtifactsCleanupStep =
  | Readonly<{ state: 'done' }>
  /** Resume from this repository list cursor; `''` starts the list again. */
  | Readonly<{ state: 'continue'; cursor: string }>
  /** Cloudflare is still deleting the namespace's repositories, so it cannot go yet. */
  | Readonly<{ state: 'wait' }>;

function artifactsNamespaceUrl(accountId: string, namespace: string): string {
  return `${CF_API_BASE}/${accountId}/artifacts/namespaces/${encodeURIComponent(namespace)}`;
}

/** One page of repository names, or null when the namespace does not exist. */
async function listArtifactsRepoPage(
  accountId: string,
  apiToken: string,
  namespace: string,
  cursor: string,
  limit: number,
): Promise<Readonly<{ names: ReadonlyArray<string>; cursor: string }> | null> {
  const query = new URLSearchParams({ limit: String(limit), ...(cursor ? { cursor } : {}) });
  let page: CfApiResult<ReadonlyArray<{ name: string }> | null>;
  try {
    page = await cfFetchEnvelope<ReadonlyArray<{ name: string }> | null>(
      `${artifactsNamespaceUrl(accountId, namespace)}/repos?${query}`,
      apiToken,
    );
  } catch (error) {
    // Artifacts creates a namespace with its first repository, so one never used is missing.
    if (error instanceof CloudflareApiError && error.status === 404) {
      return null;
    }
    throw error;
  }
  const repos = page.result ?? [];
  return {
    names: repos.map((repo) => repo.name),
    cursor: repos.length > 0 ? (page.result_info?.cursor ?? '') : '',
  };
}

/**
 * Deletes a project's namespace in steps: each repository, then the namespace. Cloudflare
 * deletes repositories asynchronously and refuses a namespace that still holds one (409), which
 * the step reports as `wait`.
 */
export async function deleteArtifactsNamespaceStep(
  accountId: string,
  apiToken: string,
  namespace: string,
  cursor: string,
): Promise<ArtifactsCleanupStep> {
  const base = artifactsNamespaceUrl(accountId, namespace);
  let calls = 0;
  let next = cursor;
  for (;;) {
    // One call lists the page, and one stays for deleting the namespace after the last page.
    const page = await listArtifactsRepoPage(
      accountId,
      apiToken,
      namespace,
      next,
      ARTIFACTS_CALLS_PER_STEP - calls - 2,
    );
    calls += 1;
    if (!page) {
      return { state: 'done' };
    }
    for (const name of page.names) {
      await ignoreMissingCloudflareObject(async () => {
        await cfFetch<unknown>(`${base}/repos/${encodeURIComponent(name)}`, apiToken, {
          method: 'DELETE',
        });
      });
      calls += 1;
    }
    if (page.cursor) {
      next = page.cursor;
      // The next page needs a list call, a delete and the namespace delete.
      if (calls + 3 > ARTIFACTS_CALLS_PER_STEP) {
        return { state: 'continue', cursor: next };
      }
      continue;
    }
    try {
      await ignoreMissingCloudflareObject(async () => {
        await cfFetch<unknown>(
          base,
          apiToken,
          { method: 'DELETE' },
          {
            // A deleted namespace answers 204 with no envelope.
            checkResponse: async (response) =>
              response.status === 204
                ? Response.json({ success: true, errors: [], result: null })
                : response,
          },
        );
      });
    } catch (error) {
      if (error instanceof CloudflareApiError && error.status === 409) {
        return { state: 'wait' };
      }
      throw error;
    }
    return { state: 'done' };
  }
}

/**
 * Revokes every active Git token in a project's namespace in steps. A revoked token leaves the
 * active list, so a repository whose tokens a step did not finish shows only the rest next time.
 */
export async function revokeArtifactsTokensStep(
  accountId: string,
  apiToken: string,
  namespace: string,
  cursor: string,
): Promise<ArtifactsCleanupStep> {
  const base = artifactsNamespaceUrl(accountId, namespace);
  let calls = 0;
  let next = cursor;
  while (calls + 1 + ARTIFACTS_REPOS_PER_TOKEN_PASS < ARTIFACTS_CALLS_PER_STEP) {
    const page = await listArtifactsRepoPage(
      accountId,
      apiToken,
      namespace,
      next,
      ARTIFACTS_REPOS_PER_TOKEN_PASS,
    );
    calls += 1;
    if (!page) {
      return { state: 'done' };
    }
    for (const name of page.names) {
      const tokensUrl = `${base}/repos/${encodeURIComponent(name)}/tokens?${new URLSearchParams({
        state: 'active',
        per_page: String(ARTIFACTS_TOKENS_PER_PAGE),
        page: '1',
      })}`;
      let active: ReadonlyArray<{ id: string }>;
      do {
        if (calls >= ARTIFACTS_CALLS_PER_STEP) {
          // List this page again; repositories already done cost one call each.
          return { state: 'continue', cursor: next };
        }
        calls += 1;
        try {
          active = (await cfFetch<ReadonlyArray<{ id: string }> | null>(tokensUrl, apiToken)) ?? [];
        } catch (error) {
          // Deleted after the repository list was read.
          if (error instanceof CloudflareApiError && error.status === 404) {
            break;
          }
          throw error;
        }
        for (const token of active) {
          if (calls >= ARTIFACTS_CALLS_PER_STEP) {
            return { state: 'continue', cursor: next };
          }
          await ignoreMissingCloudflareObject(async () => {
            await cfFetch<unknown>(`${base}/tokens/${encodeURIComponent(token.id)}`, apiToken, {
              method: 'DELETE',
            });
          });
          calls += 1;
        }
      } while (active.length === ARTIFACTS_TOKENS_PER_PAGE);
    }
    if (!page.cursor) {
      return { state: 'done' };
    }
    next = page.cursor;
  }
  return { state: 'continue', cursor: next };
}
