import {
  apiPath,
  CloudflareApiError,
  isDefinitiveRefusalStatus,
  listZoneWorkerRoutes,
} from '@void/deploy-cloudflare/api';
import type { CloudflareApi, CloudflareApiRequestInit } from '@void/deploy-cloudflare/api';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import { PlatformBusyError } from '../cloudflare-read-budget.ts';
import type { ApiEnv } from '../env.ts';
import type { CfFetchOptions } from './cloudflare-api.ts';

/** A Workers route. `script` is missing on a route that turns Workers off for its pattern. */
export type WorkerRoute = Readonly<{ id: string; pattern: string; script?: string | null }>;

/** Cloudflare's limit for one zone. */
export const ROUTES_PER_ZONE = 1000;

/** Whether the token isn't valid or lacks the permission for a request. */
export const isCloudflareDenied = (error: unknown): error is CloudflareApiError =>
  error instanceof CloudflareApiError && (error.status === 401 || error.status === 403);

/**
 * Whether Cloudflare limits the token's requests, or a limit of the caller ended them. Every other
 * request of the platform uses the same token.
 */
export const isRateLimit = (error: unknown): boolean =>
  error instanceof PlatformBusyError ||
  (error instanceof CloudflareApiError && error.status === 429);

/**
 * Whether Cloudflare can have created a route although the request failed. A 409 means that the
 * pattern has a route, which can be the platform's own. A 408 doesn't say whether Cloudflare created
 * the route. After any other 4xx there is none.
 */
const mayHaveCreated = (error: unknown): boolean =>
  !(error instanceof PlatformBusyError) &&
  !(
    error instanceof CloudflareApiError &&
    error.status !== 409 &&
    (error.status === 429 || isDefinitiveRefusalStatus(error.status))
  );

/**
 * The Workers routes that send requests in one zone to the platform's router. A route belongs to
 * Void when it has a pattern that Void uses and goes to the router, whoever created it. So nothing
 * has to record who did, and a lost response can't leave a route that nobody knows.
 *
 * Lists the zone's routes once, so use one instance for a whole request or job. After a failure
 * that can be temporary, the next use lists them again.
 */
export class RouterRoutes {
  readonly #env: Pick<ApiEnv['Bindings'], 'CF_API_TOKEN' | 'DISPATCH_WORKER_NAME'>;
  readonly #zoneId: string;
  readonly #requests: CfFetchOptions;
  #list: Promise<Map<string, WorkerRoute>> | undefined;
  #createDenied: CloudflareApiError | undefined;

  /** `requests` counts the requests to Cloudflare and sees the responses of each one. */
  constructor(
    env: Pick<ApiEnv['Bindings'], 'CF_API_TOKEN' | 'DISPATCH_WORKER_NAME'>,
    zoneId: string,
    requests: CfFetchOptions = {},
  ) {
    this.#env = env;
    this.#zoneId = zoneId;
    this.#requests = requests;
  }

  get #router(): string {
    return this.#env.DISPATCH_WORKER_NAME ?? 'void-dispatch';
  }

  /** Every route of the zone by its pattern, which Cloudflare allows only once. */
  async list(): Promise<ReadonlyMap<string, WorkerRoute>> {
    return this.#routes();
  }

  #routes(): Promise<Map<string, WorkerRoute>> {
    this.#list ??= listZoneWorkerRoutes<WorkerRoute>(async (path, query) => {
      await this.#requests.beforeCall?.();
      return this.#api.requestEnvelope('GET', path, { query, ...this.#inspected });
    }, this.#zoneId)
      .then((routes) => new Map(routes.map((route) => [route.pattern, route])))
      .catch((error: unknown) => {
        if (!(error instanceof CloudflareApiError && isDefinitiveRefusalStatus(error.status))) {
          this.#list = undefined;
        }
        throw error;
      });
    return this.#list;
  }

  goesToRouter(route: WorkerRoute | undefined): boolean {
    return route?.script === this.#router;
  }

  /** Create a route to the router. Does nothing when another request created it first. */
  async create(pattern: string): Promise<void> {
    if (this.#createDenied) {
      throw this.#createDenied;
    }
    const routes = await this.#routes();
    try {
      const { id } = await this.#request<WorkerRoute>(
        'POST',
        apiPath`/zones/${this.#zoneId}/workers/routes`,
        { pattern, script: this.#router },
      );
      routes.set(pattern, { id, pattern, script: this.#router });
    } catch (error) {
      if (isCloudflareDenied(error)) {
        this.#createDenied = error;
      }
      if (!mayHaveCreated(error)) {
        throw error;
      }
      this.#list = undefined;
      if (!this.goesToRouter((await this.#routes()).get(pattern))) {
        throw error;
      }
    }
  }

  /** Read the listed route with this pattern again, because it can have changed since the list. */
  async refresh(pattern: string): Promise<WorkerRoute | undefined> {
    const routes = await this.#routes();
    const listed = routes.get(pattern);
    if (!listed) {
      return undefined;
    }
    let current: Partial<WorkerRoute> | null;
    try {
      current = await this.#request(
        'GET',
        apiPath`/zones/${this.#zoneId}/workers/routes/${listed.id}`,
      );
    } catch (error) {
      if (!(error instanceof CloudflareApiError && error.status === 404)) {
        throw error;
      }
      routes.delete(pattern);
      return undefined;
    }
    // Without these, it is unknown whether the route is the platform's, so its cleanup has to stay.
    if (typeof current?.pattern !== 'string' || typeof current.script !== 'string') {
      throw new Error(
        `Cloudflare returned the route for ${pattern} without its pattern or Worker.`,
      );
    }
    const { pattern: currentPattern, script } = current;
    routes.delete(pattern);
    routes.set(currentPattern, { id: listed.id, pattern: currentPattern, script });
    return routes.get(pattern);
  }

  /**
   * Delete the route with exactly this pattern if it goes to the router. Reads it right before,
   * because an administrator can have given it to another Worker since the list. Cloudflare has no
   * delete that depends on the destination, so a change between these two requests is not noticed.
   * Returns whether there was such a route.
   */
  async delete(pattern: string): Promise<boolean> {
    const routes = await this.#routes();
    if (!this.goesToRouter(routes.get(pattern))) {
      return false;
    }
    const route = await this.refresh(pattern);
    if (!route || !this.goesToRouter(route)) {
      return false;
    }
    try {
      await this.#request('DELETE', apiPath`/zones/${this.#zoneId}/workers/routes/${route.id}`);
    } catch (error) {
      if (!(error instanceof CloudflareApiError && error.status === 404)) {
        throw error;
      }
    }
    routes.delete(pattern);
    return true;
  }

  async #request<T>(method: 'GET' | 'POST' | 'DELETE', path: string, json?: object): Promise<T> {
    await this.#requests.beforeCall?.();
    return this.#api.request<T>(method, path, { ...(json ? { json } : {}), ...this.#inspected });
  }

  get #api(): CloudflareApi {
    return platformCloudflareApi(this.#env.CF_API_TOKEN);
  }

  get #inspected(): Pick<CloudflareApiRequestInit, 'inspectResponse'> {
    const { checkResponse } = this.#requests;
    return checkResponse ? { inspectResponse: checkResponse } : {};
  }
}
