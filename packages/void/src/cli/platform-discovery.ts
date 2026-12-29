import { parsePlatformDiscoveryDocument } from '@void/platform';
import type { PlatformDiscoveryDocument } from '@void/platform';
import { cfAccessHeaders } from '../shared/cf-access.ts';
import {
  COMPANY_ACCESS_GUIDE,
  isCloudflareAccessChallenge,
  readPlatformAccessHeaders,
  retryWithAccessSignIn,
} from './cf-access.ts';
import { discardResponse } from './discard-response.ts';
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

/** The first response of a public endpoint, and whether Access asked for a sign-in in it. */
export type FirstPlatformResponse = Readonly<{
  url: string;
  response: Response;
  needsSignIn: boolean;
  /** The sign-in that was sent. */
  token: string | undefined;
}>;

/**
 * Requests a public endpoint of a platform, its discovery document or a `/health` address, without
 * signing in. Throws if a service token was rejected. `savedTokenOrigins` use the one saved with the
 * installation.
 */
export async function requestBeforeSignIn(
  url: string,
  fetcher: typeof fetch = fetch,
  savedTokenOrigins: ReadonlyArray<string> = [],
): Promise<FirstPlatformResponse> {
  const { origin } = new URL(url);
  const accessHeaders = readPlatformAccessHeaders(origin);
  const response = await requestPublicEndpoint(url, accessHeaders, fetcher);
  const needsSignIn = isCloudflareAccessChallenge(response);
  if (accessHeaders['CF-Access-Client-Id']) {
    const saved = savedTokenOrigins.includes(origin);
    const { VOID_ACCESS_CREDENTIALS } = process.env;
    const variable = cfAccessHeaders({ VOID_ACCESS_CREDENTIALS }, origin)['CF-Access-Client-Id']
      ? 'VOID_ACCESS_CREDENTIALS'
      : 'CF_ACCESS_CLIENT_ID';
    const token = `the service token ${saved ? 'saved with the installation' : `in ${variable}`}`;
    if (needsSignIn) {
      discardResponse(response);
      throw new Error(
        `platform: Cloudflare Access rejected ${token} for ${origin}. ${
          saved
            ? `Set VOID_ACCESS_CREDENTIALS with an entry for ${origin}. See ${COMPANY_ACCESS_GUIDE}`
            : 'Check its ID and secret, and check that a Service Auth policy allows it.'
        }`,
      );
    }
    if (
      (response.status === 401 || response.status === 403) &&
      // Default-Deny blocks hostnames that have no Access application, so the token isn't the problem.
      // The installer opens the hostnames that it adds. For the others the health check says what to do.
      !(await isAccessDefaultDeny(response))
    ) {
      discardResponse(response);
      // Access can return 401 or 403 for a service token, but so can a firewall rule.
      throw new Error(
        `platform: ${url} returned HTTP ${response.status} to ${token}. If Cloudflare Access protects it, ${
          saved
            ? `set VOID_ACCESS_CREDENTIALS with an entry for ${origin}. See ${COMPANY_ACCESS_GUIDE}`
            : "check the token's ID and secret, and check that a Service Auth policy allows it."
        }`,
      );
    }
  }
  return { url, response, needsSignIn, token: accessHeaders['cf-access-token'] };
}

/** Signs in to Access and repeats the request, if the first response asked for a sign-in. */
export async function signInIfNeeded(
  first: FirstPlatformResponse,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  if (!first.needsSignIn) {
    return first.response;
  }
  discardResponse(first.response);
  const { origin } = new URL(first.url);
  return retryWithAccessSignIn(origin, first.token, () =>
    requestPublicEndpoint(first.url, readPlatformAccessHeaders(origin), fetcher),
  );
}

/** Requests the discovery document of the platform at `apiUrl`. */
export async function requestPlatformDiscovery(
  apiUrl: string,
  fetcher?: typeof fetch,
): Promise<Response> {
  const first = await requestBeforeSignIn(`${apiUrl}/.well-known/void-platform`, fetcher);
  return signInIfNeeded(first, fetcher);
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
      discardResponse(response);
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
