/** The project domain in these tests. */
export const OWN = 'example-previews.dev';
export const OWN_NAMES = '*.example-previews.dev';
export const ZONE = 'a'.repeat(32);

type DnsRecord = { id: string; type: string; name: string; [field: string]: unknown };
type WorkerRoute = { id: string; pattern: string; script: string | null };
type Denied = 'zone' | 'dns' | 'routes' | 'certificates' | 'settings';

const refused = () =>
  Response.json(
    { success: false, errors: [{ code: 10_000, message: 'Authentication error' }] },
    { status: 403 },
  );
const missing = () =>
  Response.json({ success: false, errors: [{ code: 1, message: 'not found' }] }, { status: 404 });
const ok = (result: unknown) =>
  Response.json({
    success: true,
    result,
    ...(Array.isArray(result)
      ? {
          result_info: {
            page: 1,
            per_page: 100,
            total_pages: 1,
            count: result.length,
            total_count: result.length,
          },
        }
      : {}),
  });

const nameOf = (entry: DnsRecord | WorkerRoute) =>
  'pattern' in entry ? entry.pattern : `${entry.type} ${entry.name}`;
const sameName = (first: DnsRecord | WorkerRoute, second: DnsRecord | WorkerRoute) =>
  nameOf(first) === nameOf(second);

/** The zone of a project domain at Cloudflare. `writes` lists every change to it. */
export function cloudflareZone(name = OWN, id = ZONE) {
  const zone = {
    /** A domain that was deleted at Cloudflare and added again gets another ID. */
    id,
    status: 'active',
    paused: false,
    /** The hostnames of the zone's certificate, or null while Cloudflare issues it. */
    certificate: [name, `*.${name}`] as Array<string> | null,
    records: [] as Array<DnsRecord>,
    routes: [] as Array<WorkerRoute>,
    /** The Worker domains in this zone, and those in the other zones of the account. */
    workers: [] as Array<{ hostname: string; service: string }>,
    workersElsewhere: [] as Array<{ hostname: string; service: string }>,
    /** The SSL/TLS encryption mode. */
    ssl: 'full' as 'off' | 'full',
    denied: new Set<Denied>(),
    /** The token has no access to the zone: every request gets a 403, and no list shows the zone. */
    hidden: false,
    /** What a request for another zone gets, such as the one that this zone replaced. */
    otherZone: 404 as 403 | 404,
    /** Every request for the zone gets this status, or no answer when null. */
    broken: undefined as number | null | undefined,
    /** The body and headers of that response. */
    brokenResponse: { body: { success: false, errors: [] } } as {
      body: object;
      headers?: HeadersInit;
    },
    writes: [] as Array<string>,
    /** Runs once, before the next record or route is created. */
    interrupt: undefined as (() => Promise<unknown>) | undefined,
    /** `delete`: runs it before a deletion reads the Workers routes instead. */
    interruptAt: 'create' as 'create' | 'delete',
    /** Holds the next request for the account's Worker domains until its promise resolves. */
    hold: undefined as (() => Promise<void>) | undefined,
    /** Breaks the write with this index, before it takes effect or, with `applied`, after it. */
    fail: undefined as { at: number; applied: boolean } | undefined,
    /** Whether the request is for a DNS record or route that exists. */
    has(url: URL): boolean {
      const id = url.pathname.split('/').at(-1);
      return [...zone.records, ...zone.routes].some((entry) => entry.id === id);
    },
    answer(url: URL, init?: RequestInit): Response | undefined {
      const method = init?.method ?? 'GET';
      if (url.pathname.endsWith('/zones') && method === 'GET') {
        const known =
          url.searchParams.get('name') === name && !zone.denied.has('zone') && !zone.hidden;
        const { status, paused } = zone;
        return ok(known ? [{ id: zone.id, name, status, paused }] : []);
      }
      if (url.pathname.endsWith('/workers/domains')) {
        // Cloudflare's API schema has a filter for the zone, no pages, and no required `result_info`.
        const all = [...zone.workers, ...zone.workersElsewhere];
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: url.searchParams.get('zone_id') === zone.id ? zone.workers : all,
        });
      }
      if (zone.hidden) {
        return refused();
      }
      if (url.pathname.endsWith(`/zones/${zone.id}/settings/ssl`)) {
        return zone.denied.has('settings') ? refused() : ok({ id: 'ssl', value: zone.ssl });
      }
      if (url.pathname.endsWith(`/zones/${zone.id}/ssl/certificate_packs`)) {
        const hosts = zone.certificate;
        return zone.denied.has('certificates')
          ? refused()
          : ok(hosts ? [{ certificates: [{ status: 'active', hosts }] }] : []);
      }
      if (url.pathname.endsWith(`/zones/${zone.id}/custom_certificates`)) {
        return ok([]);
      }
      const [, zoneId, resource, entryId] =
        url.pathname.match(/\/zones\/([^/]+)\/(dns_records|workers\/routes)\/?(.*)$/) ?? [];
      if (!resource) {
        return undefined;
      }
      if (zoneId !== zone.id) {
        return zone.otherZone === 403 ? refused() : missing();
      }
      const dns = resource === 'dns_records';
      if (zone.broken === null) {
        throw new TypeError('no answer');
      }
      if (zone.broken) {
        const { body, headers } = zone.brokenResponse;
        return Response.json(body, { status: zone.broken, headers });
      }
      if (method !== 'GET' && zone.denied.has(dns ? 'dns' : 'routes')) {
        return refused();
      }
      const list: Array<DnsRecord | WorkerRoute> = dns ? zone.records : zone.routes;
      if (method === 'GET') {
        if (!entryId) {
          return ok(list);
        }
        const found = list.find((entry) => entry.id === entryId);
        return found ? ok(found) : missing();
      }
      const body = init?.body ? (JSON.parse(String(init.body)) as DnsRecord & WorkerRoute) : null;
      const target = list.findIndex((entry) => entry.id === entryId);
      if (method !== 'POST' && target < 0) {
        return missing();
      }
      if (body && list.some((entry) => entry.id !== entryId && sameName(entry, body))) {
        return Response.json(
          { success: false, errors: [{ code: 81_058, message: 'An identical record exists.' }] },
          { status: 400 },
        );
      }
      const failure = zone.fail?.at === zone.writes.length ? zone.fail : undefined;
      const existing = list[target];
      zone.writes.push(
        `${{ POST: 'create', PUT: 'repair' }[method] ?? 'delete'} ${body ? (body.pattern ?? body.name) : 'pattern' in existing ? existing.pattern : existing.name}`,
      );
      if (failure && !failure.applied) {
        throw new TypeError('injected failure');
      }
      if (method === 'PUT') {
        list[target] = { ...(body as DnsRecord), id: entryId };
      } else if (body) {
        list.push({ ...body, id: crypto.randomUUID().replaceAll('-', '') });
      } else {
        list.splice(target, 1);
      }
      if (failure) {
        throw new TypeError('injected lost answer');
      }
      return ok(body ?? { id: entryId });
    },
  };
  return zone;
}
