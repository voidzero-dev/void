import type { spawn } from 'cross-spawn';
import { afterAll, beforeAll, describe } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { writeFileRoutingApp } from '../helpers/file-routing.ts';
import { checkNoncePages, noncePagesApp } from '../helpers/nonce-pages.ts';
import { checkStoredPages, storedPagesApp } from '../helpers/stored-pages.ts';

describe.each([
  ['stored pages', storedPagesApp, checkStoredPages],
  ['stored pages and nonces', noncePagesApp, checkNoncePages],
])('%s on native Cloudflare', (_name, app, check) => {
  let fixture: IsolatedPlayground;
  let child: ReturnType<typeof spawn>;
  let base: string;

  beforeAll(async () => {
    fixture = await writeFileRoutingApp('cloudflare', app);
    await execFileAsync('vp', ['build'], { cwd: fixture.root, stdio: 'pipe', timeout: 60_000 });
    ({ base, child } = await startServer(
      (port) => spawnFixtureServer(fixture.root, 'preview', port),
      30_000,
    ));
  }, 120_000);

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
    await fixture?.cleanup();
  });

  check(() => ({ origin: base, ask: async (path, init) => fetch(base + path, init) }));
});
