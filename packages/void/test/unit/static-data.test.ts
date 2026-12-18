import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { resolveStaticPageDataBuildOptions } from '../../src/pages/static-data.ts';

const tmpDir = await packageFixturePath(import.meta.dirname, '.tmp-static-data-test');

async function setupConfig(content: Record<string, unknown>): Promise<void> {
  await rm(tmpDir, { recursive: true, force: true });
  await mkdir(tmpDir, { recursive: true });
  await writeFile(join(tmpDir, 'void.json'), JSON.stringify(content));
}

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

describe('resolveStaticPageDataBuildOptions', () => {
  it('disables the fast path when output is not "static"', async () => {
    await setupConfig({ output: 'server' });
    const opts = resolveStaticPageDataBuildOptions(tmpDir, { publicDir: false });
    expect(opts.enabled).toBe(false);
    expect(opts.fastPath).toBe(false);
  });

  it('enables the fast path for static builds with no routing rules', async () => {
    await setupConfig({ output: 'static' });
    const opts = resolveStaticPageDataBuildOptions(tmpDir, { publicDir: false });
    expect(opts.enabled).toBe(true);
    expect(opts.fastPath).toBe(true);
  });

  it('disables the fast path when routing.redirects is non-empty', async () => {
    await setupConfig({ output: 'static', routing: { redirects: { '/old': '/new' } } });
    const opts = resolveStaticPageDataBuildOptions(tmpDir, { publicDir: false });
    expect(opts.fastPath).toBe(false);
  });

  it('disables the fast path when routing.rewrites is non-empty', async () => {
    await setupConfig({ output: 'static', routing: { rewrites: { '/old': '/new' } } });
    const opts = resolveStaticPageDataBuildOptions(tmpDir, { publicDir: false });
    expect(opts.fastPath).toBe(false);
  });

  it('disables the fast path when routing.fallbacks is non-empty', async () => {
    await setupConfig({ output: 'static', routing: { fallbacks: { '/missing': '/index' } } });
    const opts = resolveStaticPageDataBuildOptions(tmpDir, { publicDir: false });
    expect(opts.fastPath).toBe(false);
  });

  it('keeps the fast path enabled when only routing.headers is set', async () => {
    await setupConfig({
      output: 'static',
      routing: { headers: { '/api/*': ['Cache-Control: no-store'] } },
    });
    const opts = resolveStaticPageDataBuildOptions(tmpDir, { publicDir: false });
    expect(opts.fastPath).toBe(true);
  });

  it('keeps the fast path enabled when routing.rewrites is an empty object', async () => {
    await setupConfig({ output: 'static', routing: { rewrites: {} } });
    const opts = resolveStaticPageDataBuildOptions(tmpDir, { publicDir: false });
    expect(opts.fastPath).toBe(true);
  });
});
