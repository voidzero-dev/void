import { CloudflareApiError } from '@void/deploy-cloudflare/api';
import { DEFAULT_RATE_LIMIT_SECONDS } from '../cloudflare-read-budget-store.ts';
import { PlatformBusyError } from '../cloudflare-read-budget.ts';
import { ProjectDomainError } from '../project-domain-error.ts';
import { parseRetryAfter } from '../retry-after.ts';
import { ZeroTrustCloudflareError } from '../zero-trust/cloudflare.ts';
import type { CfFetchOptions } from './cloudflare-api.ts';
import { CustomDomainRouteError } from './custom-domain-routes.ts';

/**
 * What one scheduled run may use for all domains together. The platform's token allows 1,200
 * requests in 5 minutes. In that time one hourly run and three fast runs can start, so together
 * they use half of it. The reads of users take up to 300, and the rest is for deploys.
 *
 * A Worker's scheduled run is stopped after 15 minutes, and a fast run starts every 2 minutes. The
 * time leaves enough of that to save where the run ended.
 */
const LIMITS = {
  hourly: { requests: 300, maxMs: 5 * 60_000 },
  fast: { requests: 100, maxMs: 60_000 },
} as const;

/** Failures in a row after which nothing continues, because Cloudflare itself has a problem. */
const FAILURES_IN_A_ROW = 3;

/** Whether a failure says nothing about the next domain. */
const concernsOneDomain = (error: unknown): boolean =>
  error instanceof CustomDomainRouteError ||
  (error instanceof ProjectDomainError &&
    (error.cause === undefined || concernsOneDomain(error.cause))) ||
  ((error instanceof CloudflareApiError || error instanceof ZeroTrustCloudflareError) &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 429);

/**
 * The requests to Cloudflare that one scheduled run makes for domains. Everything in the run that
 * makes such a request shares one instance. It ends at the limit of requests or time, at the first
 * 429, or after three failures in a row that aren't about one domain. After that, each further
 * request throws a `PlatformBusyError` without reaching Cloudflare.
 *
 * Requests to Cloudflare Access aren't counted. They use the platform's Access token, which has a
 * rate limit of its own.
 */
export class DomainRequestLimit {
  #requests: number;
  #ms: number;
  #failures = 0;
  #rateLimit: PlatformBusyError | undefined;
  /** Pass these to every request, so that it counts. */
  readonly options: CfFetchOptions;

  constructor(tier: keyof typeof LIMITS) {
    this.#requests = LIMITS[tier].requests;
    this.#ms = LIMITS[tier].maxMs;
    this.options = {
      beforeCall: async () => {
        if (this.ended) {
          throw this.#rateLimit ?? new PlatformBusyError(DEFAULT_RATE_LIMIT_SECONDS);
        }
        this.#requests -= 1;
      },
      checkResponse: async (response) => {
        if (response.status !== 429) {
          return response;
        }
        this.#rateLimit = new PlatformBusyError(
          parseRetryAfter(response.headers.get('Retry-After'), DEFAULT_RATE_LIMIT_SECONDS),
        );
        await response.body?.cancel();
        throw this.#rateLimit;
      },
    };
  }

  get rateLimited(): boolean {
    return this.#rateLimit !== undefined;
  }

  get ended(): boolean {
    return (
      this.rateLimited ||
      this.#requests === 0 ||
      this.#ms <= 0 ||
      this.#failures >= FAILURES_IN_A_ROW
    );
  }

  /**
   * Do the work for one domain. Its time and its failure count toward the limit. Work that needed no
   * request says nothing about Cloudflare, so it doesn't end a row of failures.
   */
  async forDomain<T>(work: () => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    const left = this.#requests;
    try {
      const result = await work();
      if (this.#requests < left) {
        this.#failures = 0;
      }
      return result;
    } catch (error) {
      // The limit itself ended the work.
      if (!(error instanceof PlatformBusyError)) {
        if (!concernsOneDomain(error)) {
          this.#failures += 1;
        } else if (this.#requests < left) {
          this.#failures = 0;
        }
      }
      throw error;
    } finally {
      this.#ms -= Date.now() - startedAt;
    }
  }
}
