/** The domain a project gets for itself in these tests. */
export const OWN = 'example-previews.dev';
export const OWN_NAMES = '*.example-previews.dev';
export const ZONE = 'a'.repeat(32);

type DnsRecord = { id: string; type: string; name: string; [field: string]: unknown };
type WorkerRoute = { id: string; pattern: string; script: string | null };
type Denied = 'zone' | 'dns' | 'routes';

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

/** The zone of the project's own domain at Cloudflare. `writes` lists every change to it. */
export function cloudflareZone() {
  const zone = {
    status: 'active',
    records: [] as Array<DnsRecord>,
    routes: [] as Array<WorkerRoute>,
    workers: [] as Array<{ hostname: string; service: string }>,
    denied: new Set<Denied>(),
    /** Every request for the zone gets this status, or no answer when null. */
    broken: undefined as number | null | undefined,
    writes: [] as Array<string>,
    /** Breaks the write with this index, before it takes effect or, with `applied`, after it. */
    fail: undefined as { at: number; applied: boolean } | undefined,
    answer(url: URL, init?: RequestInit): Response | undefined {
      const method = init?.method ?? 'GET';
      if (url.pathname.endsWith('/zones') && method === 'GET') {
        const known = url.searchParams.get('name') === OWN && !zone.denied.has('zone');
        return ok(known ? [{ id: ZONE, name: OWN, status: zone.status }] : []);
      }
      if (url.pathname.endsWith('/workers/domains')) {
        return ok(zone.workers);
      }
      const [, resource, id] =
        url.pathname
          .split(`/zones/${ZONE}`)[1]
          ?.match(/^\/(dns_records|workers\/routes)\/?(.*)$/) ?? [];
      if (!resource) {
        return undefined;
      }
      const dns = resource === 'dns_records';
      if (zone.broken === null) {
        throw new TypeError('no answer');
      }
      if (zone.broken) {
        return Response.json({ success: false, errors: [] }, { status: zone.broken });
      }
      if (method !== 'GET' && zone.denied.has(dns ? 'dns' : 'routes')) {
        return refused();
      }
      const list: Array<DnsRecord | WorkerRoute> = dns ? zone.records : zone.routes;
      if (method === 'GET') {
        return ok(list);
      }
      const body = init?.body ? (JSON.parse(String(init.body)) as DnsRecord & WorkerRoute) : null;
      const target = list.findIndex((entry) => entry.id === id);
      if (method === 'DELETE' && target < 0) {
        return missing();
      }
      if (body && list.some((entry) => sameName(entry, body))) {
        return Response.json(
          { success: false, errors: [{ code: 81_058, message: 'An identical record exists.' }] },
          { status: 400 },
        );
      }
      const failure = zone.fail?.at === zone.writes.length ? zone.fail : undefined;
      const existing = list[target];
      zone.writes.push(
        `${method === 'POST' ? 'create' : 'delete'} ${body ? (body.pattern ?? body.name) : 'pattern' in existing ? existing.pattern : existing.name}`,
      );
      if (failure && !failure.applied) {
        throw new TypeError('injected failure');
      }
      if (body) {
        list.push({ ...body, id: crypto.randomUUID().replaceAll('-', '') });
      } else {
        list.splice(target, 1);
      }
      if (failure) {
        throw new TypeError('injected lost answer');
      }
      return ok(body ?? { id });
    },
  };
  return zone;
}
