import { CloudflareApiError } from '@void/deploy-cloudflare/api';
import { platformProjectWorkersDevHostname, platformWorkersDevAliasKey } from '@void/platform';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ApiEnv } from '../../src/env.ts';
import {
  deleteProjectIngress,
  ensureProjectIngress,
  projectIngressCleanup,
  PROJECT_INGRESS_SOURCE,
} from '../../src/project-ingress.ts';

const project = { id: 'proj_123456abcdef', slug: 'kitchen-sink' };
const workersDev = { subdomain: 'test', installationId: 'team-123456abcdef' };
const application = {
  baseDomain: 'test.workers.dev',
  zoneName: '',
  dedicatedZone: false,
  workersDev,
};
function env() {
  return {
    PLATFORM_APPLICATION: JSON.stringify(application),
    PLATFORM_INSTALLATION_ID: workersDev.installationId,
    DISPATCH_WORKER_NAME: 'void-team-dispatch',
    CF_ACCOUNT_ID: 'account',
    CF_API_TOKEN: 'test-token',
    ROUTING: { put: vi.fn(), delete: vi.fn() },
  } as unknown as ApiEnv['Bindings'];
}
afterEach(() => vi.unstubAllGlobals());

describe('project workers.dev ingress', () => {
  const activeProject = (write: () => Promise<void>) => write();

  it('does not create forwarding Workers for new apps after a domain is attached', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const bindings = env();
    bindings.PLATFORM_APPLICATION = JSON.stringify({
      ...application,
      baseDomain: 'example.com',
      zoneName: 'example.com',
    });
    bindings.ROUTING.get = vi.fn(async () => null) as unknown as KVNamespace['get'];
    await ensureProjectIngress(bindings, project, activeProject);
    expect(fetcher).not.toHaveBeenCalled();
    expect(bindings.ROUTING.put).not.toHaveBeenCalled();
  });
  it('performs no provider or KV calls for domain-only platforms', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const bindings = env();
    delete bindings.PLATFORM_APPLICATION;
    await ensureProjectIngress(bindings, project, activeProject);
    expect(fetcher).not.toHaveBeenCalled();
    expect(bindings.ROUTING.put).not.toHaveBeenCalled();
  });
  it('creates one forwarding Worker and safely retries a failed publication', async () => {
    let metadata: { bindings: Array<unknown> } | undefined;
    let uploads = 0;
    let publishes = 0;
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/settings')) {
        return Response.json(
          metadata
            ? { success: true, result: metadata }
            : { success: false, errors: [{ message: 'missing' }] },
          { status: metadata ? 200 : 404 },
        );
      }
      if (init?.body instanceof FormData) {
        uploads++;
        metadata = JSON.parse(String(init.body.get('metadata')));
        expect(await (init.body.get('index.js') as Blob).text()).toBe(PROJECT_INGRESS_SOURCE);
        return Response.json({ success: true, result: {} });
      }
      publishes++;
      return Response.json(
        { success: publishes > 1, result: {}, errors: [{ message: 'retry' }] },
        { status: publishes > 1 ? 200 : 503 },
      );
    });
    vi.stubGlobal('fetch', fetcher);
    const bindings = env();
    await expect(ensureProjectIngress(bindings, project, activeProject)).rejects.toThrow('retry');
    await ensureProjectIngress(bindings, project, activeProject);
    expect(uploads).toBe(1);
    expect(bindings.ROUTING.put).toHaveBeenCalledWith(
      platformWorkersDevAliasKey(platformProjectWorkersDevHostname(project, workersDev)),
      JSON.stringify(project),
    );
  });
  it('reports an HTML error page from the edge as a Cloudflare API error with its status', async () => {
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/settings')) {
        return Response.json(
          { success: false, errors: [{ code: 10_007, message: 'missing' }] },
          { status: 404 },
        );
      }
      expect(init?.body).toBeInstanceOf(FormData);
      return new Response('<html><title>502 Bad Gateway</title></html>', {
        status: 502,
        headers: { 'Content-Type': 'text/html' },
      });
    });
    vi.stubGlobal('fetch', fetcher);
    const bindings = env();
    const error = await ensureProjectIngress(bindings, project, activeProject).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CloudflareApiError);
    expect(error).toMatchObject({ status: 502 });
    expect(bindings.ROUTING.put).not.toHaveBeenCalled();
  });
  it('never uploads over a Worker with different ownership or bindings', async () => {
    const fetcher = vi.fn(async () => Response.json({ success: true, result: { bindings: [] } }));
    vi.stubGlobal('fetch', fetcher);
    await expect(ensureProjectIngress(env(), project, activeProject)).rejects.toThrow(
      'Refusing to replace',
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('refuses to create the Worker once the project is being deleted', async () => {
    const fetcher = vi.fn(async (url: string) =>
      url.endsWith('/settings')
        ? Response.json({ success: false, errors: [{ message: 'missing' }] }, { status: 404 })
        : Response.json({ success: true, result: {} }),
    );
    vi.stubGlobal('fetch', fetcher);
    const bindings = env();
    await expect(
      ensureProjectIngress(bindings, project, async () => {
        throw new Error('project is being deleted');
      }),
    ).rejects.toThrow('project is being deleted');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(bindings.ROUTING.put).not.toHaveBeenCalled();
  });
  it('forwards the exact request and streaming response through its service binding', async () => {
    const { default: ingress } = (await import(
      `data:text/javascript,${encodeURIComponent(PROJECT_INGRESS_SOURCE)}`
    )) as {
      default: {
        fetch(
          request: Request,
          env: {
            VOID_APP_HOSTNAME: string;
            PLATFORM_DISPATCH: { fetch(request: Request): Promise<Response> };
          },
        ): Promise<Response>;
      };
    };
    const hostname = platformProjectWorkersDevHostname(project, workersDev);
    const request = new Request(`https://${hostname}/api/stream?one=two`);
    const response = new Response('data: test\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
    const forward = vi.fn(async () => response);
    expect(
      await ingress.fetch(request, {
        VOID_APP_HOSTNAME: hostname,
        PLATFORM_DISPATCH: { fetch: forward },
      }),
    ).toBe(response);
    expect(forward).toHaveBeenCalledWith(request);
    const denied = await ingress.fetch(new Request('https://other.test.workers.dev/'), {
      VOID_APP_HOSTNAME: hostname,
      PLATFORM_DISPATCH: { fetch: forward },
    });
    expect(denied.status).toBe(404);
    expect(forward).toHaveBeenCalledTimes(1);
    const upgraded = { status: 101, webSocket: {} };
    forward.mockResolvedValueOnce(upgraded as unknown as Response);
    expect(
      await ingress.fetch(
        new Request(`https://${hostname}/socket`, { headers: { Upgrade: 'websocket' } }),
        { VOID_APP_HOSTNAME: hostname, PLATFORM_DISPATCH: { fetch: forward } },
      ),
    ).toBe(upgraded);
  });
});

describe('project workers.dev ingress cleanup', () => {
  const name = 'void-123456abcdef-kitchen-sink-123456abcdef';
  const aliasKey = platformWorkersDevAliasKey(`${name}.test.workers.dev`);
  const owned = [
    { type: 'plain_text', name: 'VOID_APP_HOSTNAME', text: `${name}.test.workers.dev` },
    { type: 'plain_text', name: 'VOID_PROJECT_ID', text: project.id },
    { type: 'plain_text', name: 'PLATFORM_INSTALLATION_ID', text: workersDev.installationId },
    { type: 'service', name: 'PLATFORM_DISPATCH', service: 'void-team-dispatch' },
  ];
  function provider(settings: Array<Record<string, unknown>> | null, deleteStatus = 200) {
    const calls: Array<string> = [];
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.endsWith('/settings')) {
        return settings
          ? Response.json({ success: true, result: { bindings: settings } })
          : Response.json(
              { success: false, errors: [{ code: 10_007, message: 'script not found' }] },
              { status: 404 },
            );
      }
      return Response.json({ success: deleteStatus < 400, result: null }, { status: deleteStatus });
    });
    vi.stubGlobal('fetch', fetcher);
    return calls;
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/account/workers/scripts/${name}`;

  it('names the Worker and alias the deploy created', () => {
    expect(projectIngressCleanup(env(), project)).toEqual({
      name,
      projectId: project.id,
      installationId: workersDev.installationId,
      aliasKey: platformWorkersDevAliasKey(platformProjectWorkersDevHostname(project, workersDev)),
    });
  });
  it('has nothing to clean up on a domain-only platform', () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const bindings = env();
    delete bindings.PLATFORM_APPLICATION;
    expect(projectIngressCleanup(bindings, project)).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('skips a platform whose workers.dev identity is another installation', () => {
    const bindings = env();
    bindings.PLATFORM_INSTALLATION_ID = 'other-123456abcdef';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(projectIngressCleanup(bindings, project)).toBeNull();
  });
  it.each([{}, { entrypoint: 'default', environment: 'production' }])(
    'deletes the Worker on the default dispatch target (%o), then its alias',
    async (destination) => {
      const calls = provider(
        owned.map((binding) =>
          binding.type === 'service' ? { ...binding, ...destination } : binding,
        ),
      );
      const bindings = env();
      await deleteProjectIngress(bindings, projectIngressCleanup(bindings, project)!);
      expect(calls).toEqual([`GET ${url}/settings`, `DELETE ${url}`]);
      expect(bindings.ROUTING.delete).toHaveBeenCalledWith(aliasKey);
    },
  );
  it('counts a missing Worker, or one gone before its DELETE, as deleted', async () => {
    const bindings = env();
    const target = projectIngressCleanup(bindings, project)!;
    const missing = provider(null);
    await deleteProjectIngress(bindings, target);
    expect(missing).toEqual([`GET ${url}/settings`]);
    const calls = provider(owned, 404);
    await deleteProjectIngress(bindings, target);
    expect(calls).toEqual([`GET ${url}/settings`, `DELETE ${url}`]);
    expect(bindings.ROUTING.delete).toHaveBeenCalledTimes(2);
  });
  it('keeps a Worker with different ownership, hostname, or dispatch bindings', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bindings = env();
    const target = projectIngressCleanup(bindings, project)!;
    for (const foreign of [
      owned.map((binding) =>
        binding.name === 'VOID_PROJECT_ID' ? { ...binding, text: 'proj_other' } : binding,
      ),
      owned.map((binding) =>
        binding.name === 'PLATFORM_INSTALLATION_ID'
          ? { ...binding, text: 'other-123456abcdef' }
          : binding,
      ),
      owned.map((binding) =>
        binding.name === 'VOID_APP_HOSTNAME' ? { ...binding, text: 'other.example.com' } : binding,
      ),
      owned.map((binding) =>
        binding.name === 'PLATFORM_DISPATCH' ? { ...binding, service: 'other-dispatch' } : binding,
      ),
      ...[{ entrypoint: 'PreviewDispatcher' }, { environment: 'staging' }].map((destination) =>
        owned.map((binding) =>
          binding.name === 'PLATFORM_DISPATCH' ? { ...binding, ...destination } : binding,
        ),
      ),
      [],
    ]) {
      const calls = provider(foreign);
      await deleteProjectIngress(bindings, target);
      expect(calls).toEqual([`GET ${url}/settings`]);
    }
    expect(warn).toHaveBeenCalledTimes(7);
  });
  it('fails so the cleanup job retries when Cloudflare refuses the DELETE', async () => {
    provider(owned, 500);
    const bindings = env();
    await expect(
      deleteProjectIngress(bindings, projectIngressCleanup(bindings, project)!),
    ).rejects.toThrow('HTTP 500');
    expect(bindings.ROUTING.delete).not.toHaveBeenCalled();
  });
});
