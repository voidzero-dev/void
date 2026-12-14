/**
 * Outbound network policy (design record 0101, item 7). When an installation turns it on,
 * every subrequest a project Worker makes with `fetch()` passes through the platform's
 * outbound handler, which refuses hosts on the deny list.
 *
 * An entry is a hostname, which also covers its subdomains, an IP address, or a CIDR range.
 * Addresses and ranges match only URLs that name an IP address: a Worker cannot see what a
 * hostname resolves to.
 */
export type PlatformOutboundPolicy = Readonly<{ deny: ReadonlyArray<string> }>;

type OutboundRange = Readonly<{ version: 4 | 6; bits: bigint; prefix: number }>;

const HOSTNAME_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9-]+$/;

function parseIpv4(text: string): bigint | undefined {
  const parts = text.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^(?:0|[1-9]\d{0,2})$/.test(part))) {
    return undefined;
  }
  const octets = parts.map(Number);
  return octets.every((octet) => octet <= 255)
    ? octets.reduce((value, octet) => (value << 8n) | BigInt(octet), 0n)
    : undefined;
}

function parseIpv6(text: string): bigint | undefined {
  try {
    // The URL parser validates the address and compresses it to one canonical form.
    return ipv6Bits(new URL(`http://[${text}]/`).hostname);
  } catch {
    return undefined;
  }
}

/** Expands a canonical bracketed address, as `URL.hostname` gives it. */
function ipv6Bits(hostname: string): bigint {
  const [head, tail] = hostname.slice(1, -1).split('::');
  const left = head ? head.split(':') : [];
  const right = tail === undefined ? [] : tail ? tail.split(':') : [];
  const groups = [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  return groups.reduce((value, group) => (value << 16n) | BigInt(`0x${group}`), 0n);
}

function parseRange(entry: string): OutboundRange | undefined {
  const [address, prefixText, extra] = entry.split('/');
  if (extra !== undefined || (prefixText !== undefined && !/^\d{1,3}$/.test(prefixText))) {
    return undefined;
  }
  const v4 = parseIpv4(address);
  const version = v4 === undefined ? 6 : 4;
  const bits = v4 ?? (address.includes(':') ? parseIpv6(address) : undefined);
  const width = version === 4 ? 32 : 128;
  const prefix = prefixText === undefined ? width : Number(prefixText);
  return bits === undefined || prefix > width ? undefined : { version, bits, prefix };
}

function rangeContains(range: OutboundRange, version: 4 | 6, bits: bigint): boolean {
  const width = version === 4 ? 32 : 128;
  const shift = BigInt(width - range.prefix);
  return range.version === version && range.bits >> shift === bits >> shift;
}

/** Normalizes one deny list entry, or throws when it is not a hostname, address or range. */
export function parsePlatformOutboundDenyEntry(value: string): string {
  const entry = value.trim().toLowerCase().replace(/\.$/, '');
  if (parseRange(entry)) {
    return entry;
  }
  // A numeric last label would make the URL parser read the host as an IPv4 address.
  if (!HOSTNAME_PATTERN.test(entry) || /(?:^|\.)\d+$/.test(entry)) {
    throw new Error(
      `Outbound deny list entry '${value}' must be a hostname, an IP address or a CIDR range.`,
    );
  }
  return entry;
}

/** Whether the outbound policy refuses a subrequest to `url`. */
export function platformOutboundDenied(url: URL, deny: ReadonlyArray<string>): boolean {
  const host = url.hostname.replace(/\.$/, '');
  let address: Readonly<{ version: 4 | 6; bits: bigint }> | undefined;
  if (host.startsWith('[')) {
    const bits = ipv6Bits(host);
    // IPv4-mapped IPv6 addresses reach the IPv4 host, so they match IPv4 ranges.
    address =
      bits >> 32n === 0xff_ffn ? { version: 4, bits: bits & 0xff_ff_ff_ffn } : { version: 6, bits };
  } else {
    const bits = parseIpv4(host);
    address = bits === undefined ? undefined : { version: 4, bits };
  }
  return deny.some((entry) => {
    const range = parseRange(entry);
    if (range) {
      return address !== undefined && rangeContains(range, address.version, address.bits);
    }
    return host === entry || host.endsWith(`.${entry}`);
  });
}
