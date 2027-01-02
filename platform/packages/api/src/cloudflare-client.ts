import { createCloudflareApi } from '@void/deploy-cloudflare/api';
import type { CloudflareApi } from '@void/deploy-cloudflare/api';
import type { CfFetchOptions } from './provisioning/cloudflare-api.ts';

/**
 * The platform does not retry: every Worker shares one `CF_API_TOKEN`, so a retried 429 spends
 * the budget deploys need, and the read budget already turns a 429 into a busy answer.
 */
const NO_RETRIES = { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 } as const;

export type PlatformCloudflareApiInit = Readonly<{
  /** Defaults to the global `fetch`, read at call time so test doubles apply. */
  fetch?: typeof fetch;
  deadlineMs?: number;
  /** Counts every request, also each page of a list, and sees its raw response. */
  requests?: CfFetchOptions;
}>;

/** The platform's Cloudflare REST client for one API token, built on Void's shared client core. */
export function platformCloudflareApi(
  apiToken: string,
  init: PlatformCloudflareApiInit = {},
): CloudflareApi {
  const { requests } = init;
  return createCloudflareApi({
    auth: () => ({ Authorization: `Bearer ${apiToken}` }),
    retry: NO_RETRIES,
    ...(init.fetch ? { fetch: init.fetch } : {}),
    ...(requests
      ? {
          fetch: async (input: RequestInfo | URL, options?: RequestInit) => {
            await requests.beforeCall?.();
            return (init.fetch ?? fetch)(input, options);
          },
          inspectResponse: requests.checkResponse,
        }
      : {}),
    ...(init.deadlineMs !== undefined ? { deadlineMs: init.deadlineMs } : {}),
  });
}
