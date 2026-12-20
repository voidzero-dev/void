import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { InvocationBudget } from '../../src/invocation-budget.ts';
import { verifyManagedDurableObjectApplicationBindings } from '../../src/provisioning/durable-objects.ts';
import {
  buildDurableObjectUploadMigrations,
  buildLiveUploadBindings,
  buildSandboxUploadBindings,
  buildWebSocketUploadBindings,
  enrichLiveManifest,
  enrichWebSocketManifest,
  validateManifestShape,
} from '../../src/routes/deploy.ts';
import type { DeployManifest } from '../../src/types.ts';

describe('enrichWebSocketManifest', () => {
  it('creates only the classes this deployment exports', () => {
    const websocket = {
      routes: [{ className: 'PresenceRoom' }, { className: 'ChatRoom' }],
      classes: ['PresenceRoom', 'ChatRoom', 'PresenceRoom'],
      migrations: [{ tag: 'ws-v3', newClasses: ['Stale'] }],
    };
    expect(enrichWebSocketManifest({ version: 3, bindings: {}, websocket }).websocket).toEqual({
      ...websocket,
      classes: ['ChatRoom', 'PresenceRoom'],
      migrations: [{ tag: 'ws-v1', newSqliteClasses: ['ChatRoom', 'PresenceRoom'] }],
    });
  });

  it('creates nothing for an empty class list', () => {
    const websocket = { routes: [], classes: [] };
    expect(enrichWebSocketManifest({ version: 3, bindings: {}, websocket }).websocket).toEqual({
      ...websocket,
      migrations: [],
    });
  });

  it('leaves a manifest without WebSocket routes alone', () => {
    const manifest: DeployManifest = { version: 3, bindings: {} };
    expect(enrichWebSocketManifest(manifest)).toBe(manifest);
  });
});

describe('buildDurableObjectUploadMigrations', () => {
  const websocket = {
    routes: [],
    classes: ['ChatRoom'],
    migrations: [{ tag: 'ws-v1', newSqliteClasses: ['ChatRoom'] }],
  };

  it('returns undefined when there are no migrations', () => {
    expect(buildDurableObjectUploadMigrations({})).toBeUndefined();
    expect(
      buildDurableObjectUploadMigrations({ websocket: { ...websocket, migrations: [] } }),
    ).toBeUndefined();
  });

  it('creates the WebSocket and live classes in one upload', () => {
    expect(
      buildDurableObjectUploadMigrations({
        websocket,
        live: {
          bindingName: 'VOID_LIVE',
          className: 'VoidLiveStreamDurableObject',
          storage: 'sqlite',
          classes: ['VoidLiveStreamDurableObject'],
          migrations: [{ tag: 'live-v1', newSqliteClasses: ['VoidLiveStreamDurableObject'] }],
        },
      }),
    ).toEqual({
      new_tag: 'live-v1',
      steps: [
        { new_sqlite_classes: ['ChatRoom'] },
        { new_sqlite_classes: ['VoidLiveStreamDurableObject'] },
      ],
    });
  });
});

describe('buildWebSocketUploadBindings', () => {
  it('serializes durable object namespaces from websocket routes', () => {
    expect(
      buildWebSocketUploadBindings({
        routes: [
          {
            pattern: '/ws/chat/:room',
            filePath: 'routes/ws/chat/[room].ws.ts',
            className: 'WsChatRoomWs',
            bindingName: 'CHAT_ROOM',
            mode: 'room',
            hasAuthGate: false,
          },
          {
            pattern: '/ws/presence',
            filePath: 'routes/ws/presence.ws.ts',
            className: 'WsPresenceWs',
            mode: 'socket',
            hasAuthGate: false,
          },
        ],
        classes: ['WsChatRoomWs', 'WsPresenceWs'],
      }),
    ).toEqual([
      {
        type: 'durable_object_namespace',
        name: 'CHAT_ROOM',
        class_name: 'WsChatRoomWs',
      },
      {
        type: 'durable_object_namespace',
        name: 'WsPresenceWs',
        class_name: 'WsPresenceWs',
      },
    ]);
  });

  it('falls back to class names when route metadata is unavailable', () => {
    expect(
      buildWebSocketUploadBindings({
        routes: [],
        classes: ['WsPresenceWs', 'WsChatRoomWs', 'WsPresenceWs'],
      }),
    ).toEqual([
      {
        type: 'durable_object_namespace',
        name: 'WsChatRoomWs',
        class_name: 'WsChatRoomWs',
      },
      {
        type: 'durable_object_namespace',
        name: 'WsPresenceWs',
        class_name: 'WsPresenceWs',
      },
    ]);
  });
});

describe('enrichLiveManifest', () => {
  it('creates only the class this deployment exports', () => {
    const live = {
      bindingName: 'VOID_LIVE',
      className: 'VoidLiveStreamDurableObject',
      storage: 'sqlite' as const,
      classes: ['VoidLiveStreamDurableObject', 'Stale'],
      migrations: [{ tag: 'live-v3', newSqliteClasses: ['Stale'] }],
    };
    expect(enrichLiveManifest({ version: 3, bindings: {}, live }).live).toEqual({
      ...live,
      classes: ['VoidLiveStreamDurableObject'],
      migrations: [{ tag: 'live-v1', newSqliteClasses: ['VoidLiveStreamDurableObject'] }],
    });
  });

  it('leaves a manifest without live alone', () => {
    const manifest: DeployManifest = { version: 3, bindings: {} };
    expect(enrichLiveManifest(manifest)).toBe(manifest);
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

  it('serializes live Durable Object binding metadata', () => {
    expect(
      buildLiveUploadBindings({
        bindingName: 'VOID_LIVE',
        className: 'VoidLiveStreamDurableObject',
        storage: 'sqlite',
        classes: ['VoidLiveStreamDurableObject'],
      }),
    ).toEqual([
      {
        type: 'durable_object_namespace',
        name: 'VOID_LIVE',
        class_name: 'VoidLiveStreamDurableObject',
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
    ).rejects.toThrow('Application custom Durable Object binding could not be verified.');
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
