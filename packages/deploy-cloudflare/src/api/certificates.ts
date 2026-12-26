import { isRecord } from '@void/deploy-core';
import { apiPath } from './client.ts';
import type { CloudflareApi } from './client.ts';

function covers(cert: unknown, hostname: string): boolean {
  if (!isRecord(cert) || cert.status !== 'active' || !Array.isArray(cert.hosts)) {
    return false;
  }
  if (
    cert.expires_on !== undefined &&
    (typeof cert.expires_on !== 'string' ||
      !Number.isFinite(Date.parse(cert.expires_on)) ||
      Date.parse(cert.expires_on) <= Date.now())
  ) {
    return false;
  }
  return cert.hosts.some(
    (host) => typeof host === 'string' && host.toLowerCase().replace(/\.$/, '') === hostname,
  );
}

/**
 * Whether a deployed edge certificate lists exactly `hostname`, which can be a wildcard. A
 * certificate pack that is only requested or pending doesn't count. Needs SSL and Certificates:
 * Read on the zone.
 */
export async function hasActiveCertificateForHostname(
  api: Pick<CloudflareApi, 'paginate'>,
  zoneId: string,
  hostname: string,
): Promise<boolean> {
  const expected = hostname.toLowerCase().replace(/\.$/, '');
  const packs = await api.paginate<Record<string, unknown>>(
    apiPath`/zones/${zoneId}/ssl/certificate_packs`,
    { perPage: 50, maxPages: 200, query: { deploy: 'production' } },
  );
  if (
    packs.some(
      (pack) =>
        Array.isArray(pack.certificates) &&
        pack.certificates.some((certificate) => covers(certificate, expected)),
    )
  ) {
    return true;
  }
  const custom = await api.paginate<Record<string, unknown>>(
    apiPath`/zones/${zoneId}/custom_certificates`,
    { perPage: 50, maxPages: 200 },
  );
  return custom.some((certificate) => covers(certificate, expected));
}
