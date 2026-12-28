import { apiPath, CloudflareApiError } from '@void/deploy-cloudflare/api';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import type { ApiEnv } from '../env.ts';

/** A Workers route. `script` is missing on a route that turns Workers off for its pattern. */
export type WorkerRoute = Readonly<{ id: string; pattern: string; script?: string | null }>;

/** Cloudflare's limit for one zone. */
export const ROUTES_PER_ZONE = 1000;

/** Whether the token isn't valid or lacks the permission for a request. */
export const isCloudflareDenied = (error: unknown): error is CloudflareApiError =>
  error instanceof CloudflareApiError && (error.status === 401 || error.status === 403);

/**
 * The Workers routes that send requests in one zone to the platform's router. A route belongs to
 * Void when it has a pattern that Void uses and goes to the router, whoever created it. So nothing
 * has to record who did, and a lost response can't leave a route that nobody knows.
 *
 * Lists the zone's routes once, so use one instance for a whole request or job.
 */
export class RouterRoutes {
  readonly #env: Pick<ApiEnv['Bindings'], 'CF_API_TOKEN' | 'DISPATCH_WORKER_NAME'>;
  readonly #zoneId: string;
  readonly #beforeCall: () => Promise<void>;
  #list: Promise<Map<string, WorkerRoute>> | undefined;
  #createDenied: CloudflareApiError | undefined;

  /** `beforeCall` runs before each request to Cloudflare, for a caller that has a budget. */
  constructor(
    env: Pick<ApiEnv['Bindings'], 'CF_API_TOKEN' | 'DISPATCH_WORKER_NAME'>,
    zoneId: string,
    beforeCall: () => Promise<void> = async () => {},
  ) {
    this.#env = env;
    this.#zoneId = zoneId;
    this.#beforeCall = beforeCall;
  }

  get #router(): string {
    return this.#env.DISPATCH_WORKER_NAME ?? 'void-dispatch';
  }

  /** Every route of the zone by its pattern, which Cloudflare allows only once. */
  async list(): Promise<ReadonlyMap<string, WorkerRoute>> {
    return this.#routes();
  }

  #routes(): Promise<Map<string, WorkerRoute>> {
    this.#list ??= this.#request<ReadonlyArray<WorkerRoute>>(
      'GET',
      apiPath`/zones/${this.#zoneId}/workers/routes`,
    ).then((routes) => new Map(routes.map((route) => [route.pattern, route])));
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
        throw error;
      }
      // Cloudflare may have created it although the response was lost.
      this.#list = undefined;
      if (!this.goesToRouter((await this.#routes()).get(pattern))) {
        throw error;
      }
    }
  }

  /** Delete the route with exactly this pattern if it goes to the router. */
  async delete(pattern: string): Promise<void> {
    const routes = await this.#routes();
    const route = routes.get(pattern);
    if (!route || !this.goesToRouter(route)) {
      return;
    }
    try {
      await this.#request('DELETE', apiPath`/zones/${this.#zoneId}/workers/routes/${route.id}`);
    } catch (error) {
      if (!(error instanceof CloudflareApiError && error.status === 404)) {
        throw error;
      }
    }
    routes.delete(pattern);
  }

  async #request<T>(method: 'GET' | 'POST' | 'DELETE', path: string, json?: object): Promise<T> {
    await this.#beforeCall();
    return platformCloudflareApi(this.#env.CF_API_TOKEN).request<T>(
      method,
      path,
      json ? { json } : {},
    );
  }
}
