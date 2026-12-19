import type { ApiEnv } from './env.ts';
import { getLimitedUserWorker } from './routing-limits.ts';
import { previewRouteKey, readRoutingEntry } from './routing-records.ts';
import type { RoutingEntry } from './routing-records.ts';

/**
 * One enqueued cron firing. The CronScheduler DO writes one of these per
 * distinct cron expression whose minute matches `now`. The DO itself cannot reach the
 * user worker via `DISPATCH.get(...).fetch(...)` because workerd dispatches
 * such calls to a named entrypoint matching the calling DO's class —
 * "CronScheduler" — which doesn't exist on user workers, so every fetch fails
 * with `The entrypoint name CronScheduler was not found`. The queue handler
 * runs as a fresh fetch event outside of any DO/RPC context, so the
 * dispatched call resolves to the user worker's default entrypoint.
 */
export type CronFireMessage = Readonly<{
  workerName: string;
  cron: string;
  scheduledTime: number;
  proxyToken?: string;
}>;

type InvokeOutcome = Readonly<{
  /** True if a Response was received, regardless of status code. */
  responseReceived: boolean;
  status?: number;
  bodySnippet?: string;
  /** True only when the worker script no longer exists. */
  unreachable?: boolean;
}>;

/**
 * Cloudflare's WfP dispatch surfaces a missing-worker error as a thrown
 * Error whose message starts with "Worker not found". This predicate is
 * the only way to distinguish "user worker is permanently gone" from
 * other transient dispatch failures.
 */
function isWorkerNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('Worker not found');
}

async function invokeWorker(
  env: ApiEnv['Bindings'],
  message: CronFireMessage,
  limits: RoutingEntry['limits'],
): Promise<InvokeOutcome> {
  const headers: Record<'Content-Type', string> & Partial<Record<'x-void-internal', string>> = {
    'Content-Type': 'application/json',
  };
  if (message.proxyToken) {
    headers['x-void-internal'] = message.proxyToken;
  }
  // A Worker built before Void answered this ahead of the app can redirect it to a sign-in page.
  // Following that would take the page's 200 for a run.
  const init = {
    method: 'POST',
    headers,
    body: JSON.stringify({ cron: message.cron, scheduledTime: message.scheduledTime }),
    redirect: 'manual',
  } as const;

  let res: Response;
  try {
    const worker = getLimitedUserWorker(env.DISPATCH, message.workerName, limits);
    res = await worker.fetch(new Request('https://internal/__void/scheduled', init));
    // Legacy: workers deployed before /__void/* migration listened on /__scheduled.
    if (res.status === 404) {
      // Drain the orphaned 404 body before reassigning — same reason as
      // the success-path drain below. .catch() because this runs inside
      // the outer try; a throwing body read would otherwise route into the
      // `catch (err)` block and mis-categorize as a transport failure.
      await res.arrayBuffer().catch(() => {});
      res = await worker.fetch(new Request('https://internal/__scheduled', init));
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Not retried: see the note on processCronFiresBatch.
    return {
      responseReceived: false,
      unreachable: isWorkerNotFoundError(err),
      bodySnippet: msg,
    };
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    return {
      responseReceived: true,
      status: res.status,
      bodySnippet: text.slice(0, 200),
    };
  }
  // Fully consume the response body so the dispatch subrequest finalizes cleanly,
  // otherwise workerd flags the user worker's tail event as
  // `outcome: "canceled"` even though the handler ran to completion.
  // arrayBuffer() (not cancel()) is required: cancel() aborts the stream rather
  // than reading it, so workerd still sees an unfinished subrequest.
  // Swallow rejection from the body read: the handler already ran, and a
  // stream errored mid-drain must not be reported as a dispatch failure.
  await res.arrayBuffer().catch(() => {});
  return { responseReceived: true, status: res.status };
}

/**
 * The project slug in a deployment Worker name, `user-<slug>-<deploymentId>`
 * (`getProjectDeploymentWorkerName`). Deployment ids contain no hyphen, and a
 * slug never changes, so this names the project's routing entry.
 */
function projectSlug(workerName: string): string {
  return workerName.slice('user-'.length, workerName.lastIndexOf('-'));
}

/**
 * Read the project's routing entry the way dispatch does for fetch, so a cron
 * runs under the same plan limits as the project's requests, including a plan
 * change made after the fire was queued. Private previews live under
 * `previewRouteKey(slug)`.
 */
async function readProjectRoute(
  env: ApiEnv['Bindings'],
  slug: string,
): Promise<RoutingEntry | null> {
  let raw = await env.ROUTING.get(slug, { cacheTtl: 60 });
  if (!raw && slug.startsWith('preview-')) {
    raw = await env.ROUTING.get(previewRouteKey(slug), { cacheTtl: 60 });
  }
  return raw ? readRoutingEntry(raw) : null;
}

/**
 * Never retry a cron fire after dispatch. A message is acked before its
 * handler is invoked: CF Queues redelivers unacked messages when a consumer
 * dies, and retrying a handler that partially ran would duplicate its side
 * effects (emails, payments, DB writes). A lost fire is recovered by the next
 * matching minute.
 *
 * This is not at-most-once delivery. The scheduler can enqueue the same minute
 * twice (an alarm retried after its enqueue succeeded) and Queues delivers at
 * least once, so the same fire can still arrive more than once. Handlers must
 * be idempotent.
 */
export async function processCronFiresBatch(
  batch: MessageBatch<CronFireMessage>,
  env: ApiEnv['Bindings'],
): Promise<void> {
  const routes = new Map<string, Promise<RoutingEntry | null>>();
  await Promise.allSettled(
    batch.messages.map(async (msg) => {
      const { workerName, cron } = msg.body;
      const slug = projectSlug(workerName);
      let route = routes.get(slug);
      if (!route) {
        route = readProjectRoute(env, slug);
        routes.set(slug, route);
      }
      let routing: RoutingEntry | null;
      try {
        routing = await route;
      } catch (err) {
        // Nothing has run yet, so a retry cannot duplicate the fire.
        console.error(`[cron-fires] routing read failed for ${workerName}; retrying`, err);
        msg.retry();
        return;
      }

      msg.ack();

      // Dispatch serves no request for a project without a valid routing
      // entry, so its crons do not run either. This is a deleted project
      // whose last fire was still queued, or a corrupt entry fetch also
      // refuses.
      if (!routing) {
        console.warn(
          `[cron-fires] skipping ${workerName} (cron ${cron}): no routing entry for project ${slug}`,
        );
        return;
      }

      const outcome = await invokeWorker(env, msg.body, routing.limits);

      // A Response came back: the user worker's handler ran (or the runtime
      // made a routing decision, e.g. 404 on missing handler). Application-
      // level failure is the user's problem.
      if (outcome.responseReceived) {
        const status = outcome.status;
        if (status === 401 || status === 403) {
          // Auth drift between CronScheduler's stored proxyToken and the
          // user worker's baked __VOID_PROXY_TOKEN. Retrying would yield
          // the same 401 (same token in, same status out); the next deploy's
          // /sync resyncs the token. Logged with a stable greppable marker so
          // ops can alert on this. Right after a token rotation patches the
          // Worker, its old version can still answer for a moment; that fire
          // is dropped too, never replayed with another token, because an
          // older Worker already ran the app's middleware.
          console.error(
            `[cron-fires] AUTH_DRIFT non-delivery for ${workerName} (cron ${cron}): status=${status} body=${outcome.bodySnippet ?? ''}; acking — next deploy will resync token`,
          );
        } else if (status !== null && status !== undefined && status >= 300) {
          console.warn(
            `[cron-fires] non-ok response from ${workerName} (cron ${cron}): status=${status} body=${outcome.bodySnippet ?? ''}`,
          );
        }
        return;
      }

      // Worker is gone (deleted or evicted). The CronScheduler DO is cleared
      // by the deploy / rollback / project-deletion paths that delete the
      // worker script (see the invariant comment at the top of
      // cron-scheduler.ts).
      if (outcome.unreachable) {
        console.warn(
          `[cron-fires] dropping message: worker not found for ${workerName} (cron ${cron})`,
        );
        return;
      }

      // Some other thrown error: a transport failure (dispatch never reached
      // the worker) or an exception from inside the worker after it partially
      // executed (CPU limit, OOM, top-level uncaught). We can't tell these
      // apart, and a retry could run the handler twice, so the fire is not
      // retried. The next matching minute will fire again.
      console.error(
        `[cron-fires] dispatch error not classified as missing-worker; not retried after dispatch: ${workerName} (cron ${cron}): ${outcome.bodySnippet ?? ''}`,
      );
    }),
  );
}
