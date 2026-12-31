import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'cross-spawn';
import { describe, expect, it } from 'vite-plus/test';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { renderVoidConfig } from '../../src/config-write.ts';
import { readConfig } from '../../src/config.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

describe('explicit ISR policy in real builds', () => {
  it.each(['server', 'static'])('disables ISR while preserving %s output', async (output) => {
    const playground = await createIsolatedPlayground(ROOT, 'playground/markdown-blog');
    try {
      const configPath = join(playground.root, 'void.config.ts');
      const config = readConfig(playground.root);
      await writeFile(
        configPath,
        renderVoidConfig({
          ...config,
          output: output as 'server' | 'static',
          routing: { ...config.routing, isr: false },
          cloudflare: {
            ...config.cloudflare,
            name: 'isr-policy-test',
            compatibility_date: '2026-02-24',
          },
        }),
      );
      const build = spawnSync('vp', ['build'], {
        cwd: playground.root,
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
        timeout: 60_000,
      });
      expect(build.status, `${build.stdout ?? ''}${build.stderr ?? ''}`).toBe(0);
      const entry = await readFile(join(playground.root, '.void/entry.ts'), 'utf8');
      expect(entry).not.toContain('handleIsr');
      const generated = JSON.parse(
        await readFile(join(playground.root, 'dist/ssr/wrangler.json'), 'utf8'),
      ) as { kv_namespaces?: Array<{ binding: string }> };
      expect(
        (generated.kv_namespaces ?? []).some(
          (binding: { binding: string }) => binding.binding === 'ISR_CACHE',
        ),
      ).toBe(false);
      if (output === 'static') {
        expect(await pathExists(join(playground.root, 'dist/client/index.html'))).toBe(true);
      }
    } finally {
      await playground.cleanup();
    }
  });
});
