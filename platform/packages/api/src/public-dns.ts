/** DNS record types this module reads, by their numeric code in answers. */
const RECORD_TYPES = { A: 1, AAAA: 28, MX: 15, TXT: 16 } as const;

/** The resolver failed or returned an incomplete answer; retrying may succeed. */
export class PublicDnsError extends Error {}

/**
 * Read the public records of `type` at `name` through Cloudflare's resolver.
 * Returns each answer's data as published; an empty list when none exist.
 */
export async function lookupPublicDns(
  name: string,
  type: keyof typeof RECORD_TYPES,
): Promise<ReadonlyArray<string>> {
  const response = await fetch(
    `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`,
    { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(15_000) },
  );
  if (!response.ok) {
    throw new PublicDnsError(`public DNS ${type} lookup failed with HTTP ${response.status}`);
  }
  const json = await response.json<{
    Status: number;
    TC?: boolean;
    Answer?: ReadonlyArray<{ type: number; data: string }>;
  }>();
  if ((json.Status !== 0 && json.Status !== 3) || json.TC) {
    throw new PublicDnsError(`public DNS ${type} lookup did not return a complete answer`);
  }
  return (json.Answer ?? [])
    .filter((answer) => answer.type === RECORD_TYPES[type])
    .map((answer) => answer.data);
}
