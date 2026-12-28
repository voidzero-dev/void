import { parsePlatformDiscoveryDocument } from '@void/platform';
import type { PlatformDiscoveryDocument } from '@void/platform';
import {
  ensurePlatformAccessToken,
  isCloudflareAccessChallenge,
  readPlatformAccessHeaders,
} from './cf-access.ts';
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
 * Requests `url` on a platform's API or proxy. Signs in to Cloudflare Access only if Access redirects
 * the request to its login. Redirects are not followed, so the credentials go to that origin only.
 */
export async function requestPlatformEndpoint(
  url: string,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  const { origin } = new URL(url);
  const request = (accessHeaders: Record<string, string>) =>
    fetcher(url, {
      headers: { Accept: 'application/json', ...accessHeaders },
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
  const accessHeaders = readPlatformAccessHeaders(origin);
  const response = await request(accessHeaders);
  if (!isCloudflareAccessChallenge(response)) {
    return response;
  }
  await response.body?.cancel();
  if (accessHeaders['CF-Access-Client-Id']) {
    throw new Error(
      `platform: Cloudflare Access rejected the service token for ${origin}. Check CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET, or the entry for this URL in VOID_ACCESS_CREDENTIALS, and check that an Access policy allows the token.`,
    );
  }
  ensurePlatformAccessToken(origin, 'cf-access-token' in accessHeaders, true);
  const retried = await request(readPlatformAccessHeaders(origin));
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
