import { afterEach, describe, expect, it } from 'vite-plus/test';
import { prerenderPlugin } from '../../src/plugin-prerender.ts';

describe('managed static prerender isolation', () => {
  const previousManagedBuild = process.env.VOID_DEPLOY_BUILD;
  const previousCloudflareBuild = process.env.VOID_CLOUDFLARE_DEPLOY_BUILD;

  afterEach(() => {
    if (previousManagedBuild === undefined) {
      delete process.env.VOID_DEPLOY_BUILD;
    } else {
      process.env.VOID_DEPLOY_BUILD = previousManagedBuild;
    }
    if (previousCloudflareBuild === undefined) {
      delete process.env.VOID_CLOUDFLARE_DEPLOY_BUILD;
    } else {
      process.env.VOID_CLOUDFLARE_DEPLOY_BUILD = previousCloudflareBuild;
    }
  });

  it('defers prerender instead of running inside the managed Vite build child', async () => {
    process.env.VOID_DEPLOY_BUILD = '1';
    const plugin = prerenderPlugin('/path/that/must/not/be-read', { output: 'static' });
    const hook = plugin.buildApp;
    const handler = typeof hook === 'function' ? hook : hook?.handler;
    expect(handler).toBeTypeOf('function');
    await handler!.call({} as never, {} as never);
  });

  it('defers prerender instead of running inside the direct Cloudflare deploy Vite build child', async () => {
    process.env.VOID_CLOUDFLARE_DEPLOY_BUILD = '1';
    const plugin = prerenderPlugin('/path/that/must/not/be-read', { output: 'static' });
    const hook = plugin.buildApp;
    const handler = typeof hook === 'function' ? hook : hook?.handler;
    expect(handler).toBeTypeOf('function');
    await handler!.call({} as never, {} as never);
  });
});
