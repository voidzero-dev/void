import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { spawn } from 'cross-spawn';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { renderVoidConfig } from '../../src/config-write.ts';
import { readConfig } from '../../src/config.ts';

const repository = join(import.meta.dirname, '..', '..', '..', '..');
const STATIC_HTML = '<!doctype html><title>static</title><script>document.title = "ran"</script>';

describe('csp on a Node build', () => {
  let playground: IsolatedPlayground;
  let base: string;
  let child: ReturnType<typeof spawn>;

  beforeAll(async () => {
    playground = await createIsolatedPlayground(repository, 'playground/node-app');
    const root = playground.root;
    const config = readConfig(root);
    await writeFile(
      join(root, 'void.config.ts'),
      renderVoidConfig({
        ...config,
        target: 'node',
        csp: true,
        // A cookie added to the file changes its headers, not what it holds.
        routing: { ...config.routing, headers: { '/static.html': ['Set-Cookie: seen=1; Path=/'] } },
      }),
    );
    await mkdir(join(root, 'public'), { recursive: true });
    await writeFile(join(root, 'public/static.html'), STATIC_HTML);
    await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
    const server = await startServer((port) => {
      child = spawnTestServer(process.execPath, ['dist/ssr/index.js'], {
        cwd: root,
        env: { ...process.env, PORT: String(port) },
      });
      return child;
    }, 20_000);
    base = server.base;
  }, 180_000);

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
    await playground?.cleanup();
  });

  it('sends the policy on rendered pages', async () => {
    const response = await fetch(`${base}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toContain("'nonce-");
  });

  it('sends no policy on a static HTML file, whose inline script has no nonce to match', async () => {
    const response = await fetch(`${base}/static.html`);
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toBe('seen=1; Path=/');
    expect(await response.text()).toBe(STATIC_HTML);
    expect(response.headers.get('content-security-policy')).toBeNull();
    expect(response.headers.get('content-security-policy-report-only')).toBeNull();
  });
});
