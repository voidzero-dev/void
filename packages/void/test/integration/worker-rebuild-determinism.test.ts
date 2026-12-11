import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import spawn from 'cross-spawn';
import { toSlash } from 'pathslash';
import { describe, expect, it } from 'vite-plus/test';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { MANAGED_DEPLOY_BUILD_ENV } from '../../src/cli/deploy-transport.ts';
import { ISR_BUILD_ID_PLACEHOLDER } from '../../src/router/isr-build-id.ts';
import { CLOUDFLARE_DEPLOY_BUILD_ENV } from '../../src/shared/env.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

function hashFiles(directory: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name);
      hashes[toSlash(relative(directory, path))] = createHash('sha256')
        .update(readFileSync(path))
        .digest('hex');
    }
  }
  return hashes;
}

// The kitchen sink has jobs, queues and ISR pages, so its route table holds every value
// that used to be minted per build.
describe('rebuilding an unchanged app', () => {
  it.each([
    ['managed', { VOID_DEPLOY_PROJECT_ID: 'test-project', ...MANAGED_DEPLOY_BUILD_ENV }],
    ['native Cloudflare', { [CLOUDFLARE_DEPLOY_BUILD_ENV]: '1' }],
  ])(
    'emits identical Worker modules and source maps for a %s deploy',
    (_, deployEnv) => {
      const playground = createIsolatedPlayground(ROOT, 'playground/kitchen-sink');
      try {
        const build = () => {
          rmSync(join(playground.root, 'dist'), { recursive: true, force: true });
          const result = spawn.sync('vp', ['build'], {
            cwd: playground.root,
            encoding: 'utf8',
            maxBuffer: 10 * 1024 * 1024,
            timeout: 120_000,
            env: { ...process.env, ...deployEnv },
          });
          expect(result.status, `${result.stdout ?? ''}${result.stderr ?? ''}`).toBe(0);
          return hashFiles(join(playground.root, 'dist/ssr'));
        };

        const first = build();
        expect(Object.keys(first).some((file) => file.endsWith('.js.map'))).toBe(true);
        expect(build()).toEqual(first);

        for (const file of Object.keys(first).filter((name) => name.endsWith('.js'))) {
          expect(readFileSync(join(playground.root, 'dist/ssr', file), 'utf8'), file).not.toContain(
            ISR_BUILD_ID_PLACEHOLDER,
          );
        }
      } finally {
        playground.cleanup();
      }
    },
    300_000,
  );
});
