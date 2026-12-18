import { apiPath } from '@void/deploy-cloudflare/api';
import { normalizeApplicationDomain } from '@void/platform';
import type { Context } from 'hono';
import { apiError } from './api-error.ts';
import { platformCloudflareApi } from './cloudflare-client.ts';
import type { ApiEnv } from './env.ts';
import { hasInstallerProbe } from './platform-probe.ts';

/** Verify the deployed credential without exporting it or changing any application cache entry. */
export async function platformDomainPreflight(context: Context<ApiEnv>): Promise<Response> {
  if (
    !hasInstallerProbe(context.req.raw, context.env) ||
    !context.env.PLATFORM_APPLICATION ||
    !context.env.PLATFORM_INSTALLATION_ID
  ) {
    return apiError(context, 404, 'route_not_found', 'This route does not exist.');
  }
  let zoneId: string;
  let domain: string;
  try {
    const body = await context.req.json<{ zoneId: string; domain: string }>();
    if (!/^[a-f0-9]{32}$/.test(body.zoneId)) {
      throw new Error('invalid zone');
    }
    zoneId = body.zoneId;
    domain = normalizeApplicationDomain(body.domain);
  } catch {
    return apiError(context, 400, 'invalid_domain_or_zone', 'Invalid domain or zone ID.');
  }
  try {
    await platformCloudflareApi(context.env.CF_API_TOKEN, { deadlineMs: 15_000 }).request(
      'POST',
      apiPath`/zones/${zoneId}/purge_cache`,
      {
        json: { files: [`https://${domain}/.well-known/void-domain-check/${crypto.randomUUID()}`] },
      },
    );
    return context.json({ ok: true, installationId: context.env.PLATFORM_INSTALLATION_ID });
  } catch {
    return apiError(
      context,
      403,
      'cache_purge_permission_missing',
      `Grant the running platform token Cache Purge: Purge on ${domain}, then retry domain setup.`,
    );
  }
}
