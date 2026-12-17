import { realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createServer } from 'vite';
import type { Plugin, ViteDevServer } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { afterServerReady } from '../../src/plugin-dev-config.ts';

describe('dev server with many plugins printing after ready', () => {
  let root: string | undefined;
  let server: ViteDevServer | undefined;

  afterEach(async () => {
    await server?.close();
    if (root) {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('prints no MaxListenersExceededWarning and runs every callback', async () => {
    const warnings: Array<string> = [];
    const onWarning = (warning: Error) => warnings.push(warning.name);
    process.on('warning', onWarning);
    const ready = vi.fn();
    // More than Node's default limit of 10 listeners per event.
    const plugins: Array<Plugin> = Array.from({ length: 12 }, (_, i) => ({
      name: `after-ready-${i}`,
      configureServer(server) {
        afterServerReady(server, ready);
      },
    }));

    try {
      root = realpathSync.native(await mkdtemp(join(tmpdir(), 'void-after-ready-')));
      server = await createServer({
        root,
        configFile: false,
        logLevel: 'silent',
        server: { host: '127.0.0.1', port: 0 },
        plugins,
      });
      await server.listen();
      await vi.waitFor(() => expect(ready).toHaveBeenCalledTimes(12));
      // Node emits process warnings on the next tick.
      await setImmediate();
    } finally {
      process.off('warning', onWarning);
    }

    expect(warnings).not.toContain('MaxListenersExceededWarning');
  });
});
