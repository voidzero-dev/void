import { afterEach, describe, expect, it } from 'vite-plus/test';
import { CLOUDFLARE_OUTPUT_PLUGIN } from '../../src/plugin-cloudflare.ts';
import { prerenderPlugin } from '../../src/plugin-prerender.ts';

describe('managed static prerender isolation', () => {
  const previousManagedBuild = process.env.VOID_DEPLOY_BUILD;

  afterEach(() => {
    if (previousManagedBuild === undefined) {
      delete process.env.VOID_DEPLOY_BUILD;
    } else {
      process.env.VOID_DEPLOY_BUILD = previousManagedBuild;
    }
  });

  it('defers prerender instead of running inside the Vite build child', async () => {
    process.env.VOID_DEPLOY_BUILD = '1';
    const plugin = prerenderPlugin('/path/that/must/not/be-read', { output: 'static' });
    const hook = plugin.buildApp;
    const handler = typeof hook === 'function' ? hook : hook?.handler;
    expect(handler).toBeTypeOf('function');
    const missing = '/path/that/must/not/be-read';
    const output = {
      name: CLOUDFLARE_OUTPUT_PLUGIN,
      api: { outputDirs: () => ({ serverDir: missing, clientDir: missing, viteRoot: missing }) },
    };
    await handler!.call({} as never, { config: { plugins: [output] } } as never);
  });
});
