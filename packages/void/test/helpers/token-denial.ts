import { CloudflareApiError } from '@void/deploy-cloudflare/api';
import { PlatformCloudflareApiError } from '../../src/cli/platform-cloudflare.ts';

/** Cloudflare's own refusal of a token, which has its error codes. */
export function tokenDenial(
  status: number,
  path?: string,
  message = 'Authentication error',
): PlatformCloudflareApiError {
  return new PlatformCloudflareApiError(
    message,
    status,
    path,
    undefined,
    new CloudflareApiError(message, { status, codes: [10_000] }),
  );
}
