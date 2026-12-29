import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { InvocationBudget } from '../../src/invocation-budget.ts';
import { verifyManagedDurableObjectApplicationBindings } from '../../src/provisioning/durable-objects.ts';
import {
  buildSandboxUploadBindings,
  hostRoomAndLiveClasses,
  validateManifestShape,
} from '../../src/routes/deploy.ts';
import type { DeployManifest } from '../../src/types.ts';

describe('hostRoomAndLiveClasses', () => {
  const custom = { bindingName: 'COUNTER', className: 'Counter', storage: 'sqlite' as const };
  const live = {
    bindingName: 'VOID_LIVE',
    className: 'VoidLiveStreamDurableObject',
    storage: 'sqlite' as const,
    classes: ['VoidLiveStreamDurableObject'],
  };

  it('lists room and live classes after the classes in durable-objects/', () => {
    const { durableObjects } = hostRoomAndLiveClasses({
      version: 4,
      bindings: {},
      durableObjects: { bindings: [custom] },
      websocket: {
        // An older CLI can name a binding for a route, or list a class without its route.
        routes: [{ className: 'ChatRoom', bindingName: 'CHAT' }, { className: 'Presence' }],
        classes: ['Presence', 'ChatRoom', 'Unrouted'],
      },
      live,
    });
    expect(durableObjects).toEqual({
      bindings: [
        custom,
        { bindingName: 'CHAT', className: 'ChatRoom', storage: 'sqlite' },
        { bindingName: 'Presence', className: 'Presence', storage: 'sqlite' },
        { bindingName: 'Unrouted', className: 'Unrouted', storage: 'sqlite' },
        { bindingName: 'VOID_LIVE', className: 'VoidLiveStreamDurableObject', storage: 'sqlite' },
      ],
    });
  });

  it('stores migrations an earlier platform release can plan from after a platform rollback', () => {
    const manifest = hostRoomAndLiveClasses({
      version: 3,
      bindings: {},
      websocket: {
        routes: [{ className: 'ChatRoom' }],
        classes: ['ChatRoom'],
        migrations: [{ tag: 'ws-v3', newClasses: ['Stale'] }],
      },
      live: { ...live, migrations: [{ tag: 'live-v3', newSqliteClasses: ['Stale'] }] },
    });
    expect(manifest.websocket!.migrations).toEqual([
      { tag: 'ws-v1', newSqliteClasses: ['ChatRoom'] },
    ]);
    expect(manifest.live!.migrations).toEqual([
      { tag: 'live-v1', newSqliteClasses: ['VoidLiveStreamDurableObject'] },
    ]);
  });

  it('leaves an app without rooms or live alone', () => {
    const manifest: DeployManifest = { version: 3, bindings: {} };
    expect(hostRoomAndLiveClasses(manifest)).toBe(manifest);
    expect(
      hostRoomAndLiveClasses({ ...manifest, websocket: { routes: [], classes: [] } }),
    ).not.toHaveProperty('durableObjects');
  });
});

describe('buildSandboxUploadMetadata', () => {
  const sandbox = {
    bindingName: 'SANDBOX',
    className: 'Sandbox',
    containerName: 'void-sandbox',
    image: 'docker.io/cloudflare/sandbox:0.8.11',
  };

  it('gives the tenant only the trusted Sandbox service', () => {
    expect(buildSandboxUploadBindings(sandbox, 'void-sb-project-deployment')).toEqual([
      {
        type: 'service',
        name: '__VOID_SANDBOX',
        service: 'void-sb-project-deployment',
        entrypoint: 'SandboxService',
      },
    ]);
  });
});

describe('validateManifestShape sandbox + static/spa rejection', () => {
  const sandbox = {
    bindingName: 'SANDBOX',
    className: 'Sandbox',
    containerName: 'void-sandbox',
    image: 'docker.io/cloudflare/sandbox:0.8.11',
  };

  it('rejects manifest.sandbox when type is "static"', () => {
    expect(
      validateManifestShape({
        version: 3,
        bindings: {},
        type: 'static',
        sandbox,
      }),
    ).toBe('sandbox is not supported for static/spa deployments');
  });

  it('rejects manifest.sandbox when type is "spa"', () => {
    expect(
      validateManifestShape({
        version: 3,
        bindings: {},
        type: 'spa',
        sandbox,
      }),
    ).toBe('sandbox is not supported for static/spa deployments');
  });

  it('accepts manifest.sandbox when type is "void"', () => {
    expect(
      validateManifestShape({
        version: 3,
        bindings: {},
        type: 'void',
        sandbox,
      }),
    ).toBeNull();
  });

  it('accepts manifest.sandbox when type is omitted (defaults to void/framework)', () => {
    expect(
      validateManifestShape({
        version: 3,
        bindings: {},
        sandbox,
      }),
    ).toBeNull();
  });

  it('accepts manifest.sandbox when type is "framework"', () => {
    expect(
      validateManifestShape({
        version: 3,
        bindings: {},
        type: 'framework',
        sandbox,
      }),
    ).toBeNull();
  });
});

describe('verifyManagedDurableObjectApplicationBindings', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const env = {
    CF_ACCOUNT_ID: 'acc-123',
    CF_API_TOKEN: 'tok-123',
    DISPATCH_NAMESPACE: 'void-prod',
  };
  const manifest: DeployManifest = {
    version: 3,
    bindings: {},
    durableObjects: {
      bindings: [{ bindingName: 'TRACKER', className: 'TrackerDo', storage: 'sqlite' }],
      runtime: { protocol: 1, namespaces: { TrackerDo: 'ns-expected' } },
    },
  };

  it('resolves on first read when bindings match immediately', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        success: true,
        errors: [],
        result: [
          { name: 'TRACKER', type: 'durable_object_namespace', namespace_id: 'ns-expected' },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      verifyManagedDurableObjectApplicationBindings(env, 'worker-1', manifest),
    ).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries empty application bindings without looking up Worker settings', async () => {
    let bindingCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toMatch(/\/scripts\/worker-1\/bindings$/);
      bindingCalls += 1;
      return Response.json({
        success: true,
        errors: [],
        result:
          bindingCalls === 1
            ? []
            : [{ name: 'TRACKER', type: 'durable_object_namespace', namespace_id: 'ns-expected' }],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      verifyManagedDurableObjectApplicationBindings(env, 'worker-1', manifest, { delaysMs: [0] }),
    ).resolves.toBeUndefined();
    expect(bindingCalls).toBe(2);
  });

  it('rejects when bindings never match across all retry attempts', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        success: true,
        errors: [],
        result: [{ name: 'TRACKER', type: 'durable_object_namespace', namespace_id: 'ns-stale' }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      verifyManagedDurableObjectApplicationBindings(env, 'worker-1', manifest, {
        delaysMs: [0, 0, 0],
      }),
    ).rejects.toThrow('Application Durable Object binding could not be verified.');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it.each(['response body', 'retry delay'])('honors the deadline during a %s', async (phase) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      if (phase === 'retry delay') {
        return Response.json({ success: true, errors: [], result: [] });
      }
      const signal = init.signal!;
      return new Response(
        new ReadableStream({
          start(controller) {
            signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
          },
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const rejected = expect(
      verifyManagedDurableObjectApplicationBindings(env, 'worker-1', manifest, {
        budget: new InvocationBudget(100),
      }),
    ).rejects.toThrow(
      'The deployment reached its time limit while verifying application Durable Object bindings.',
    );
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
