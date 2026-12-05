import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigEnv, PreviewServer } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  forwardedRequestHeaders,
  forwardedResponseHeaders,
  readListenPort,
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
        ':scheme': 'https',
        ':authority': 'localhost:4173',
        accept: '*/*',
      }),
    ).toEqual({ host: 'localhost:4173', accept: '*/*' });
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
