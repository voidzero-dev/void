import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  BUILD,
  SERVE,
  createVoidProject,
  removeVoidProjects,
  resolveCloudflareConfig,
} from '../helpers/plugin-cloudflare-config.ts';

vi.mock('../../src/plugin-cloudflare.ts', () => import('../helpers/cloudflare-vite-plugin.ts'));

const plainRoute = 'export const GET = () => new Response("ok");\n';
const imageRoute =
  'import { OgImageResponse } from "void/image";\nexport const GET = () => new OgImageResponse("");\n';

function plainProject(): string {
  return createVoidProject({}, { 'routes/index.ts': plainRoute });
}

function imageProject(voidConfig: Record<string, unknown> = {}): string {
  return createVoidProject({ worker: {}, ...voidConfig }, { 'routes/og.ts': imageRoute });
}

afterEach(() => {
  removeVoidProjects();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('mergeBindings Browser Run binding name', () => {
  it('tells void/image a custom Browser Run binding name', async () => {
    const result = await resolveCloudflareConfig(
      plainProject(),
      { browser: { binding: 'RENDERER' } },
      BUILD,
    );

    expect((result.vars as Record<string, string>).__VOID_BROWSER_BINDING).toBe('RENDERER');
  });

  it('adds no var for the default binding name', async () => {
    const result = await resolveCloudflareConfig(
      plainProject(),
      { browser: { binding: 'BROWSER' } },
      BUILD,
    );

    expect((result.vars as Record<string, string> | undefined)?.__VOID_BROWSER_BINDING).toBe(
      undefined,
    );
  });
});

describe('mergeBindings inferred Browser Run binding', () => {
  it.each([
    ['build', BUILD],
    ['serve', SERVE],
  ] as const)('adds BROWSER for a void/image import on %s', async (_name, env) => {
    const result = await resolveCloudflareConfig(imageProject(), {}, env);
    expect(result.browser).toEqual({ binding: 'BROWSER' });
    expect(String(result.compatibility_date) >= '2026-03-24').toBe(true);
  });

  it('rejects an old pinned date for an image route but preserves it for other apps', async () => {
    await expect(
      resolveCloudflareConfig(
        imageProject({ worker: { compatibility_date: '2026-03-23' } }),
        {},
        BUILD,
      ),
    ).rejects.toThrow(/compatibility_date.*2026-03-24/);
    expect((await resolveCloudflareConfig(plainProject(), {}, BUILD)).compatibility_date).toBe(
      '2026-02-24',
    );
  });

  it('adds no binding to an app that does not import void/image', async () => {
    const result = await resolveCloudflareConfig(plainProject(), {}, BUILD);
    expect(result).not.toHaveProperty('browser');
  });

  it('keeps an authored binding and adds no second one', async () => {
    const result = await resolveCloudflareConfig(
      imageProject(),
      { browser: { binding: 'BROWSER', remote: true } },
      SERVE,
    );
    expect(result).not.toHaveProperty('browser');
  });

  it('uses the inference.bindings.browser name and tells void/image', async () => {
    const result = await resolveCloudflareConfig(
      imageProject({ inference: { bindings: { browser: 'RENDERER' } } }),
      {},
      BUILD,
    );
    expect(result.browser).toEqual({ binding: 'RENDERER' });
    expect((result.vars as Record<string, string>).__VOID_BROWSER_BINDING).toBe('RENDERER');
  });

  it('adds no binding when inference.bindings.browser is false', async () => {
    const result = await resolveCloudflareConfig(
      imageProject({ inference: { bindings: { browser: false } } }),
      {},
      BUILD,
    );
    expect(result).not.toHaveProperty('browser');
  });

  it('overrides legacy cloudflare.browser.remote: true on non-Cloudflare destinations when browser.remote is never or build', async () => {
    const neverResult = await resolveCloudflareConfig(
      imageProject({ browser: { remote: 'never' } }),
      { browser: { binding: 'BROWSER', remote: true } },
      SERVE,
    );
    expect(neverResult.browser).toEqual({ binding: 'BROWSER', remote: false });

    const buildResult = await resolveCloudflareConfig(
      imageProject({ browser: { remote: 'build' } }),
      { browser: { binding: 'BROWSER', remote: true } },
      SERVE,
    );
    expect(buildResult.browser).toEqual({ binding: 'BROWSER', remote: false });
  });

  it('does not inject __VOID_TOKEN or __VOID_PROJECT_ID into app worker vars for browser.remote: "always"', async () => {
    const result = await resolveCloudflareConfig(
      imageProject({ browser: { remote: 'always' } }),
      { browser: { binding: 'BROWSER' } },
      SERVE,
    );
    const vars = (result.vars as Record<string, string> | undefined) ?? {};
    expect(vars).not.toHaveProperty('__VOID_TOKEN');
    expect(vars).not.toHaveProperty('__VOID_PROJECT_ID');
    expect(vars).not.toHaveProperty('__VOID_PROXY_URL');
    expect(vars).not.toHaveProperty('__VOID_ACCESS_CREDENTIALS');
    expect(vars).not.toHaveProperty('__VOID_BROWSER_REMOTE');
  });
});
