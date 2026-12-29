import { setTimeout as delay } from 'node:timers/promises';
import { discardResponse } from './discard-response.ts';

const ACCESS_PROPAGATION_RETRIES = 30;
const ACCESS_PROPAGATION_DELAY_MS = 2000;

export async function isAccessDefaultDeny(response: Response): Promise<boolean> {
  if (
    response.status !== 403 ||
    response.headers.get('server')?.toLowerCase() !== 'cloudflare' ||
    !response.headers.get('content-type')?.toLowerCase().includes('text/html')
  ) {
    return false;
  }
  const body = await response
    .clone()
    .text()
    .catch(() => '');
  // 1050 is Cloudflare's code for a request its account Default-Deny policy blocked.
  return /errorCode:\s*1050\b/.test(body);
}

function isAccessLoginRedirect(response: Response): boolean {
  const location = response.headers.get('location');
  return (
    response.status === 302 &&
    !!location &&
    URL.canParse(location) &&
    new URL(location).hostname.endsWith('.cloudflareaccess.com')
  );
}

// Access can take a minute to apply new applications and public path overrides.
// Only retry setup writes when Cloudflare blocked them before they reached Void.
export async function requestWithAccessPropagation(
  request: () => Promise<Response>,
  {
    dispatchHealth,
    onProgress,
    signal,
    budget = { retries: 0 },
  }: {
    dispatchHealth?: boolean;
    onProgress?: (message: string) => void;
    signal?: AbortSignal;
    budget?: { retries: number };
  } = {},
): Promise<Response> {
  while (budget.retries < ACCESS_PROPAGATION_RETRIES) {
    const response = await request();
    const waitingForAccess =
      (dispatchHealth && isAccessLoginRedirect(response)) || (await isAccessDefaultDeny(response));
    if (!waitingForAccess) {
      return response;
    }
    if (budget.retries === 0 && !signal?.aborted) {
      onProgress?.('Waiting for Cloudflare Access rules to propagate…');
    }
    budget.retries++;
    discardResponse(response);
    await delay(ACCESS_PROPAGATION_DELAY_MS, undefined, { signal });
  }
  return request();
}
