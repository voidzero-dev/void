import { CloudflareApiError, isDefinitiveRefusalStatus } from '@void/deploy-cloudflare/api';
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

/** Failures in a row after which a step ends, because Cloudflare itself can have a problem. */
const FAILURES_IN_A_ROW = 3;

/** Whether Cloudflare rejected this one domain, which says nothing about the next one. */
const concernsOneDomain = (error: unknown): boolean =>
  error instanceof CustomDomainRouteError ||
  (error instanceof ProjectDomainError &&
    (error.cause === undefined || concernsOneDomain(error.cause))) ||
  ((error instanceof CloudflareApiError || error instanceof ZeroTrustCloudflareError) &&
    isDefinitiveRefusalStatus(error.status));

/**
 * The requests to Cloudflare that one scheduled run makes for domains. Everything in the run that
 * makes such a request shares one instance. It ends at the limit of requests, at the first 429, or
 * when its time is over, which starts with the first request. After three failures in a row that
 * aren't about one domain, it ends until the next `startStep`. Once it has ended, each further
 * request throws a `PlatformBusyError` without reaching Cloudflare.
 *
 * Requests to Cloudflare Access aren't counted. They use the platform's Access token, which has a
 * rate limit of its own.
 */
export class DomainRequestLimit {
  #requests: number;
  #endsAt: number | undefined;
  /**
   * The errors of the last failures in a row. Domains that wait for the same request, such as the
   * list of the zone's routes, get the same error, so it counts once.
   */
  readonly #failures = new Set<unknown>();
  #rateLimit: PlatformBusyError | undefined;
  /** Pass these to every request, so that it counts. */
  readonly options: CfFetchOptions;

  constructor(tier: keyof typeof LIMITS) {
    const { requests, maxMs } = LIMITS[tier];
    this.#requests = requests;
    this.options = {
      beforeCall: async () => {
        this.#endsAt ??= Date.now() + maxMs;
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

  /**
   * Start another step of the run. Three jobs that always fail in one step would otherwise end each
   * later step in every run.
   */
  startStep(): void {
    this.#failures.clear();
  }

  get rateLimited(): boolean {
    return this.#rateLimit !== undefined;
  }

  get ended(): boolean {
    return (
      this.rateLimited ||
      this.#requests === 0 ||
      (this.#endsAt !== undefined && Date.now() >= this.#endsAt) ||
      this.#failures.size >= FAILURES_IN_A_ROW
    );
  }

  /**
   * Do the work for one domain, and count its failure toward the limit. Work that needed no request
   * says nothing about Cloudflare, so it doesn't end a row of failures.
   */
  async forDomain<T>(work: () => Promise<T>): Promise<T> {
    const left = this.#requests;
    try {
      const result = await work();
      this.#endRowOfFailures(left);
      return result;
    } catch (error) {
      // The limit itself ended the work.
      if (!(error instanceof PlatformBusyError)) {
        if (!concernsOneDomain(error)) {
          this.#failures.add(error);
        } else {
          this.#endRowOfFailures(left);
        }
      }
      throw error;
    }
  }

  /** After three failures the step has ended, also when work that started earlier succeeds. */
  #endRowOfFailures(requestsBefore: number): void {
    if (this.#requests < requestsBefore && this.#failures.size < FAILURES_IN_A_ROW) {
      this.#failures.clear();
    }
  }
}
