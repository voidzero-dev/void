import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigEnv, PreviewServer } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  endBySignal,
  forwardedRequestHeaders,
  forwardedResponseHeaders,
  localServerEnvVariables,
  matchesProxyRule,
  readBoundServerEnvKeys,
  readListenPort,
  useBehindViteProxy,
  workerdPreviewPlugin,
} from '../../src/plugin-workerd-preview.ts';
import { getHookHandler } from '../helpers/vite-hooks.ts';

describe('forwardedRequestHeaders', () => {
  it('passes every header of the request on, Host included', () => {
    const headers = {
      host: 'localhost:4173',
      accept: 'text/html',
      cookie: 'a=1; b=2',
      'content-type': 'application/json',
      'content-length': '12',
      'x-forwarded-for': '10.0.0.1',
    };
    expect(forwardedRequestHeaders(headers)).toEqual(headers);
  });

  it('keeps Transfer-Encoding, from which Node.js frames the body it passes on', () => {
    expect(forwardedRequestHeaders({ host: 'localhost', 'transfer-encoding': 'chunked' })).toEqual({
      host: 'localhost',
      'transfer-encoding': 'chunked',
    });
  });

  it('leaves the headers of the connection behind', () => {
    expect(
      forwardedRequestHeaders({
        host: 'localhost',
        connection: 'keep-alive, Upgrade, X-Hop',
        'keep-alive': 'timeout=5',
        'proxy-connection': 'keep-alive',
        upgrade: 'websocket',
        'x-hop': 'only to the next hop',
        accept: '*/*',
      }),
    ).toEqual({ host: 'localhost', accept: '*/*' });
  });

  it('leaves HTTP/2 pseudo-headers behind and takes the host from :authority', () => {
    expect(
      forwardedRequestHeaders({
        ':method': 'GET',
        ':path': '/api/health',
        ':scheme': 'http',
        ':authority': 'localhost:4173',
        accept: '*/*',
      }),
    ).toEqual({ host: 'localhost:4173', accept: '*/*' });
  });

  describe('the scheme of a request to a preview that serves HTTPS itself', () => {
    const headers = { host: 'localhost:4173', accept: '*/*' };

    it('names HTTPS for the Worker when the request came over TLS', () => {
      // workerd gets plain HTTP from the preview, and its Worker reads this header.
      expect(forwardedRequestHeaders(headers, true)).toEqual({
        ...headers,
        'x-forwarded-proto': 'https',
      });
    });

    it('adds nothing to a request over plain HTTP', () => {
      expect(forwardedRequestHeaders(headers, false)).toEqual(headers);
      expect(forwardedRequestHeaders(headers)).toEqual(headers);
    });

    it('takes the scheme of an HTTP/2 request from :scheme, ahead of the connection', () => {
      const http2 = { ':authority': 'localhost:4173', accept: '*/*' };
      expect(forwardedRequestHeaders({ ...http2, ':scheme': 'https' }, true)).toEqual({
        ...headers,
        'x-forwarded-proto': 'https',
      });
      expect(forwardedRequestHeaders({ ...http2, ':scheme': 'https' })).toEqual({
        ...headers,
        'x-forwarded-proto': 'https',
      });
      expect(forwardedRequestHeaders({ ...http2, ':scheme': 'http' }, true)).toEqual(headers);
      // Not a scheme of HTTP: the connection decides.
      expect(forwardedRequestHeaders({ ...http2, ':scheme': 'wss' }, true)).toEqual({
        ...headers,
        'x-forwarded-proto': 'https',
      });
    });

    it.each(['http', 'https', 'HTTP, https', ' https '])(
      'keeps the scheme that the request itself names: %j',
      (proto) => {
        // As a proxy in front of the preview names the scheme of its client.
        const named = { ...headers, 'x-forwarded-proto': proto };
        expect(forwardedRequestHeaders(named, true)).toEqual(named);
        expect(forwardedRequestHeaders(named, false)).toEqual(named);
      },
    );

    it.each(['', 'wss', ', https'])(
      'replaces a header that names no scheme of HTTP: %j',
      (proto) => {
        const named = { ...headers, 'x-forwarded-proto': proto };
        expect(forwardedRequestHeaders(named, true)).toEqual({
          ...headers,
          'x-forwarded-proto': 'https',
        });
        // Nothing to say over plain HTTP: the Worker ignores such a header itself.
        expect(forwardedRequestHeaders(named, false)).toEqual(named);
      },
    );
  });
});

describe('matchesProxyRule', () => {
  // The keys of `preview.proxy`, as in Vite's documentation.
  const contexts = ['/foo', '/api', '^/fallback/.*', '/socket.io'];

  it.each(['/foo', '/foo/bar?x=1', '/foobar', '/api/users', '/fallback/', '/fallback/a/b'])(
    'leaves %s to the proxy of Vite',
    (url) => {
      expect(matchesProxyRule(contexts, url)).toBe(true);
    },
  );

  it.each(['/', '/fo', '/app/foo', '/API/users', '/fallback', '/x/fallback/a', ''])(
    'passes %j on to workerd',
    (url) => {
      expect(matchesProxyRule(contexts, url)).toBe(false);
    },
  );

  it('passes every request on to workerd without a proxy', () => {
    expect(matchesProxyRule([], '/api/users')).toBe(false);
  });
});

describe('useBehindViteProxy', () => {
  type Stack = Parameters<typeof useBehindViteProxy>[0];
  const handle = () => {};
  const names = (stack: Stack) =>
    stack.map((layer) => (typeof layer.handle === 'function' ? layer.handle.name : 'server'));

  /** The middleware of Vite's preview server, as it is once Vite has added its own. */
  function previewStack(proxy = 'viteProxyMiddleware'): Stack {
    const layer = (name: string) => ({
      route: '',
      handle: Object.defineProperty(() => {}, 'name', { value: name }),
    });
    return [
      layer('corsMiddleware'),
      layer('workerdPreview'),
      layer(proxy),
      layer('compression'),
      layer('viteAssetMiddleware'),
      layer('viteHtmlFallbackMiddleware'),
    ];
  }

  it('gets what the proxy passes on before any other middleware of Vite', () => {
    const stack = previewStack();
    useBehindViteProxy(stack, handle);
    expect(names(stack)).toEqual([
      'corsMiddleware',
      'workerdPreview',
      'viteProxyMiddleware',
      'handle',
      'compression',
      'viteAssetMiddleware',
      'viteHtmlFallbackMiddleware',
    ]);
    // On every path, as `use()` adds a middleware without a route.
    expect(stack[3]).toEqual({ route: '', handle });
  });

  it('still gets what Vite did not answer when the proxy has another name', () => {
    const stack = previewStack('proxyOfALaterVite');
    useBehindViteProxy(stack, handle);
    expect(names(stack).at(-1)).toBe('handle');
    expect(names(stack)).toHaveLength(7);
  });
});

describe('forwardedResponseHeaders', () => {
  it('keeps the case of each name and every value of a repeated header', () => {
    expect(
      forwardedResponseHeaders([
        'Content-Type',
        'application/json',
        'Set-Cookie',
        'a=1; Path=/',
        'set-cookie',
        'b=2; Path=/',
        'x-custom',
        'yes',
      ]),
    ).toEqual([
      ['Content-Type', 'application/json'],
      ['Set-Cookie', ['a=1; Path=/', 'b=2; Path=/']],
      ['x-custom', 'yes'],
    ]);
  });

  it('leaves the headers of the connection behind, so Node.js frames the body', () => {
    expect(
      forwardedResponseHeaders([
        'Content-Type',
        'text/plain',
        'Transfer-Encoding',
        'chunked',
        'Connection',
        'keep-alive, X-Hop',
        'Keep-Alive',
        'timeout=5',
        'X-Hop',
        'only to the next hop',
        'Content-Length',
        '5',
      ]),
    ).toEqual([
      ['Content-Type', 'text/plain'],
      ['Content-Length', '5'],
    ]);
  });
});

describe('readListenPort', () => {
  it('reads the port of the http socket from workerd’s control message', () => {
    expect(readListenPort('{"event":"listen","socket":"http","port":49932}')).toBe(49_932);
  });

  it.each([
    '{"event":"listen","socket":"inspector","port":9229}',
    '{"event":"listen-inspector","port":9229}',
    '{"event":"listen","socket":"http","port":"8787"}',
    '["listen"]',
    'not json',
    '',
  ])('ignores %j', (line) => {
    expect(readListenPort(line)).toBeUndefined();
  });
});

describe('readBoundServerEnvKeys', () => {
  it('reads the server env values that a workerd build binds', () => {
    expect(
      readBoundServerEnvKeys({
        name: 'app',
        secrets_store_secrets: [
          { binding: 'API_TOKEN', store_id: 'local', secret_name: 'API_TOKEN' },
          { binding: 'LOG_LEVEL', store_id: 'local', secret_name: 'LOG_LEVEL' },
        ],
      }),
    ).toEqual(['API_TOKEN', 'LOG_LEVEL']);
  });

  it.each([
    ['a build without server env values', { name: 'app' }],
    ['a field of another shape', { secrets_store_secrets: { binding: 'API_TOKEN' } }],
    ['entries without a secret name', { secrets_store_secrets: [{ binding: 'A' }, 'B', null] }],
    ['a config that is not an object', 'wrangler'],
  ])('reads nothing from %s', (_title, config) => {
    expect(readBoundServerEnvKeys(config)).toEqual([]);
  });
});

describe('localServerEnvVariables', () => {
  it('names each value as workerd reads it, the shell ahead of the .env file', () => {
    expect(
      localServerEnvVariables(
        ['API_TOKEN', 'LOG_LEVEL', 'region'],
        { API_TOKEN: 'from-dotenv', LOG_LEVEL: 'from-dotenv' },
        { API_TOKEN: 'from-shell', region: 'from-shell' },
      ),
    ).toEqual({
      variables: {
        WORKERD_SECRET_API_TOKEN: 'from-shell',
        WORKERD_SECRET_LOG_LEVEL: 'from-dotenv',
        WORKERD_SECRET_REGION: 'from-shell',
      },
      missing: [],
    });
  });

  it('leaves a variable that the shell already sets for workerd, also an empty one', () => {
    expect(
      localServerEnvVariables(
        ['API_TOKEN', 'LOG_LEVEL'],
        { API_TOKEN: 'from-dotenv', LOG_LEVEL: 'from-dotenv' },
        { API_TOKEN: 'from-shell', WORKERD_SECRET_API_TOKEN: 'set', WORKERD_SECRET_LOG_LEVEL: '' },
      ),
    ).toEqual({ variables: {}, missing: [] });
  });

  it('passes on only the values that the build binds', () => {
    expect(
      localServerEnvVariables(
        ['API_TOKEN'],
        { API_TOKEN: 'local', UNRELATED: 'dotenv' },
        { HOME: '/home/me', AWS_SECRET_ACCESS_KEY: 'host-secret' },
      ),
    ).toEqual({ variables: { WORKERD_SECRET_API_TOKEN: 'local' }, missing: [] });
  });

  it('reports the values that are set nowhere, and keeps an empty one', () => {
    expect(localServerEnvVariables(['API_TOKEN', 'REGION', 'EMPTY'], { EMPTY: '' }, {})).toEqual({
      variables: { WORKERD_SECRET_EMPTY: '' },
      missing: ['API_TOKEN', 'REGION'],
    });
  });
});

describe('endBySignal', () => {
  /** A stand-in for `process` that records how it was ended. */
  const processWithPid = (pid: number) => ({
    pid,
    kill: vi.fn<typeof process.kill>(),
    exit: vi.fn<typeof process.exit>(),
  });

  it.each<NodeJS.Signals>(['SIGINT', 'SIGHUP'])(
    'sends the process %s, and leaves the exit to the signal',
    (signal) => {
      const self = processWithPid(4173);
      endBySignal(signal, self);
      expect(self.kill).toHaveBeenCalledExactlyOnceWith(4173, signal);
      expect(self.exit).not.toHaveBeenCalled();
    },
  );

  // Linux gives PID 1 of a container without an init no signal whose action is the default.
  it.each<[NodeJS.Signals, number]>([
    ['SIGINT', 130],
    ['SIGHUP', 129],
  ])('as PID 1, exits after %s with status %i', (signal, status) => {
    const self = processWithPid(1);
    endBySignal(signal, self);
    expect(self.kill).toHaveBeenCalledExactlyOnceWith(1, signal);
    expect(self.exit).toHaveBeenCalledExactlyOnceWith(status);
    expect(self.kill).toHaveBeenCalledBefore(self.exit);
  });
});

describe('workerdPreviewPlugin', () => {
  const roots: Array<string> = [];
  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each<[string, ConfigEnv, boolean]>([
    ['vite preview', { command: 'serve', mode: 'production', isPreview: true }, true],
    ['vite dev', { command: 'serve', mode: 'development', isPreview: false }, false],
    ['vite build', { command: 'build', mode: 'production' }, false],
  ])('applies to vite preview only: %s', (_title, environment, applies) => {
    const { apply } = workerdPreviewPlugin('/app');
    expect(typeof apply === 'function' && apply({}, environment)).toBe(applies);
  });

  it('fails with one error that asks for a build when there is none, and starts nothing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'void-workerd-preview-'));
    roots.push(root);
    const middlewares = { use: vi.fn() };
    const server = { middlewares, httpServer: new EventEmitter() } as unknown as PreviewServer;
    const configurePreviewServer = getHookHandler(
      workerdPreviewPlugin(root).configurePreviewServer,
    );
    await expect(
      configurePreviewServer.call({} as ThisParameterType<typeof configurePreviewServer>, server),
    ).rejects.toThrow(
      new Error(
        'workerd: there is no build to preview: .void/workerd/wrangler.json does not exist. Run vite build first.',
      ),
    );
    expect(middlewares.use).not.toHaveBeenCalled();
    expect(readdirSync(root)).toEqual([]);
  });
});
