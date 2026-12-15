import { readUsageSigningKey, signUsageEvent } from '@voidcloud/api/usage-auth';
import type { ContentClass } from './content-class.ts';
import type { Env } from './env.ts';
import type { PageView, RequestLabels } from './page-view.ts';
import type { PeopleFields } from './people.ts';

export type RequestType = 'api' | 'static' | 'ssr' | 'isr' | 'websocket';
export type FailureKind =
  | 'platform-static-asset-timeout'
  | 'platform-static-asset-error'
  | 'platform-static-asset-missing';

/**
 * Where the response came from, stored in double8. `unknown` (0) is also what
 * rows from before row v2 read.
 *
 * - `dynamic`: the app's Worker answered a path no Void cache holds.
 * - `hit`: an edge cache entry (`caches.default`) answered.
 * - `stale`: an expired ISR entry answered while it revalidates.
 * - `miss`: a cacheable path missed every cache and the app's Worker answered.
 * - `bypass`: an ISR page skipped the cache (cookie, auth, Range, an old Pages client).
 * - `storage`: Void's own storage (R2/KV) answered without running the app:
 *   static deploy files, a fresh ISR entry from R2, a recent deploy's asset.
 * - `unknown`: dispatch answered on its own, such as a redirect rule.
 */
export type CacheStatus = keyof typeof CACHE_STATUS_CODES;

const CACHE_STATUS_CODES = {
  unknown: 0,
  dynamic: 1,
  hit: 2,
  stale: 3,
  miss: 4,
  bypass: 5,
  storage: 6,
} as const;

/** double6 of every row this dispatch writes; older rows read 1 or 0. */
const ROW_VERSION = 2;

// A row must stay far below the 16 KB blob budget (see `truncateUtf8`
// below): a row over it is dropped, and with it the billing count. Paths and
// the user agent are the long values; hosts are capped too because the
// referrer host comes straight from a request header. Worst case is under 3 KB.
export const MAX_VIEW_PATH_BYTES = 512;
const MAX_VIEW_HOST_BYTES = 256;
export const MAX_USER_AGENT_BYTES = 512;
const MAX_LABEL_BYTES = 128;
const VIEW_BLOB_COUNT = 4;

/**
 * Write the one `void_requests` row for a request.
 *
 * Every request gets exactly one row; billing sums double1 per row. Every row
 * has 19 blobs and 10 doubles (row v2, see the dispatch README):
 *
 *   blob1-6  project ID · type · method · status · slug or host · failure kind
 *   blob7-10 page view only, `''` otherwise: kind · path · host · referrer host
 *   blob11-15 every row: country · device · browser · bot label · bot group
 *   blob16 raw User-Agent · blob17 path before any rewrite · blob18 host
 *   blob19 deploy ID (`routing.version`, `''` when the entry has none)
 *   double1 1 · double2 bytes · double3 ms · double4 always 0 (the proxy's
 *   browser time lives there) · double5 1 for a page view · double6 2 (row
 *   version) · double7 content class · double8 cache status · double9 1 for a
 *   view that starts a visit · double10 1 for a preview request
 *
 * Blobs 11-19 and doubles 6-8 and 10 are request data: they follow
 * runtime-logs mode, not the project's analytics switch. With
 * `PLATFORM_RUNTIME_LOGS=minimal` the view path, referrer, user agent and
 * request path are empty; the bounded labels stay.
 */
export function recordRequest(
  env: Env,
  data: {
    projectId: string;
    type: RequestType;
    method: string;
    status: number;
    responseBytes: number;
    durationMs: number;
    slug: string;
    failureKind?: FailureKind;
    /** Visitor's User-Agent header, `null` when missing. */
    userAgent: string | null;
    /** Path the visitor asked for, before any rewrite. No query string. */
    path: string;
    /** Request host, lowercase and without a port. */
    host: string;
    /** Country, device, browser and bot labels from the one UA parse. */
    labels: RequestLabels;
    /** `routing.version`; `''` when the routing entry has none. */
    deployId: string;
    contentClass: ContentClass;
    cacheStatus: CacheStatus;
    /** A private preview or `preview-` slug request. */
    preview: boolean;
  },
  view?: PageView,
): void {
  const minimal = env.PLATFORM_RUNTIME_LOGS === 'minimal';
  const blobs = [
    data.projectId,
    data.type,
    data.method,
    String(data.status),
    data.slug,
    data.failureKind ?? '',
  ];
  if (view) {
    blobs.push(
      view.kind,
      minimal ? '' : truncateUtf8(view.path, MAX_VIEW_PATH_BYTES),
      truncateUtf8(view.host, MAX_VIEW_HOST_BYTES),
      minimal ? '' : truncateUtf8(view.referrerHost, MAX_VIEW_HOST_BYTES),
    );
  } else {
    // Keep the slots fixed so blob11+ means the same thing on every row.
    blobs.push(...new Array<string>(VIEW_BLOB_COUNT).fill(''));
  }
  blobs.push(
    truncateUtf8(data.labels.country, MAX_VIEW_HOST_BYTES),
    data.labels.device,
    data.labels.browser,
    data.labels.botLabel,
    data.labels.botGroup,
    minimal ? '' : truncateUtf8(data.userAgent ?? '', MAX_USER_AGENT_BYTES),
    minimal ? '' : truncateUtf8(data.path, MAX_VIEW_PATH_BYTES),
    truncateUtf8(data.host, MAX_VIEW_HOST_BYTES),
    truncateUtf8(data.deployId, MAX_LABEL_BYTES),
  );
  const doubles = [
    1,
    data.responseBytes,
    data.durationMs,
    0,
    view ? 1 : 0,
    ROW_VERSION,
    data.contentClass,
    CACHE_STATUS_CODES[data.cacheStatus],
    view?.visit ? 1 : 0,
    data.preview ? 1 : 0,
  ];
  env.ANALYTICS.writeDataPoint({ indexes: [data.projectId], blobs, doubles });
}

/**
 * Split a WfP script name into the pieces the `void_logs` dataset is keyed on.
 *
 * Mirrors `parseScriptName` in `packages/tail/src/index.ts`, restricted to the
 * `user-*` names dispatch can attribute. This MUST agree with the tail worker:
 * `GET /projects/:id/logs` selects on `index1 = 'user-<slug>'`, so a key the
 * tail worker would not have produced is a row the user can never read.
 * `packages/dispatch/test/unit/platform-log.test.ts` asserts the agreement
 * against the tail implementation itself.
 *
 * Returns `null` for anything that is not a user worker, so a platform script
 * name can never be written under a project's key.
 */
export function splitWorkerName(
  workerName: string,
): { projectKey: string; deployId: string } | null {
  if (!workerName.startsWith('user-')) {
    return null;
  }
  const dplIndex = workerName.lastIndexOf('-dpl_');
  if (dplIndex > 4) {
    return {
      projectKey: workerName.slice(0, dplIndex),
      deployId: workerName.slice(dplIndex + 1),
    };
  }
  return { projectKey: workerName, deployId: '' };
}

// Analytics Engine caps the SUM of a data point's blobs at 16 KB. There is no
// per-blob limit, and a data point over the cap is DROPPED — which
// `recordPlatformLog` would then swallow, silently losing the row it exists to
// write. Neither budget is a guess: the longest URL already in `void_logs` is
// 6,703 bytes against a p99 of 195, and this row would otherwise carry the URL
// TWICE (raw in blob4, and as the pathname inside the blob2 message). Together
// these two caps hold every blob set under ~3.5 KB no matter the input, which
// is a deterministic bound rather than an average-case one.
const MAX_LOG_URL_BYTES = 2048;
const MAX_LOG_PATH_BYTES = 1024;

/**
 * Cut `value` to at most `maxBytes` of UTF-8, on a character boundary.
 *
 * The budget must be measured in the bytes that actually go on the wire, not in
 * UTF-16 code units — one CJK character is 1 unit and 3 bytes. Cutting mid
 * sequence is worse than useless: the split tail decodes to U+FFFD, which is
 * itself 3 bytes and pushes the field back over its budget. So the slice walks
 * back over continuation bytes and drops an incomplete lead byte before
 * decoding. A truncated value ends in an ellipsis so the reader can tell.
 */
export function truncateUtf8(value: string, maxBytes: number): string {
  const encoded = new TextEncoder().encode(value);
  if (encoded.length <= maxBytes) {
    return value;
  }

  const ellipsis = '…'; // 3 bytes in UTF-8
  if (maxBytes < 3) {
    return '';
  }

  // Provisional cut, leaving room for the ellipsis. `encoded.length > maxBytes`
  // here, so this index is always in range.
  let end = maxBytes - 3;

  // If the byte AT the cut is a continuation byte (0b10xxxxxx) then the cut
  // falls inside a character — walk back to that character's lead byte, which
  // `slice(0, end)` then excludes. A cut already on a boundary stops at once,
  // so a whole character is never dropped needlessly.
  while (end > 0 && (encoded[end] & 0xc0) === 0x80) {
    end--;
  }

  return new TextDecoder().decode(encoded.slice(0, end)) + ellipsis;
}

/**
 * Write one row into `void_logs` explaining a 503 that dispatch generated.
 *
 * A worker cut at the dispatch budget never returns, so it emits no tail event
 * of its own worth reading: the runtime records the invocation as `canceled`,
 * which is indistinguishable from a real client hang-up. Only dispatch knows it
 * was the one that hung up, so only dispatch can say so. Without this row
 * `void project logs` is empty for exactly the failure the user most needs
 * explained.
 *
 * The row is the same seven-blob/two-double shape `packages/tail/src/index.ts`
 * writes, so the existing read path needs no change. `outcome` is `canceled` to
 * match the tail row for the same invocation rather than invent a status.
 *
 * With `PLATFORM_RUNTIME_LOGS=minimal` the row carries no URL: blob4 is empty
 * and the message names only the method, budget and status.
 *
 * Best effort by construction: every call site is already returning a 503, and
 * an uncaught throw there would surface to the client as a 500. A dropped log
 * line is strictly better than that, so all failures are swallowed.
 */
export function recordPlatformLog(
  env: Env,
  data: {
    workerName: string | undefined;
    method: string;
    url: string;
    status: number;
    timeoutMs: number;
  },
): void {
  if (!data.workerName) {
    return;
  }
  const parsed = splitWorkerName(data.workerName);
  if (!parsed) {
    return;
  }

  const minimal = env.PLATFORM_RUNTIME_LOGS === 'minimal';
  let target = '';
  if (!minimal) {
    let pathname = data.url;
    try {
      pathname = new URL(data.url).pathname;
    } catch {
      // Keep the raw string — a message is worth more than a thrown URL parse.
    }
    target = ` ${truncateUtf8(pathname, MAX_LOG_PATH_BYTES)}`;
  }

  const message =
    `Void platform: your worker did not respond within ${data.timeoutMs} ms. ` +
    `${data.method}${target} was cut short and ` +
    `returned ${data.status}. The operation may still have side effects; ` +
    `check its outcome before retrying.`;

  try {
    env.LOGS.writeDataPoint({
      // `projectKey` is NOT truncated. It is the read key, so a shortened one
      // would produce a row `GET /projects/:id/logs` can never select — worse
      // than no row. It is bounded upstream by the project slug, and the tail
      // worker writes the same value whole.
      indexes: [parsed.projectKey],
      blobs: [
        'canceled',
        JSON.stringify([{ level: 'error', message: [message], timestamp: Date.now() }]),
        '[]',
        minimal ? '' : truncateUtf8(data.url, MAX_LOG_URL_BYTES),
        data.method,
        String(data.status),
        parsed.deployId,
      ],
      doubles: [Date.now(), data.status],
    });
  } catch {
    // See the doc comment: never turn the 503 being explained into a 500.
  }
}

/**
 * Send the signed usage message for one request. `people` is the result of
 * `peopleFields`, started with the key read: it never rejects and settles
 * within one second, so billing waits at most that long and never fails
 * because of it. The signature covers the people fields too.
 */
export async function sendUsageEvent(
  env: Env,
  data: {
    projectId: string;
    userId: string;
    slug: string;
    requests: number;
    responseBytes: number;
    status?: number;
    failureKind?: FailureKind;
  },
  people?: Promise<PeopleFields>,
): Promise<void> {
  const [key, fields] = await Promise.all([readUsageSigningKey(env.ROUTING), people]);
  if (!key) {
    // The API health check creates the key before installation traffic is
    // enabled. During a staged upgrade, fail closed rather than emitting an
    // unsigned frame the hardened consumer would (correctly) reject.
    throw new Error('Usage metering is not initialized. Check the platform API /health endpoint.');
  }
  const eventId = crypto.randomUUID();
  await env.USAGE_QUEUE.send(
    await signUsageEvent(key, 'dispatch', eventId, fields ? { ...data, ...fields } : data),
  );
}
