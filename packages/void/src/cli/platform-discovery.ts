import { parsePlatformDiscoveryDocument } from '@void/platform';
import type { PlatformDiscoveryDocument } from '@void/platform';
import { cfAccessHeaders } from '../shared/cf-access.ts';
import { ensurePlatformAccessToken, isCloudflareAccessChallenge } from './cf-access.ts';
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
 * Requests `/.well-known/void-platform` from `apiUrl`, and signs in to Cloudflare Access if Access
 * asks for it. Redirects are not followed, so the credentials go to `apiUrl` only.
 */
export async function requestPlatformDiscovery(
  apiUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  ensurePlatformAccessToken(apiUrl);
  const accessHeaders = cfAccessHeaders(process.env, apiUrl);
  const request = (headers: Record<string, string>) =>
    fetcher(`${apiUrl}/.well-known/void-platform`, {
      headers: { Accept: 'application/json', ...headers },
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
  const response = await request(accessHeaders);
  if (!isCloudflareAccessChallenge(response)) {
    return response;
  }
  await response.body?.cancel();
  if (accessHeaders['CF-Access-Client-Id']) {
    throw new Error(
      `platform: Cloudflare Access rejected the service token for ${apiUrl}. Check CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET, or the entry for this URL in VOID_ACCESS_CREDENTIALS, and check that an Access policy allows the token.`,
    );
  }
  ensurePlatformAccessToken(apiUrl, true);
  return request(cfAccessHeaders(process.env, apiUrl));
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
