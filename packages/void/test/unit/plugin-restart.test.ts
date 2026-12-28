import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizePath } from 'vite';
import type { Plugin } from 'vite';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import {
  configRestartPlugin,
  isRestartTokenValid,
  renderRestartingPage,
  restartPlugin,
  sanitizeReturnPath,
} from '../../src/plugin-restart.ts';

type NodeHandler = (req: unknown, res: unknown, next: () => void) => void;

interface FakeResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * Runs the plugin's real `configureServer` against a minimal connect-style
 * stack, so the middlewares see Node-shaped req/res objects.
 */
function createFakeViteServer(plugin: Plugin = restartPlugin()) {
  const stack: Array<{ route: string; handle: NodeHandler }> = [];
  const restart = vi.fn();
  const server = {
    restart,
    close: vi.fn(async () => {}),
    middlewares: {
      use(route: string, handle: NodeHandler) {
        stack.push({ route, handle });
      },
    },
  };
  (plugin.configureServer as (this: unknown, s: unknown) => void).call(plugin, server);
  const token = tokenOf(loadClientModule(plugin));

  function dispatch(
    method: string,
    url: string,
    headers: Record<string, string> = {},
    encrypted = false,
    rawUrl?: string,
  ): FakeResponse {
    const parsed = new URL(url, 'http://localhost:5173');
    const entry = stack.find((s) => parsed.pathname === s.route);
    if (!entry) {
      throw new Error(`no middleware for ${parsed.pathname}`);
    }
    const req = {
      method,
      // connect strips the mounted prefix from req.url.
      url: rawUrl ?? '/' + parsed.search,
      headers: { host: 'localhost:5173', ...headers },
      socket: { encrypted },
    };
    const out: FakeResponse = { status: 200, headers: {}, body: '' };
    const res = {
      writeHead(code: number, h?: Record<string, string>) {
        out.status = code;
        Object.assign(out.headers, h);
      },
      end(chunk?: string) {
        out.body = chunk ?? '';
      },
    };
    entry.handle(req, res, () => {
      throw new Error('unexpected next()');
    });
    return out;
  }

  return { dispatch, restart, token, plugin };
}

/** The toast module the browser loads from `virtual:void/binding-hint`. */
function loadClientModule(plugin: Plugin): string {
  const load = plugin.load as { handler: () => string };
  return load.handler();
}

/** The restart token the toast module embeds. */
function tokenOf(clientModule: string): string {
  const match = /const token = (".*?");\n/.exec(clientModule);
  if (!match) {
    throw new Error('no token in client module');
  }
  return JSON.parse(match[1]) as string;
}

/** The token the restarting page sends with its POST. */
function pageTokenOf(html: string): string {
  const match = /var token=(.*?);\n/.exec(html);
  if (!match) {
    throw new Error('no token in restarting page');
  }
  return JSON.parse(match[1]) as string;
}

/** The navigation target the restarting page's inline script assigns. */
function targetOf(html: string): string {
  const match = /var target=(.*?);\n/.exec(html);
  if (!match) {
    throw new Error('no target in restarting page');
  }
  return JSON.parse(match[1]) as string;
}

describe('configRestartPlugin', () => {
  const CONFIG = "import { dir } from './shared.ts';\nexport default { sourceDir: dir };\n";

  async function startDev(files: Record<string, string>, hmr?: false, viteRoot = '.') {
    const root = normalizePath(
      await mkdtemp(join(await realpath(tmpdir()), 'void-config-restart-')),
    );
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const write = (file: string, content: string) => writeFile(join(root, file), content);
    for (const [file, content] of Object.entries(files)) {
      await write(file, content);
    }
    const plugin = configRestartPlugin(root);
    const serve = () => {
      (plugin.config as () => void)();
      const watcher = Object.assign(new EventEmitter(), {
        add: vi.fn(),
        close: vi.fn(),
        // Each test emits its own changes. With FSEvents, Void doesn't look for dropped ones.
        options: { useFsEvents: true },
      });
      const restart = vi.fn();
      const server = {
        watcher,
        restart,
        config: {
          root: normalizePath(join(root, viteRoot)),
          server: { watch: null, hmr },
          configFileDependencies: [normalizePath(join(root, 'vite-shared.ts'))],
          logger: { info: vi.fn(), error: vi.fn() },
        },
      };
      const configureServer = plugin.configureServer as (server: unknown) => () => void;
      return {
        watched: watcher.add,
        restart,
        close: () => watcher.removeAllListeners(),
        started: configureServer(server),
        emit: async (event: 'add' | 'change' | 'unlink', file: string) => {
          for (const listener of watcher.listeners(event)) {
            await (listener as (path: string) => Promise<void>)(`${root}/${file}`);
          }
        },
      };
    };
    return { root, write, serve, ...serve() };
  }

  it('restarts for new content in the config or a file it imports, not for every save', async () => {
    const dev = await startDev({
      'shared.ts': "export const dir = 'app';\n",
      'void.config.ts': CONFIG,
    });
    dev.started();

    await dev.emit('change', 'void.config.ts');
    await dev.write('other.ts', '');
    await dev.emit('add', 'other.ts');
    expect(dev.restart).not.toHaveBeenCalled();

    await dev.write('shared.ts', "export const dir = 'src';\n");
    await dev.emit('change', 'shared.ts');
    expect(dev.restart).toHaveBeenCalledTimes(1);
  });

  it('adds only config files outside the Vite root to the watcher', async () => {
    const outside = normalizePath(
      await mkdtemp(join(await realpath(tmpdir()), 'void-config-shared-')),
    );
    onTestFinished(() => rm(outside, { recursive: true, force: true }));
    await writeFile(join(outside, 'dir.ts'), "export const dir = 'app';\n");
    const dev = await startDev({
      'shared.ts': "export const dir = 'app';\n",
      'void.config.ts': `import '${outside}/dir.ts';\n${CONFIG}`,
    });
    expect(dev.watched).toHaveBeenCalledWith([`${outside}/dir.ts`]);

    const nested = await startDev({ 'void.json': '{}' }, undefined, 'web');
    expect(nested.watched.mock.lastCall?.[0]).toContain(`${nested.root}/void.json`);
  });

  it('tries again on every save after a restart failed', async () => {
    const dev = await startDev({ 'void.json': '{}' });
    dev.started();
    await dev.write('void.json', '{');
    await dev.emit('change', 'void.json');
    await dev.write('void.json', '{}');
    await dev.emit('change', 'void.json');
    expect(dev.restart).toHaveBeenCalledTimes(2);
  });

  it('retries a missing import when it is created, ignoring unrelated files', async () => {
    const dev = await startDev({ 'void.config.ts': 'export default {};' });
    dev.started();
    await dev.write('void.config.ts', CONFIG);
    await dev.emit('change', 'void.config.ts');
    await dev.write('other.ts', '');
    await dev.emit('add', 'other.ts');
    expect(dev.restart).toHaveBeenCalledTimes(1);

    await dev.write('shared.ts', "export const dir = 'app';");
    await dev.emit('add', 'shared.ts');
    expect(dev.restart).toHaveBeenCalledTimes(2);
  });

  it('restarts when env.ts is created or deleted, once a new one has a schema', async () => {
    const dev = await startDev({ 'void.json': '{}' });
    dev.started();
    await dev.write('env.ts', '');
    await dev.emit('add', 'env.ts');
    expect(dev.restart).not.toHaveBeenCalled();
    await dev.write('env.ts', 'export const env = {};\n');
    await dev.emit('change', 'env.ts');
    expect(dev.restart).toHaveBeenCalledTimes(1);

    const withSchema = await startDev({ 'void.json': '{}', 'env.ts': 'export default {};\n' });
    withSchema.started();
    await withSchema.emit('change', 'env.ts');
    expect(withSchema.restart).not.toHaveBeenCalled();
    await rm(join(withSchema.root, 'env.ts'));
    await withSchema.emit('unlink', 'env.ts');
    expect(withSchema.restart).toHaveBeenCalledTimes(1);
  });

  it('restarts for new content in an env.ts that the config imports', async () => {
    const dev = await startDev({
      'env.ts': "export const dir = 'app';\nexport default {};\n",
      'void.config.ts': "import { dir } from './env.ts';\nexport default { sourceDir: dir };\n",
    });
    dev.started();
    await dev.write('env.ts', "export const dir = 'src';\nexport default {};\n");
    await dev.emit('change', 'env.ts');
    expect(dev.restart).toHaveBeenCalledTimes(1);
  });

  it('compares with what the current server loaded when a restart keeps the plugin', async () => {
    const dev = await startDev({
      'shared.ts': "export const dir = 'app';\n",
      'void.config.ts': CONFIG,
    });
    dev.started();
    await dev.write('shared.ts', "export const dir = 'src';\n");
    await mkdir(join(dev.root, 'src'));
    await dev.write('src/env.ts', 'export default {};\n');

    const next = dev.serve();
    next.started();
    await dev.write('shared.ts', "export const dir = 'app';\n");
    await next.emit('change', 'shared.ts');
    expect(next.restart).toHaveBeenCalledTimes(1);
    await rm(join(dev.root, 'src/env.ts'));
    await next.emit('unlink', 'src/env.ts');
    expect(next.restart).toHaveBeenCalledTimes(2);
  });

  it('ignores what Void writes to the config as the server starts', async () => {
    const dev = await startDev({ 'void.json': '{}' });
    await dev.write('void.json', '{"worker":{"compatibility_date":"2026-12-01"}}');
    dev.started();
    await dev.emit('change', 'void.json');
    expect(dev.restart).not.toHaveBeenCalled();
  });

  it.each([
    { hmr: undefined, restarts: 0 },
    { hmr: false as const, restarts: 1 },
  ])(
    'restarts $restarts times for a file vite.config.ts imports too with hmr: $hmr',
    async ({ hmr, restarts }) => {
      const dev = await startDev(
        {
          'vite-shared.ts': "export const dir = 'app';\n",
          'void.config.ts': CONFIG.replace('./shared.ts', './vite-shared.ts'),
        },
        hmr,
      );
      dev.started();
      await dev.write('vite-shared.ts', "export const dir = 'src';\n");
      await dev.emit('change', 'vite-shared.ts');
      expect(dev.restart).toHaveBeenCalledTimes(restarts);
    },
  );

  it('restarts for an import saved after the config was loaded and before the server is ready', async () => {
    const dev = await startDev({
      'shared.ts': "export const dir = 'app';\n",
      'void.config.ts': CONFIG,
    });
    await dev.write('shared.ts', "export const dir = 'src';\n");
    dev.started();
    await dev.emit('change', 'shared.ts');
    expect(dev.restart).toHaveBeenCalledTimes(1);
  });

  it('restarts once when the only config is deleted', async () => {
    const dev = await startDev({ 'void.json': '{}' });
    dev.started();
    await rm(join(dev.root, 'void.json'));
    await dev.emit('unlink', 'void.json');
    expect(dev.restart).toHaveBeenCalledTimes(1);
  });

  it.each([
    { rewritten: 'the same config', file: 'void.json', content: '{}', restarts: 0 },
    { rewritten: 'a new config', file: 'void.json', content: '{"target":"node"}', restarts: 1 },
    { rewritten: 'void.config.ts', file: 'void.config.ts', content: CONFIG, restarts: 1 },
  ])(
    'restarts $restarts times when a save deletes the config, then writes $rewritten',
    async ({ file, content, restarts }) => {
      const dev = await startDev({ 'void.json': '{}' });
      dev.started();
      await rm(join(dev.root, 'void.json'));
      const deleted = dev.emit('unlink', 'void.json');
      await dev.write(file, content);
      await dev.emit('add', file);
      await deleted;
      expect(dev.restart).toHaveBeenCalledTimes(restarts);
    },
  );

  it('does not restart a server that closes after its config is deleted', async () => {
    const dev = await startDev({ 'void.json': '{}' });
    dev.started();
    await rm(join(dev.root, 'void.json'));
    const deleted = dev.emit('unlink', 'void.json');
    dev.close();
    await deleted;
    expect(dev.restart).not.toHaveBeenCalled();
  });
});

describe('sanitizeReturnPath', () => {
  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    '//evil.com',
    '//evil.com/path',
    String.raw`/\evil.com`,
    'https://evil.com',
    'http://localhost:5173/',
    'evil.com',
    '/\t/evil.com',
    '/\n/evil.com',
    '/foo\u0000',
    '',
  ])('rejects %j', (value) => {
    expect(sanitizeReturnPath(value)).toBe('/');
  });

  it('falls back to / when the value is missing', () => {
    expect(sanitizeReturnPath(null)).toBe('/');
    expect(sanitizeReturnPath(undefined)).toBe('/');
  });

  it.each(['/', '/foo?x=1', '/a/b#c', '/search?q=%2F%2Fevil.com'])('accepts %j', (value) => {
    expect(sanitizeReturnPath(value)).toBe(value);
  });
});

describe('renderRestartingPage', () => {
  it('embeds the return path so it cannot close the script or break the string', () => {
    const html = renderRestartingPage('/x?a="</script><script>alert(1)</script>', null);
    expect(html).not.toContain('</script><script>alert(1)');
    expect(targetOf(html)).toBe('/x?a="</script><script>alert(1)</script>');
  });

  it('embeds the token so it cannot close the script or break the string', () => {
    const html = renderRestartingPage('/', '"</script><script>alert(1)</script>');
    expect(html).not.toContain('</script><script>alert(1)');
    expect(pageTokenOf(html)).toBe('"</script><script>alert(1)</script>');
    expect(html).toContain('"x-void-restart":token');
  });

  it('no longer reads the return value from location in the client', () => {
    expect(renderRestartingPage('/', null)).not.toContain('location.search');
  });
});

describe('isRestartTokenValid', () => {
  it('accepts only the exact token', () => {
    expect(isRestartTokenValid('abc', 'abc')).toBe(true);
    expect(isRestartTokenValid('abd', 'abc')).toBe(false);
    expect(isRestartTokenValid('ab', 'abc')).toBe(false);
    expect(isRestartTokenValid(undefined, 'abc')).toBe(false);
    expect(isRestartTokenValid(['abc'], 'abc')).toBe(false);
  });

  it('never matches before a token exists', () => {
    expect(isRestartTokenValid('', '')).toBe(false);
  });
});

describe('restartPlugin middlewares', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['javascript:alert(document.domain)', '//evil.com'])(
    'GET /__void/restarting?return=%s navigates to /',
    (value) => {
      const { dispatch } = createFakeViteServer();
      const res = dispatch('GET', `/__void/restarting?return=${encodeURIComponent(value)}`);
      expect(res.status).toBe(200);
      expect(targetOf(res.body)).toBe('/');
    },
  );

  it('GET /__void/restarting keeps the token out of the return path and the referrer', () => {
    const { dispatch, token } = createFakeViteServer();
    const res = dispatch(
      'GET',
      `/__void/restarting?return=${encodeURIComponent('/foo?x=1')}&t=${token}`,
    );
    expect(targetOf(res.body)).toBe('/foo?x=1');
    expect(pageTokenOf(res.body)).toBe(token);
    expect(res.headers['Referrer-Policy']).toBe('no-referrer');
  });

  it('the toast navigates to /__void/restarting with the server token', () => {
    const { plugin, token } = createFakeViteServer();
    expect(token).toMatch(/^[\w-]{22}$/);
    expect(loadClientModule(plugin)).toContain(
      '"/__void/restarting?return=" + encodeURIComponent(location.pathname + location.search) + "&t=" + encodeURIComponent(token)',
    );
  });

  // Plain-HTTP LAN origins (`void dev --host`) get no Fetch Metadata, so a
  // foreign page can navigate here and the page's POST carries our Origin.
  it('does not restart from a foreign navigation without Fetch Metadata', () => {
    vi.useFakeTimers();
    const { dispatch, restart } = createFakeViteServer();
    const page = dispatch('GET', '/__void/restarting?return=%2F');
    expect(page.status).toBe(200);
    const res = dispatch('POST', '/__void/restart', {
      origin: 'http://localhost:5173',
      'x-void-restart': pageTokenOf(page.body),
    });
    expect(res.status).toBe(403);
    vi.runAllTimers();
    expect(restart).not.toHaveBeenCalled();
    expect(dispatch('GET', '/__void/ping').status).toBe(200);
  });

  it('restarts from the toast navigation without Fetch Metadata', () => {
    vi.useFakeTimers();
    const { dispatch, restart, token } = createFakeViteServer();
    const page = dispatch('GET', `/__void/restarting?return=%2F&t=${encodeURIComponent(token)}`);
    const res = dispatch('POST', '/__void/restart', {
      origin: 'http://localhost:5173',
      'x-void-restart': pageTokenOf(page.body),
    });
    expect(res.status).toBe(200);
    vi.runAllTimers();
    expect(restart).toHaveBeenCalledOnce();
  });

  it.each([
    ['no token', {}],
    ['a wrong token', { 'x-void-restart': 'wrong' }],
  ])('rejects a same-origin POST /__void/restart with %s', (_label, headers) => {
    vi.useFakeTimers();
    const { dispatch, restart } = createFakeViteServer();
    const res = dispatch('POST', '/__void/restart', {
      'sec-fetch-site': 'same-origin',
      origin: 'http://localhost:5173',
      ...headers,
    });
    expect(res.status).toBe(403);
    vi.runAllTimers();
    expect(restart).not.toHaveBeenCalled();
  });

  it('gives each server instance a new token', () => {
    vi.useFakeTimers();
    const first = createFakeViteServer();
    // `server.restart()` runs configureServer again for the new instance.
    const second = createFakeViteServer(first.plugin);
    expect(second.token).not.toBe(first.token);
    expect(tokenOf(loadClientModule(first.plugin))).toBe(second.token);
    expect(
      second.dispatch('POST', '/__void/restart', { 'x-void-restart': first.token }).status,
    ).toBe(403);
    expect(
      second.dispatch('POST', '/__void/restart', { 'x-void-restart': second.token }).status,
    ).toBe(200);
    // A restart that failed leaves the old instance checking its own token.
    expect(
      first.dispatch('POST', '/__void/restart', { 'x-void-restart': first.token }).status,
    ).toBe(200);
  });

  it.each(['cross-site', 'same-site'])(
    'refuses GET /__void/restarting with Sec-Fetch-Site: %s',
    (site) => {
      const { dispatch } = createFakeViteServer();
      const res = dispatch('GET', '/__void/restarting?return=%2Ffoo', { 'sec-fetch-site': site });
      expect(res.status).toBe(403);
      expect(res.headers['Content-Type']).toBe('text/plain');
      expect(res.body).not.toContain('var target=');
      expect(res.body).not.toContain('fetch("/__void/restart"');
    },
  );

  it.each([
    ['Sec-Fetch-Site: same-origin', { 'sec-fetch-site': 'same-origin' }],
    ['Sec-Fetch-Site: none', { 'sec-fetch-site': 'none' }],
    ['no Sec-Fetch-Site', {}],
  ])('serves GET /__void/restarting with %s', (_label, headers) => {
    const { dispatch } = createFakeViteServer();
    const res = dispatch('GET', '/__void/restarting?return=%2Ffoo', headers);
    expect(res.status).toBe(200);
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(targetOf(res.body)).toBe('/foo');
  });

  it('serves GET /__void/restarting with a request url that does not parse', () => {
    const { dispatch } = createFakeViteServer();
    const res = dispatch('GET', '/__void/restarting', {}, false, '//[');
    expect(res.status).toBe(200);
    expect(targetOf(res.body)).toBe('/');
  });

  it.each([
    ['cross-site Sec-Fetch-Site', { 'sec-fetch-site': 'cross-site', origin: 'https://evil.com' }],
    [
      'same-site Sec-Fetch-Site',
      { 'sec-fetch-site': 'same-site', origin: 'http://localhost:3000' },
    ],
    ['a foreign Origin', { origin: 'https://evil.com' }],
    ['a different port', { origin: 'http://localhost:3000' }],
    ['a different scheme', { origin: 'https://localhost:5173' }],
    ['a null Origin', { origin: 'null' }],
  ])('rejects a POST /__void/restart with %s', (_label, headers) => {
    vi.useFakeTimers();
    const { dispatch, restart, token } = createFakeViteServer();
    const res = dispatch('POST', '/__void/restart', { ...headers, 'x-void-restart': token });
    expect(res.status).toBe(403);
    vi.runAllTimers();
    expect(restart).not.toHaveBeenCalled();
    expect(dispatch('GET', '/__void/ping').status).toBe(200);
  });

  it.each([
    [
      'same-origin Sec-Fetch-Site',
      { 'sec-fetch-site': 'same-origin', origin: 'http://localhost:5173' },
    ],
    ['a matching Origin', { origin: 'http://localhost:5173' }],
    ['no browser origin headers', {}],
  ])('accepts a POST /__void/restart with the token and %s', (_label, headers) => {
    vi.useFakeTimers();
    const { dispatch, restart, token } = createFakeViteServer();
    const res = dispatch('POST', '/__void/restart', { ...headers, 'x-void-restart': token });
    expect(res.status).toBe(200);
    expect(dispatch('GET', '/__void/ping').status).toBe(503);
    vi.runAllTimers();
    expect(restart).toHaveBeenCalledOnce();
  });

  it('matches the Origin scheme against an HTTPS dev server', () => {
    vi.useFakeTimers();
    const { dispatch, token } = createFakeViteServer();
    expect(
      dispatch(
        'POST',
        '/__void/restart',
        { origin: 'https://localhost:5173', 'x-void-restart': token },
        true,
      ).status,
    ).toBe(200);
  });

  it('still answers 405 to a non-POST /__void/restart', () => {
    const { dispatch } = createFakeViteServer();
    expect(dispatch('GET', '/__void/restart').status).toBe(405);
  });
});

describe('dev client module', () => {
  /** Runs the module the browser loads, with a fake `import.meta.hot`. */
  function runClientModule(terminalScreenShown: boolean) {
    const listeners = new Map<string, Array<() => void>>();
    const hot = {
      on(event: string, listener: () => void) {
        listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      },
    };
    const reload = vi.fn();
    const querySelector = vi.fn((selector: string) =>
      terminalScreenShown && selector === '[data-void-page-error]' ? {} : null,
    );
    const source = loadClientModule(restartPlugin()).replaceAll('import.meta.hot', 'hot');
    const run = new Function('hot', 'document', 'location', source) as (
      hot: unknown,
      document: unknown,
      location: unknown,
    ) => void;
    run(hot, { querySelector }, { reload });
    const emit = (event: string) => {
      for (const listener of listeners.get(event) ?? []) {
        listener();
      }
    };
    return { reload, emit };
  }

  it.each(['vite:beforeUpdate', 'void:file-change'])(
    'reloads the Pages terminal error screen on %s',
    (event) => {
      const { reload, emit } = runClientModule(true);
      expect(reload).not.toHaveBeenCalled();
      emit(event);
      expect(reload).toHaveBeenCalledTimes(1);
    },
  );

  it('leaves updates to HMR while the app is rendered', () => {
    const { reload, emit } = runClientModule(false);
    emit('vite:beforeUpdate');
    emit('void:file-change');
    expect(reload).not.toHaveBeenCalled();
  });

  /** Calls the plugin's hotUpdate as Vite does after invalidating a changed file. */
  function hotUpdate(environment: string, modules: Array<unknown>) {
    const send = vi.fn();
    const handler = restartPlugin().hotUpdate as unknown as (
      this: { environment: { name: string; hot: { send: typeof send } } },
      options: { modules: Array<unknown> },
    ) => void;
    handler.call({ environment: { name: environment, hot: { send } } }, { modules });
    return send;
  }

  it('forwards a client module change, which Vite may not report', () => {
    expect(hotUpdate('client', [{}])).toHaveBeenCalledWith({
      type: 'custom',
      event: 'void:file-change',
    });
  });

  it('ignores files outside the module graph and other environments', () => {
    expect(hotUpdate('client', [])).not.toHaveBeenCalled();
    expect(hotUpdate('ssr', [{}])).not.toHaveBeenCalled();
  });
});
