import { randomUUID } from 'node:crypto';

type Json = Record<string, unknown>;
type Binding = Json & { name: string; type: string };
type WorkerVersion = Json & { id: string; number: number; bindings: Array<Binding> };
type FakeWorker = {
  versions: Array<WorkerVersion>;
  deployments: Array<{ id: string; versions: Array<{ version_id: string; percentage: number }> }>;
  subdomain: { enabled: boolean; previews_enabled: boolean };
  schedules: Array<unknown>;
};
type FakeRoute = { id: string; pattern: string; script?: string };

const ACCOUNT = { id: 'account', name: 'Example' };
const ZONE = { id: 'zone', name: 'example.com', status: 'active', name_servers: [] };

class FakeCloudflareError extends Error {
  readonly status: number;
  readonly code: number;
  constructor(status: number, code: number, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type FakeCloudflareAccount = {
  fetch: typeof fetch;
  /** A route as the platform's API creates it for a custom domain. */
  addRoute(pattern: string, script: string): void;
  deleteRoute(pattern: string): void;
  routes(): Array<string>;
  workerNames(): Array<string>;
  /** The value of a plain text binding in the version that serves requests. */
  variable(worker: string, name: string): unknown;
};

/**
 * A Cloudflare account with one zone, behind `fetch`. It keeps what `void platform` creates between
 * commands, and serves the installed platform's health endpoints from the deployed API Worker's own
 * bindings. A request it doesn't know fails with its method and path.
 */
export function createFakeCloudflareAccount({
  readDeployments = async () => ({ admissionClosed: true, pendingDeployments: 0 }),
}: {
  /** What the API finds in its database when the CLI asks for the running deployments. */
  readDeployments?: () => Promise<{ admissionClosed: boolean; pendingDeployments: number }>;
} = {}): FakeCloudflareAccount {
  const workers = new Map<string, FakeWorker>();
  const kv = new Map<string, { title: string; values: Map<string, string> }>();
  const buckets = new Map<string, { created: string; objects: Map<string, string> }>();
  const queues = new Map<string, { name: string; consumers: Array<Json> }>();
  const named = {
    gateways: new Map<string, Json>(),
    namespaces: new Map<string, Json>(),
    hyperdrives: new Map<string, Json>(),
  };
  const dns: Array<Json & { id: string }> = [];
  const domains: Array<{ id: string; hostname: string; service: string; zone_name: string }> = [];
  let routes: Array<FakeRoute> = [];
  let next = 0;
  const newId = () => (++next).toString(16).padStart(32, '0');

  const worker = (name: string): FakeWorker => {
    const found = workers.get(name);
    if (!found) {
      throw new FakeCloudflareError(404, 10_007, 'This Worker does not exist on your account.');
    }
    return found;
  };
  const activeVersion = (name: string): WorkerVersion => {
    const { deployments, versions } = worker(name);
    const active = versions.find(({ id }) => id === deployments[0]?.versions[0]?.version_id);
    if (!active) {
      throw new FakeCloudflareError(404, 10_007, 'This Worker has no deployment.');
    }
    return active;
  };
  const deploy = (name: string, versions: Array<{ version_id: string; percentage: number }>) => {
    const deployment = { id: randomUUID(), created_on: new Date().toISOString(), versions };
    worker(name).deployments.unshift(deployment);
    return deployment;
  };
  /** Cloudflare returns a secret's name, not its value. */
  const visible = (bindings: ReadonlyArray<Binding>) =>
    bindings.map(({ text, ...binding }) =>
      binding.type === 'secret_text'
        ? binding
        : { ...binding, ...(text !== undefined && { text }) },
    );
  const addVersion = (name: string, body: Json, bindings: Array<Binding>): WorkerVersion => {
    const { versions } = worker(name);
    const version = {
      ...body,
      id: randomUUID(),
      number: versions.length + 1,
      created_on: new Date().toISOString(),
      bindings,
    };
    versions.push(version);
    return version;
  };

  function workerRequest(method: string, path: Array<string>, query: URLSearchParams, body: Json) {
    const [name, action, id] = path;
    if (!name) {
      if (method === 'GET') {
        return [...workers.keys()].map((id) => ({ id }));
      }
      const created = String(body.name);
      if (workers.has(created)) {
        throw new FakeCloudflareError(409, 10_013, 'A Worker with this name already exists.');
      }
      workers.set(created, {
        versions: [],
        deployments: [],
        subdomain: body.subdomain as FakeWorker['subdomain'],
        schedules: [],
      });
      return { id: newId(), name: created };
    }
    const current = worker(name);
    switch (`${method} ${action ?? ''}`) {
      case 'GET ':
        return {
          id: newId(),
          name,
          subdomain: { ...current.subdomain, url: `https://${name}.example.workers.dev` },
          references: { queues: [] },
        };
      case 'DELETE ':
        workers.delete(name);
        for (const queue of queues.values()) {
          queue.consumers = queue.consumers.filter(({ script }) => script !== name);
        }
        return null;
      case 'GET versions': {
        if (id) {
          const version = current.versions.find((entry) => entry.id === id);
          if (!version) {
            throw new FakeCloudflareError(404, 10_007, 'This version does not exist.');
          }
          const bindings = visible(version.bindings);
          return {
            ...version,
            bindings,
            resources: { bindings, script: {}, script_runtime: {} },
          };
        }
        const page = Number(query.get('page') ?? 1);
        const size = Number(query.get('per_page') ?? 10);
        return [...current.versions].reverse().slice((page - 1) * size, page * size);
      }
      case 'POST versions': {
        const bindings = (body.bindings as Array<Binding>).map((binding) => {
          if (binding.type !== 'inherit') {
            return binding;
          }
          const source = binding.version_id
            ? current.versions.find((version) => version.id === binding.version_id)
            : activeVersion(name);
          const inherited = source?.bindings.find((entry) => entry.name === binding.name);
          if (!inherited) {
            throw new FakeCloudflareError(
              400,
              10_057,
              `inherit binding '${binding.name}' is invalid`,
            );
          }
          return inherited;
        });
        const version = addVersion(name, body, bindings);
        if (query.get('deploy') === 'true') {
          deploy(name, [{ version_id: version.id, percentage: 100 }]);
        }
        return { id: version.id, urls: [] };
      }
      case 'GET deployments':
        return { deployments: current.deployments };
      case 'POST deployments':
        return deploy(name, body.versions as Array<{ version_id: string; percentage: number }>);
      case 'GET settings':
        return { bindings: visible(activeVersion(name).bindings) };
      case 'GET secrets':
        return visible(activeVersion(name).bindings).filter(({ type }) => type === 'secret_text');
      case 'GET subdomain':
        return current.subdomain;
      case 'POST subdomain':
        Object.assign(current.subdomain, body);
        return current.subdomain;
      case 'GET schedules':
        return { schedules: current.schedules };
      case 'PUT schedules':
        current.schedules = body as unknown as Array<unknown>;
        return { schedules: current.schedules };
      case 'GET script-settings':
      case 'PATCH script-settings':
        return {};
      case 'POST assets-upload-session':
        // No buckets: the account has every file already.
        return { jwt: 'assets', buckets: [] };
      case 'GET references':
        return { services: { incoming: [] }, durable_objects: [], dispatch_outbounds: [] };
      case 'PUT routes':
        for (const { pattern } of body as unknown as Array<{ pattern: string }>) {
          routes = routes.filter((route) => route.pattern !== pattern);
          routes.push({ id: newId(), pattern, script: name });
        }
        return [];
      case 'PUT domains':
        for (const { hostname } of body.origins as Array<{ hostname: string }>) {
          domains.push({ id: newId(), hostname, service: name, zone_name: ZONE.name });
        }
        return [];
      default:
        throw new Error(`The fake Cloudflare account can't ${method} ${action} of a Worker.`);
    }
  }

  function namedRequest(
    resources: Map<string, Json>,
    method: string,
    id: string | undefined,
    create: () => [id: string, resource: Json],
    body: Json,
  ) {
    if (method === 'POST') {
      const [created, resource] = create();
      resources.set(created, resource);
      return resource;
    }
    if (!id) {
      return [...resources.values()];
    }
    const found = resources.get(id);
    if (!found) {
      throw new FakeCloudflareError(404, 10_006, 'Not found.');
    }
    if (method === 'DELETE') {
      resources.delete(id);
      return null;
    }
    return method === 'PATCH' ? Object.assign(found, body) : found;
  }

  function accountRequest(
    method: string,
    path: Array<string>,
    query: URLSearchParams,
    text: string,
  ): unknown {
    const json = (): Json => (text ? (JSON.parse(text) as Json) : {});
    const area = path.slice(0, 2).join('/');
    const unknown = () =>
      new Error(`The fake Cloudflare account can't ${method} ${path.join('/')}`);
    switch (area) {
      case '':
        return ACCOUNT;
      case 'workers/subdomain':
        return { subdomain: 'example' };
      case 'workers/scripts':
      case 'workers/workers':
        return workerRequest(method, path.slice(2), query, json());
      case 'workers/services':
        if (path[3] === 'environments') {
          return routes
            .filter(({ script }) => script === path[2])
            .map((route) => ({ ...route, zone_id: ZONE.id, zone_name: ZONE.name }));
        }
        worker(path[2]);
        return {
          default_environment: { script: { last_deployed_from: 'wrangler', tag: path[2] } },
        };
      case 'workers/tails':
        return [];
      case 'workers/domains': {
        if (method === 'DELETE') {
          domains.splice(
            domains.findIndex(({ id }) => id === path[2]),
            1,
          );
        }
        return domains;
      }
      case 'workers/dispatch':
        if (path[4] === 'scripts') {
          return [];
        }
        return namedRequest(
          named.namespaces,
          method,
          path[3],
          () => {
            const name = String(json().name);
            return [name, { namespace_id: newId(), namespace_name: name }];
          },
          {},
        );
      case 'ai-gateway/gateways':
        return namedRequest(
          named.gateways,
          method,
          path[2],
          () => [String(json().id), json()],
          json(),
        );
      case 'hyperdrive/configs':
        return namedRequest(
          named.hyperdrives,
          method,
          path[2],
          () => {
            const id = newId();
            return [id, { ...json(), id }];
          },
          json(),
        );
      case 'storage/kv': {
        const [, , , id, action, key] = path;
        if (!id) {
          if (method === 'POST') {
            const created = newId();
            kv.set(created, { title: String(json().title), values: new Map() });
            return { id: created, title: json().title };
          }
          return [...kv].map(([entry, { title }]) => ({ id: entry, title }));
        }
        const namespace = kv.get(id);
        if (!namespace) {
          throw new FakeCloudflareError(404, 10_013, 'Namespace not found.');
        }
        if (!action && method === 'DELETE') {
          kv.delete(id);
          return null;
        }
        if (action === 'keys') {
          return [...namespace.values.keys()].flatMap((name) =>
            name.startsWith(query.get('prefix') ?? '') ? [{ name }] : [],
          );
        }
        if (action === 'values' && method === 'PUT') {
          namespace.values.set(key, text);
          return null;
        }
        if (action === 'values' && method === 'DELETE') {
          namespace.values.delete(key);
          return null;
        }
        if (action === 'values') {
          const value = namespace.values.get(key);
          if (value === undefined) {
            throw new FakeCloudflareError(404, 10_009, 'Key not found.');
          }
          return new Response(value);
        }
        if (action === 'bulk') {
          const entries = JSON.parse(text) as Array<string | { key: string; value: string }>;
          for (const entry of entries) {
            if (typeof entry === 'string') {
              namespace.values.delete(entry);
            } else {
              namespace.values.set(entry.key, entry.value);
            }
          }
          return { successful_key_count: entries.length, unsuccessful_keys: [] };
        }
        throw unknown();
      }
      case 'r2/buckets': {
        const [, , name, action, ...rest] = path;
        if (!name) {
          if (method === 'POST') {
            const created = { created: new Date().toISOString(), objects: new Map() };
            buckets.set(String(json().name), created);
            return { name: json().name, creation_date: created.created };
          }
          return {
            buckets: [...buckets].map(([bucket, { created }]) => ({
              name: bucket,
              creation_date: created,
            })),
          };
        }
        const bucket = buckets.get(name);
        if (!bucket) {
          throw new FakeCloudflareError(404, 10_006, 'The specified bucket does not exist.');
        }
        const key = rest.join('/');
        if (action === 'objects' && method === 'PUT') {
          bucket.objects.set(key, text);
          return { key };
        }
        if (action === 'objects' && method === 'DELETE') {
          const keys = key ? [key] : (JSON.parse(text) as Array<string>);
          for (const entry of keys) {
            bucket.objects.delete(entry);
          }
          return keys.map((entry) => ({ key: entry }));
        }
        if (action === 'objects' && key) {
          const value = bucket.objects.get(key);
          if (value === undefined) {
            throw new FakeCloudflareError(404, 10_007, 'The specified key does not exist.');
          }
          return new Response(value);
        }
        if (action === 'objects') {
          return [...bucket.objects.keys()].map((entry) => ({ key: entry }));
        }
        if (!action && method === 'DELETE') {
          buckets.delete(name);
          return null;
        }
        if (!action) {
          return { name, creation_date: bucket.created };
        }
        throw unknown();
      }
      default:
        break;
    }
    if (path[0] === 'workflows' && method === 'GET') {
      return [];
    }
    if (area === 'access/organizations') {
      throw new FakeCloudflareError(404, 12_130, 'access.api.error.not_enabled');
    }
    if (path[0] === 'queues') {
      const [, id, action, consumerId] = path;
      if (!id) {
        if (method === 'POST') {
          const created = newId();
          queues.set(created, { name: String(json().queue_name), consumers: [] });
          return { queue_id: created, queue_name: json().queue_name };
        }
        return [...queues].flatMap(([queueId, queue]) =>
          query.get('name') && query.get('name') !== queue.name
            ? []
            : [{ queue_id: queueId, queue_name: queue.name, consumers: queue.consumers }],
        );
      }
      const queue = queues.get(id);
      if (!queue) {
        throw new FakeCloudflareError(404, 11_000, 'Queue not found.');
      }
      if (action === 'consumers') {
        if (method === 'POST') {
          const { script_name: script, ...consumer } = json();
          queue.consumers.push({ ...consumer, consumer_id: newId(), script });
        } else if (method === 'DELETE') {
          queue.consumers = queue.consumers.filter((entry) => entry.consumer_id !== consumerId);
        }
        return method === 'GET' ? queue.consumers : {};
      }
      if (method === 'DELETE') {
        queues.delete(id);
        return null;
      }
    }
    throw unknown();
  }

  function zoneRequest(
    method: string,
    path: Array<string>,
    query: URLSearchParams,
    body: Json,
  ): unknown {
    const [resource, id] = path;
    switch (`${method} ${resource ?? ''}`) {
      case 'GET ':
        return ZONE;
      case 'GET workers':
        return routes;
      case 'POST workers': {
        const route = { id: newId(), pattern: String(body.pattern), script: String(body.script) };
        routes.push(route);
        return route;
      }
      case 'DELETE workers': {
        const count = routes.length;
        routes = routes.filter((route) => route.id !== path[2]);
        if (routes.length === count) {
          throw new FakeCloudflareError(404, 10_007, 'Route not found.');
        }
        return null;
      }
      case 'GET dns_records':
        return dns.filter(({ name }) => !query.get('name') || name === query.get('name'));
      case 'POST dns_records': {
        const record = { ...body, id: newId() };
        dns.push(record);
        return record;
      }
      case 'DELETE dns_records':
        dns.splice(
          dns.findIndex((record) => record.id === id),
          1,
        );
        return null;
      case 'GET custom_hostnames':
      case 'GET custom_certificates':
        return [];
      case 'POST purge_cache':
        return {};
      case 'GET ssl':
        return [{ certificates: [{ status: 'active', hosts: ['*.apps.example.com'] }] }];
      default:
        throw new Error(`The fake Cloudflare account can't ${method} ${path.join('/')} of a zone.`);
    }
  }

  /** What the installed platform answers. Its version and state are bindings of the API Worker. */
  async function platformRequest(url: URL): Promise<Response> {
    const apiWorker = [...workers.keys()].find((name) => name.endsWith('-api'));
    const variables = new Map(
      activeVersion(String(apiWorker)).bindings.map(({ name, text }) => [name, text]),
    );
    const installationId = variables.get('PLATFORM_INSTALLATION_ID');
    switch (url.pathname) {
      case '/health':
        return new Response('ok');
      case '/.well-known/void-platform':
        return Response.json({
          installationId,
          platformVersion: variables.get('PLATFORM_VERSION'),
          usageProtocolVersion: 2,
        });
      case '/internal/platform/app-access':
        return Response.json({ installationId, ready: true });
      case '/internal/platform/sandbox-drain':
        return Response.json({
          version: 1,
          state: 'complete',
          complete: true,
          generation: 'generation',
          updatedAt: new Date().toISOString(),
          phase: 'resources',
        });
      case '/__void/platform/deployment-execution':
        return Response.json({
          protocolVersion: 1,
          installationId,
          ...(await readDeployments()),
        });
      default:
        throw new Error(`The fake platform can't serve ${url.href}`);
    }
  }

  async function fetchAccount(input: string | URL | Request, init?: RequestInit) {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname.endsWith('.r2.cloudflarestorage.com')) {
      return new Response('<ListBucketResult/>');
    }
    if (url.hostname !== 'api.cloudflare.com') {
      return platformRequest(url);
    }
    const [scope, scopeId, ...path] = url.pathname
      .replace('/client/v4/', '')
      .split('/')
      .map(decodeURIComponent);
    const text = await request.text();
    try {
      let result: unknown;
      if (scope === 'accounts') {
        result = scopeId ? accountRequest(request.method, path, url.searchParams, text) : [ACCOUNT];
      } else if (scope === 'zones' && !scopeId) {
        const name = url.searchParams.get('name');
        result = !name || name === ZONE.name ? [ZONE] : [];
      } else if (scope === 'zones') {
        result = zoneRequest(
          request.method,
          path,
          url.searchParams,
          text ? (JSON.parse(text) as Json) : {},
        );
      } else {
        throw new Error(`The fake Cloudflare account can't ${request.method} ${url.pathname}`);
      }
      return result instanceof Response
        ? result
        : Response.json({ success: true, errors: [], messages: [], result });
    } catch (error) {
      if (!(error instanceof FakeCloudflareError)) {
        throw error;
      }
      return Response.json(
        {
          success: false,
          errors: [{ code: error.code, message: error.message }],
          messages: [],
          result: null,
        },
        { status: error.status },
      );
    }
  }

  return {
    fetch: fetchAccount,
    addRoute(pattern, script) {
      routes.push({ id: newId(), pattern, script });
    },
    deleteRoute(pattern) {
      routes = routes.filter((route) => route.pattern !== pattern);
    },
    routes: () => routes.map(({ pattern, script }) => `${pattern} ${script}`).sort(),
    workerNames: () => [...workers.keys()].sort(),
    variable: (script, name) =>
      activeVersion(script).bindings.find((binding) => binding.name === name)?.text,
  };
}
