import type { ChildProcess } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

/** Resolve with the status of a WebSocket upgrade request, or of the plain response. */
function upgradeStatus(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
    });
    req.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve(response.statusCode ?? 0);
    });
    req.on('response', (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('worker entry shared between Void plugin instances', () => {
  let fixture: IsolatedPlayground | undefined;
  let child: ChildProcess | undefined;

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
    await fixture?.cleanup();
  });

  // Dev servers, editor integrations and `void prepare` in one project all load vite.config.ts
  // and share .void/entry.ts. Here a second plugin instance is created after this server scanned
  // its routes and before the Cloudflare plugin reads the Worker's exports.
  it('keeps WebSocket Durable Object exports when another instance loads the config', async () => {
    fixture = await createIsolatedPlayground(ROOT, 'playground/websockets');
    const configPath = join(fixture.root, 'vite.config.ts');
    const config = (await readFile(configPath, 'utf8')).replace(
      'plugins: [voidPlugin(), voidReact()],',
      `plugins: [
    voidPlugin(),
    voidReact(),
    {
      name: 'test:another-config-load',
      buildStart: { order: 'post', sequential: true, handler: () => void voidPlugin() },
    },
  ],`,
    );
    expect(config).toContain('test:another-config-load');
    await writeFile(configPath, config);

    const server = await startServer((port) => {
      child = spawnFixtureServer(fixture!.root, 'dev', port);
      return child;
    }, 30_000);

    expect(await upgradeStatus(`${server.base}/ws/notifications`)).toBe(101);
    expect(server.output()).not.toContain('no such Durable Object class is exported');
    expect(await readFile(join(fixture.root, '.void', 'entry.ts'), 'utf8')).toContain(
      'WsNotificationsWs',
    );
  }, 60_000);
});
