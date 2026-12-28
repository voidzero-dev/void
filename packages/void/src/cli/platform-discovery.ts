import { parsePlatformDiscoveryDocument } from '@void/platform';
import type { PlatformDiscoveryDocument } from '@void/platform';
import {
  ensurePlatformAccessToken,
  isCloudflareAccessChallenge,
  readPlatformAccessHeaders,
} from './cf-access.ts';
import { isAccessDefaultDeny } from './platform-access-propagation.ts';
import { platformErrorCode } from './platform-errors.ts';
import { normalizePlatformApiUrl } from './platform-registry.ts';

/** Discovery was refused because the platform traffic gate is closed. */
export class PlatformDisabledError extends Error {
  /** True when an upgrade or repair paused traffic, not `void platform disable`. */
  readonly maintenance: boolean;

  constructor(message: string, maintenance = false) {
    super(message);
    this.name = 'PlatformDisabledError';
    this.maintenance = maintenance;
  }
}

/**
 * Redirects are not followed, so the Access credentials go to the origin of `url` only. Sends no
 * `Accept: application/json`, because Cloudflare would then return its own errors as JSON, and
 * `isAccessDefaultDeny()` reads the HTML page.
 */
function requestPublicEndpoint(
  url: string,
  accessHeaders: Record<string, string>,
  fetcher: typeof fetch,
): Promise<Response> {
  return fetcher(url, {
    headers: accessHeaders,
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
  });
}

/**
 * Whether Access rejected a request to a public endpoint. Access redirects to its login, or returns
 * 401 or 403 for a service token. Something else, such as a firewall rule, can return 401 or 403 too.
 */
async function isRejectedByAccess(
  response: Response,
  accessHeaders: Record<string, string>,
): Promise<boolean> {
  return (
    isCloudflareAccessChallenge(response) ||
    (!!accessHeaders['CF-Access-Client-Id'] &&
      (response.status === 401 || response.status === 403) &&
      // Default-Deny blocks hostnames that have no Access application, so the token isn't the problem.
      // The installer opens the hostnames that it adds. For the others the health check says what to do.
      !(await isAccessDefaultDeny(response)))
  );
}

/** Whether a public endpoint of a platform needs an Access sign-in. False if it can't be reached. */
export async function needsAccessSignIn(url: string): Promise<boolean> {
  const accessHeaders = readPlatformAccessHeaders(new URL(url).origin);
  try {
    const response = await requestPublicEndpoint(url, accessHeaders, fetch);
    const rejected = await isRejectedByAccess(response, accessHeaders);
    await response.body?.cancel();
    return rejected;
  } catch {
    return false;
  }
}

/**
 * Requests a public endpoint of a platform: its discovery document or a `/health` address. Signs in
 * to Cloudflare Access only if Access rejects the request.
 */
export async function requestPlatformEndpoint(
  url: string,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  const { origin } = new URL(url);
  const accessHeaders = readPlatformAccessHeaders(origin);
  const response = await requestPublicEndpoint(url, accessHeaders, fetcher);
  if (!(await isRejectedByAccess(response, accessHeaders))) {
    return response;
  }
  await response.body?.cancel();
  if (accessHeaders['CF-Access-Client-Id']) {
    throw new Error(
      isCloudflareAccessChallenge(response)
        ? `platform: Cloudflare Access rejected the service token for ${origin}. Check its ID and secret, and check that a Service Auth policy allows it.`
        : `platform: ${url} returned HTTP ${response.status} to the service token. If Cloudflare Access protects it, check the token's ID and secret, and check that a Service Auth policy allows it.`,
    );
  }
  ensurePlatformAccessToken(origin, 'cf-access-token' in accessHeaders, true);
  const retried = await requestPublicEndpoint(url, readPlatformAccessHeaders(origin), fetcher);
  if (isCloudflareAccessChallenge(retried)) {
    await retried.body?.cancel();
    throw new Error(
      `platform: Cloudflare Access rejected the new sign-in for ${origin}. Check that an Access policy allows your account.`,
    );
  }
  return retried;
}

/** Requests the discovery document of the platform at `apiUrl`. */
export function requestPlatformDiscovery(
  apiUrl: string,
  fetcher?: typeof fetch,
): Promise<Response> {
  return requestPlatformEndpoint(`${apiUrl}/.well-known/void-platform`, fetcher);
}

/** Validates a `GET /.well-known/void-platform` response from `apiUrl`. */
export async function readPlatformDiscoveryResponse(
  apiUrl: string,
  response: Response,
): Promise<PlatformDiscoveryDocument> {
  if (!response.ok) {
    const message = `platform: Discovery failed at ${apiUrl} (HTTP ${response.status}).`;
    if (response.status === 503) {
      // Typed at this boundary: any other JSON value, or none, reads as no code and no reason.
      const body = (await response.json().catch(() => null)) as Readonly<{
        error?: unknown;
        reason?: unknown;
      }> | null;
      if (platformErrorCode(body) === 'platform_disabled') {
        throw new PlatformDisabledError(message, body?.reason === 'maintenance');
      }
    } else {
      await response.body?.cancel();
    }
    throw new Error(message);
  }
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new Error(`platform: ${apiUrl} returned invalid discovery metadata.`);
  }
  let discovery: PlatformDiscoveryDocument;
  try {
    discovery = parsePlatformDiscoveryDocument(value);
  } catch (error) {
    // oxlint-disable-next-line preserve-caught-error -- The discovery error message retains the relevant information without the raw response.
    throw new Error(
      `platform: ${apiUrl} returned invalid discovery metadata: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const finalOrigin = normalizePlatformApiUrl(response.url ? new URL(response.url).origin : apiUrl);
  if (discovery.apiUrl !== finalOrigin) {
    throw new Error(
      `platform: Discovery origin mismatch. The response came from ${finalOrigin}, but identifies ${discovery.apiUrl}.`,
    );
  }
  return discovery;
}
