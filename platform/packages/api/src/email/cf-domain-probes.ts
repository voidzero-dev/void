import { lookupPublicDns } from '../public-dns.ts';
import type { CfCustomerClient, CfCustomerZone } from './cf-customer.ts';

/** Look up public MX exchange names, without priority and trailing dot. */
export async function lookupMxOverDns(domain: string): Promise<ReadonlyArray<string>> {
  return (await lookupPublicDns(domain, 'MX')).map((data) =>
    data.trim().split(/\s+/).slice(1).join(' ').replace(/\.$/, ''),
  );
}

/** Confirm Cloudflare Email Sending onboarded the exact domain. */
export async function sendingOnboardedReadback(
  client: CfCustomerClient,
  zoneId: string,
  domain: string,
): Promise<boolean> {
  const subdomains = await client.listSendingSubdomains(zoneId);
  return subdomains.some(
    (subdomain) => subdomain.enabled && subdomain.name.toLowerCase() === domain.toLowerCase(),
  );
}

/** Find the deepest visible Cloudflare zone containing a domain. */
export async function findZoneForEmailDomain(
  client: CfCustomerClient,
  domain: string,
): Promise<CfCustomerZone | null> {
  const labels = domain.split('.');
  for (let start = 0; start <= labels.length - 2; start++) {
    const zone = await client.findZone(labels.slice(start).join('.'));
    if (zone) {
      return zone;
    }
  }
  return null;
}
