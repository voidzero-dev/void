import { createHash } from 'node:crypto';
import { readFile, readdir, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { spawn } from 'cross-spawn';
import { toSlash } from 'pathslash';
import { describe, expect, it, onTestFinished } from 'vite-plus/test';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { MANAGED_DEPLOY_BUILD_ENV } from '../../src/cli/deploy-transport.ts';
import { ISR_BUILD_ID_PLACEHOLDER } from '../../src/router/isr-build-id.ts';
import { CLOUDFLARE_DEPLOY_BUILD_ENV } from '../../src/shared/env.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

async function hashFiles(directory: string): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  await Promise.all(
    (await readdir(directory, { recursive: true, withFileTypes: true })).map(async (entry) => {
      if (entry.isFile()) {
        const path = join(entry.parentPath, entry.name);
        hashes[toSlash(relative(directory, path))] = createHash('sha256')
          .update(await readFile(path))
          .digest('hex');
      }
    }),
  );
  return hashes;
}

/** Run `vp build` without blocking, so the integration project's test timeout still applies. */
function viteBuild(cwd: string, env: Record<string, string>): Promise<void> {
  const child = spawn('vp', ['build'], { cwd, env: { ...process.env, ...env } });
  onTestFinished(() => {
    child.kill();
  });
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`vp build exited with ${String(code)}\n${output}`));
      }
    });
  });
}

// The kitchen sink has jobs, queues and ISR pages, so its route table holds every value
// that used to be minted per build.
describe('rebuilding an unchanged app', () => {
  it.each([
    ['managed', { VOID_DEPLOY_PROJECT_ID: 'test-project', ...MANAGED_DEPLOY_BUILD_ENV }],
    ['native Cloudflare', { [CLOUDFLARE_DEPLOY_BUILD_ENV]: '1' }],
  ])('emits identical Worker modules and source maps for a %s deploy', async (_, deployEnv) => {
    const playground = await createIsolatedPlayground(ROOT, 'playground/kitchen-sink');
    onTestFinished(() => playground.cleanup());
    const build = async () => {
      await rm(join(playground.root, 'dist'), { recursive: true, force: true });
      await viteBuild(playground.root, deployEnv);
      return await hashFiles(join(playground.root, 'dist/ssr'));
    };

    const first = await build();
    expect(Object.keys(first).some((file) => file.endsWith('.js.map'))).toBe(true);
    expect(await build()).toEqual(first);

    await Promise.all(
      Object.keys(first)
        .filter((file) => file.endsWith('.js'))
        .map(async (file) => {
          expect(
            await readFile(join(playground.root, 'dist/ssr', file), 'utf8'),
            file,
          ).not.toContain(ISR_BUILD_ID_PLACEHOLDER);
        }),
    );
  });
});
