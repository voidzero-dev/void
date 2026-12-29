import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inspect } from 'node:util';
import type { SandboxInstanceType } from '@void/deploy-core';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';

vi.mock('../../src/log', () => ({
  voidLog: vi.fn(),
  voidWarn: vi.fn(),
  voidError: vi.fn(),
}));

import {
  readConfig,
  validateConfig,
  convertHeadersConfig,
  convertFallbacksConfig,
  convertRedirectsConfig,
  convertRewritesConfig,
  resolveBindingNames,
  isNodeTarget,
  precompressesAssets,
  databaseConfigValue,
  getDatabaseCasing,
  getDatabaseDialect,
  VALID_REDIRECT_STATUSES,
  countSplats,
} from '../../src/config.ts';
import { voidWarn } from '../../src/log.ts';
import {
  largeSandboxWarning,
  resolveSandboxConfig,
  sandboxContainerConfig,
} from '../../src/sandbox/config.ts';

const warnMock = vi.mocked(voidWarn);

describe('storage.locationHint', () => {
  it.each(['apac', 'eeur', 'enam', 'weur', 'wnam', 'oc'])('accepts %s', (locationHint) => {
    expect(validateConfig({ storage: { locationHint } })).toMatchObject({
      storage: { locationHint },
    });
  });
  it.each([
    null,
    true,
    'apac',
    { locationHint: 'APAC' },
    { locationHint: '' },
    { locationHint: null },
    { location: 'apac' },
  ])('rejects invalid storage configuration %j', (storage) => {
    expect(() => validateConfig({ storage })).toThrow('storage.locationHint');
  });
  it.each(['node', 'bun', 'deno'])('rejects hints for %s targets', (target) => {
    expect(() => validateConfig({ target, storage: { locationHint: 'apac' } })).toThrow(
      'cloudflare',
    );
  });
});

const tmpDir = await packageFixturePath(import.meta.dirname, '.tmp-config-test');

async function setup(content?: string) {
  await rm(tmpDir, { recursive: true, force: true });
  await mkdir(tmpDir, { recursive: true });
  if (content !== undefined) {
    await writeFile(join(tmpDir, 'void.json'), content);
  }
}

async function cleanup() {
  await rm(tmpDir, { recursive: true, force: true });
}

describe('routing.trailingSlash', () => {
  it.each([true, false, undefined])('preserves %s', async (trailingSlash) => {
    await setup(JSON.stringify({ routing: { trailingSlash } }));
    try {
      expect(readConfig(tmpDir).routing?.trailingSlash).toBe(trailingSlash);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
  it.each(['true', 1, null, {}])('rejects non-boolean %s', async (trailingSlash) => {
    await setup(JSON.stringify({ routing: { trailingSlash } }));
    try {
      expect(() => readConfig(tmpDir)).toThrow('routing.trailingSlash');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
  it('rejects conflicting Cloudflare HTML handling', async () => {
    await setup(
      JSON.stringify({
        routing: { trailingSlash: true },
        cloudflare: { assets: { html_handling: 'drop-trailing-slash' } },
      }),
    );
    try {
      expect(() => readConfig(tmpDir)).toThrow('conflicts');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('precompress', () => {
  it.each(['node', 'bun'])('accepts true with target %s', (target) => {
    expect(validateConfig({ target, precompress: true })).toMatchObject({ precompress: true });
  });
  it.each([undefined, 'cloudflare', 'deno'])('rejects true with target %s', (target) => {
    expect(() => validateConfig({ target, precompress: true })).toThrow(
      '"precompress" in void.json requires target: "node" or "bun".',
    );
  });
  it.each([
    ['node', undefined, true],
    ['bun', undefined, true],
    ['node', false, false],
    ['bun', false, false],
    ['deno', undefined, false],
    ['cloudflare', undefined, false],
    [undefined, undefined, false],
  ] as const)(
    'precompressesAssets for target %s with precompress %s is %s',
    (target, precompress, expected) => {
      expect(precompressesAssets({ target, precompress })).toBe(expected);
    },
  );
  it('accepts false with the default target', () => {
    expect(validateConfig({ precompress: false })).toMatchObject({ precompress: false });
  });
  it.each(['true', 1, null, {}])('rejects non-boolean %s', (precompress) => {
    expect(() => validateConfig({ target: 'node', precompress })).toThrow(
      '"precompress" in void.json must be a boolean.',
    );
  });
});

describe('routing.alwaysUseHttps', () => {
  it.each([true, false, undefined])(
    'preserves %s without applying a default',
    async (alwaysUseHttps) => {
      await setup(JSON.stringify({ routing: { alwaysUseHttps } }));
      try {
        expect(readConfig(tmpDir).routing?.alwaysUseHttps).toBe(alwaysUseHttps);
      } finally {
        await cleanup();
      }
    },
  );
  it.each(['true', 1, null, {}])('rejects non-boolean %s', async (alwaysUseHttps) => {
    await setup(JSON.stringify({ routing: { alwaysUseHttps } }));
    try {
      expect(() => readConfig(tmpDir)).toThrow('routing.alwaysUseHttps');
    } finally {
      await cleanup();
    }
  });
  it.each(['node', 'bun', 'deno'])('rejects true with target %s', async (target) => {
    await setup(JSON.stringify({ target, routing: { alwaysUseHttps: true } }));
    try {
      expect(() => readConfig(tmpDir)).toThrow(
        `"routing.alwaysUseHttps" in void.json requires target: "cloudflare". It is not available with target: "${target}".`,
      );
    } finally {
      await cleanup();
    }
  });
  it.each([
    { target: 'node', routing: { alwaysUseHttps: false } },
    { target: 'cloudflare', routing: { alwaysUseHttps: true } },
  ])('accepts %j', async (config) => {
    await setup(JSON.stringify(config));
    try {
      expect(readConfig(tmpDir).routing?.alwaysUseHttps).toBe(config.routing.alwaysUseHttps);
    } finally {
      await cleanup();
    }
  });
});

describe('routing.subdomains', () => {
  it.each([true, false, undefined])('preserves %s', (subdomains) => {
    expect(validateConfig({ routing: { subdomains } }).routing?.subdomains).toBe(subdomains);
  });
  it.each(['true', 1, null, {}])('rejects non-boolean %s', (subdomains) => {
    expect(() => validateConfig({ routing: { subdomains } })).toThrow(
      '"routing.subdomains" in void.json must be a boolean.',
    );
  });
  it.each(['node', 'bun', 'deno', 'workerd'])('needs a Void platform, not target %s', (target) => {
    expect(() => validateConfig({ target, routing: { subdomains: true } })).toThrow(
      `"routing.subdomains" in void.json needs a Void platform with a domain. It is not available with target: "${target}".`,
    );
    expect(() => validateConfig({ target, routing: { subdomains: false } })).not.toThrow();
  });
});

describe('routing.typedRoutes', () => {
  it.each([true, false, undefined])('preserves %s', async (typedRoutes) => {
    await setup(JSON.stringify({ routing: { typedRoutes } }));
    try {
      expect(readConfig(tmpDir).routing?.typedRoutes).toBe(typedRoutes);
    } finally {
      await cleanup();
    }
  });
  it.each(['true', 1, null, {}])('rejects non-boolean %s', async (typedRoutes) => {
    await setup(JSON.stringify({ routing: { typedRoutes } }));
    try {
      expect(() => readConfig(tmpDir)).toThrow(
        '"routing.typedRoutes" in void.json must be a boolean.',
      );
    } finally {
      await cleanup();
    }
  });
});

describe('readConfig', () => {
  it('loads and re-reads a typed Void config', async () => {
    await setup();
    const path = join(tmpDir, 'void.config.ts');
    await writeFile(
      path,
      `import { defineConfig } from 'void/config';\nexport default defineConfig({ worker: { compatibility_date: '2026-02-24' } } satisfies import('void/config').VoidConfig);\n`,
    );
    expect(readConfig(tmpDir).worker?.compatibility_date).toBe('2026-02-24');
    await writeFile(path, `export default { worker: { compatibility_date: '2026-02-25' } };\n`);
    expect(readConfig(tmpDir).worker?.compatibility_date).toBe('2026-02-25');
    await cleanup();
  });

  it('evaluates the config once while it and its imports are unchanged', async () => {
    await setup();
    try {
      const counter = '__voidConfigTestEvaluations';
      await writeFile(
        join(tmpDir, 'void.config.ts'),
        `import { worker } from './settings';\n(globalThis as any).${counter} = ((globalThis as any).${counter} ?? 0) + 1;\nexport default { worker };\n`,
      );
      await mkdir(join(tmpDir, 'settings'));
      await writeFile(
        join(tmpDir, 'settings', 'index.ts'),
        "export const worker = { compatibility_date: '2026-02-24' };\n",
      );
      const evaluations = () => (globalThis as Record<string, unknown>)[counter];
      const first = readConfig(tmpDir);
      expect(readConfig(tmpDir)).toBe(first);
      expect(evaluations()).toBe(1);

      // An edit to an imported module reloads the config.
      await writeFile(
        join(tmpDir, 'settings', 'index.ts'),
        "export const worker = { compatibility_date: '2026-02-25' };\n",
      );
      expect(readConfig(tmpDir).worker?.compatibility_date).toBe('2026-02-25');
      expect(evaluations()).toBe(2);

      // So does a new file that the same import now loads first.
      await writeFile(
        join(tmpDir, 'settings.ts'),
        "export const worker = { compatibility_date: '2026-02-26' };\n",
      );
      expect(readConfig(tmpDir).worker?.compatibility_date).toBe('2026-02-26');
      expect(readConfig(tmpDir).worker?.compatibility_date).toBe('2026-02-26');
      expect(evaluations()).toBe(3);
    } finally {
      await cleanup();
    }
  });

  it('rejects ambiguous typed and JSON config files', async () => {
    await setup('{}');
    await writeFile(join(tmpDir, 'void.config.ts'), 'export default {};\n');
    expect(() => readConfig(tmpDir)).toThrow('Found both void.config.ts and void.json');
    await cleanup();
  });

  it('validates typed config values at runtime', async () => {
    await setup();
    await writeFile(join(tmpDir, 'void.config.ts'), 'export default { routing: { isr: 1 } };\n');
    expect(() => readConfig(tmpDir)).toThrow('"routing.isr" in void.config.ts must be a boolean');
    await cleanup();
  });

  it('prints only void.config.ts when a typed config is invalid', async () => {
    await setup();
    await writeFile(join(tmpDir, 'void.config.ts'), 'export default { routing: { isr: 1 } };\n');
    let error: unknown;
    try {
      readConfig(tmpDir);
    } catch (caught) {
      error = caught;
    }
    // inspect() is what prints the `[cause]` line under an uncaught error.
    expect(inspect(error)).toContain('"routing.isr" in void.config.ts must be a boolean');
    expect(inspect(error)).not.toContain('void.json');
    await cleanup();
  });

  it('accepts an explicit Cloudflare deploy mode', async () => {
    await setup(JSON.stringify({ deploy: { cloudflare: { mode: 'atomic' } } }));
    expect(readConfig(tmpDir).deploy?.cloudflare?.mode).toBe('atomic');
    await cleanup();
  });

  it('reads the deploy mode from void.config.ts', async () => {
    await setup();
    await writeFile(
      join(tmpDir, 'void.config.ts'),
      "export default { deploy: { cloudflare: { mode: 'atomic' } } };\n",
    );
    expect(readConfig(tmpDir).deploy?.cloudflare?.mode).toBe('atomic');
    await cleanup();
  });

  it.each(['auto', true, null])('rejects invalid Cloudflare deploy mode: %j', async (mode) => {
    await setup(JSON.stringify({ deploy: { cloudflare: { mode } } }));
    expect(() => readConfig(tmpDir)).toThrow('"deploy.cloudflare.mode" in void.json');
    await cleanup();
  });

  it('accepts deploy.cloudflare.readinessAttempts', async () => {
    await setup(
      JSON.stringify({ deploy: { cloudflare: { mode: 'staged', readinessAttempts: 24 } } }),
    );
    expect(readConfig(tmpDir).deploy?.cloudflare).toEqual({
      mode: 'staged',
      readinessAttempts: 24,
    });
    await cleanup();
  });

  it.each([0, -1, 1.5, '12', null])(
    'rejects invalid deploy.cloudflare.readinessAttempts: %j',
    async (readinessAttempts) => {
      await setup(JSON.stringify({ deploy: { cloudflare: { readinessAttempts } } }));
      expect(() => readConfig(tmpDir)).toThrow(
        '"deploy.cloudflare.readinessAttempts" in void.json must be a positive integer',
      );
      await cleanup();
    },
  );

  it.each([true, false])('accepts routing.isr: %s', async (isr) => {
    await setup(JSON.stringify({ routing: { isr } }));
    expect(readConfig(tmpDir).routing?.isr).toBe(isr);
    await cleanup();
  });
  it.each([0, 'false', null, {}])('rejects invalid routing.isr: %j', async (isr) => {
    await setup(JSON.stringify({ routing: { isr } }));
    expect(() => readConfig(tmpDir)).toThrow('"routing.isr" in void.json must be a boolean');
    await cleanup();
  });
  it('returns empty config when no file exists', async () => {
    await setup();
    const config = readConfig(tmpDir);
    expect(config).toEqual({});
    await cleanup();
  });

  it('reads a valid config with all fields', async () => {
    await setup(
      JSON.stringify({
        inference: {
          bindings: { db: true, kv: false },
          appType: 'spa',
          outputDir: 'dist',
        },
        routing: {
          headers: {
            '/assets/*': ['Cache-Control: public, max-age=31536000, immutable'],
            '/*': ['X-Frame-Options: DENY'],
          },
        },
        worker: {
          compatibility_date: '2025-12-01',
          compatibility_flags: ['nodejs_compat'],
          vars: { PUBLIC_VALUE: 'hello' },
        },
        sandbox: {
          binding: 'CODE',
          image: './Dockerfile.sandbox',
          instanceType: 'lite',
        },
      }),
    );
    const config = readConfig(tmpDir);
    expect(config.inference?.bindings).toEqual({ db: true, kv: false });
    expect(config.routing?.headers).toEqual({
      '/assets/*': ['Cache-Control: public, max-age=31536000, immutable'],
      '/*': ['X-Frame-Options: DENY'],
    });
    expect(config.inference?.appType).toBe('spa');
    expect(config.inference?.outputDir).toBe('dist');
    expect(config.worker).toEqual({
      compatibility_date: '2025-12-01',
      compatibility_flags: ['nodejs_compat'],
      vars: { PUBLIC_VALUE: 'hello' },
    });
    expect(config.sandbox).toEqual({
      binding: 'CODE',
      image: './Dockerfile.sandbox',
      instanceType: 'lite',
    });
    await cleanup();
  });

  it('throws on non-string worker vars', async () => {
    await setup(JSON.stringify({ worker: { vars: { PORT: 3000 } } }));
    expect(() => readConfig(tmpDir)).toThrow('"worker.vars.PORT"');
    await cleanup();
  });

  it('accepts empty object', async () => {
    await setup('{}');
    const config = readConfig(tmpDir);
    expect(config).toEqual({});
    await cleanup();
  });

  it('accepts top-level auth providers', async () => {
    await setup(JSON.stringify({ auth: { providers: ['email', 'github', 'discord'] } }));
    const config = readConfig(tmpDir);
    expect(config.auth?.providers).toEqual(['email', 'github', 'discord']);
    await cleanup();
  });

  it('accepts an empty top-level auth object', async () => {
    await setup(JSON.stringify({ auth: {} }));
    const config = readConfig(tmpDir);
    expect(config.auth).toEqual({});
    await cleanup();
  });

  it('ignores $schema field', async () => {
    await setup(JSON.stringify({ $schema: 'https://unpkg.com/void/schema.json' }));
    const config = readConfig(tmpDir);
    expect(config).toEqual({});
    await cleanup();
  });

  it('throws on invalid JSON', async () => {
    await setup('{not json}');
    expect(() => readConfig(tmpDir)).toThrow('Invalid JSON');
    await cleanup();
  });

  it('throws if root is not an object', async () => {
    await setup('"hello"');
    expect(() => readConfig(tmpDir)).toThrow('must be a JSON object');
    await cleanup();
  });

  it('rejects inference.auth arrays', async () => {
    await setup(JSON.stringify({ inference: { auth: ['github', 'twitter'] } }));
    expect(() => readConfig(tmpDir)).toThrow(
      '"inference.auth" in void.json is no longer supported',
    );
    await cleanup();
  });

  it('rejects unknown top-level auth providers', async () => {
    await setup(JSON.stringify({ auth: { providers: ['email', 'patreon'] } }));
    expect(() => readConfig(tmpDir)).toThrow('"auth.providers" value \'patreon\'');
    await cleanup();
  });

  it('rejects duplicate top-level auth providers', async () => {
    await setup(JSON.stringify({ auth: { providers: ['github', 'github'] } }));
    expect(() => readConfig(tmpDir)).toThrow(
      '"auth.providers" in void.json must not contain duplicates',
    );
    await cleanup();
  });

  it('throws on invalid bindings type', async () => {
    await setup(JSON.stringify({ inference: { bindings: 'db' } }));
    expect(() => readConfig(tmpDir)).toThrow('"inference.bindings"');
    await cleanup();
  });

  it('throws on unknown binding key', async () => {
    await setup(JSON.stringify({ inference: { bindings: { db: true, queue: true } } }));
    expect(() => readConfig(tmpDir)).toThrow("Unknown binding 'queue'");
    await cleanup();
  });

  it('accepts string binding names for db/kv/storage/ai', async () => {
    await setup(
      JSON.stringify({
        inference: {
          bindings: { db: 'MY_DB', kv: 'MY_KV', storage: 'MY_R2', ai: 'MY_AI' },
        },
      }),
    );
    const config = readConfig(tmpDir);
    expect(config.inference?.bindings?.db).toBe('MY_DB');
    expect(config.inference?.bindings?.kv).toBe('MY_KV');
    expect(config.inference?.bindings?.storage).toBe('MY_R2');
    expect(config.inference?.bindings?.ai).toBe('MY_AI');
    await cleanup();
  });

  it('throws on invalid ai binding value', async () => {
    await setup(JSON.stringify({ inference: { bindings: { ai: 42 } } }));
    expect(() => readConfig(tmpDir)).toThrow('must be a boolean or a string');
    await cleanup();
  });

  it('accepts sandbox boolean and object config', async () => {
    await setup(JSON.stringify({ sandbox: true }));
    expect(readConfig(tmpDir).sandbox).toBe(true);
    await cleanup();

    await setup(
      JSON.stringify({
        sandbox: {
          binding: 'CODE',
          className: 'CodeSandbox',
          containerName: 'code-sandbox',
          image: './Dockerfile.sandbox',
          imageBuildContext: '.',
          platformImage:
            'registry.cloudflare.com/account/code-sandbox@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          instanceType: 'standard-1',
        },
      }),
    );
    expect(readConfig(tmpDir).sandbox).toEqual({
      binding: 'CODE',
      className: 'CodeSandbox',
      containerName: 'code-sandbox',
      image: './Dockerfile.sandbox',
      imageBuildContext: '.',
      platformImage:
        'registry.cloudflare.com/account/code-sandbox@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      instanceType: 'standard-1',
    });
    await cleanup();
  });

  it('resolves each listed sandbox image like the default', () => {
    const digest = `@sha256:${'a'.repeat(64)}`;
    const python = `registry.cloudflare.com/account/python${digest}`;
    const config = resolveSandboxConfig(
      {
        sandbox: {
          image: './node.Dockerfile',
          images: {
            python: {
              image: './sandboxes/python.Dockerfile',
              imageBuildContext: '.',
              platformImage: python,
            },
            pinned: { image: python },
          },
        },
      },
      '/app',
    );
    expect(config.images).toEqual({
      python: {
        image: '/app/sandboxes/python.Dockerfile',
        imageBuildContext: '/app',
        platformImage: python,
      },
      pinned: { image: python, platformImage: python },
    });
    expect(sandboxContainerConfig(config).images).toEqual({
      default: { dockerfile: '/app/node.Dockerfile' },
      python: { dockerfile: '/app/sandboxes/python.Dockerfile', build_context: '/app' },
      pinned: { image: python },
    });
    expect(() =>
      resolveSandboxConfig({ sandbox: { images: { python: { image: 'python:3' } } } }, '/app'),
    ).toThrow('sandbox.images.python.image must be a Dockerfile');
    // An app that lists none gets the container it had.
    expect(sandboxContainerConfig(resolveSandboxConfig({ sandbox: true }, '/app')).images).toEqual({
      default: { dockerfile: expect.stringMatching(/sandbox\.Dockerfile$/) },
    });
  });

  it.each([
    [
      { default: { image: './a' } },
      "can't list an image named default. The default image is sandbox.image.",
    ],
    [{ Python: { image: './a' } }, 'has the name "Python". A name starts with a lowercase letter'],
    [{ ['p'.repeat(33)]: { image: './a' } }, 'up to 32 lowercase letters, digits and hyphens.'],
    [{ python: {} }, '"sandbox.images.python.image" in void.json is required.'],
    [{ python: { image: '' } }, '"sandbox.images.python.image" in void.json is required.'],
    [{ python: './a' }, '"sandbox.images.python" in void.json must be an object with an image.'],
    [{ python: { image: 1 } }, '"sandbox.images.python.image" in void.json must be a string.'],
    [
      { python: { image: './a', instanceType: 'lite' } },
      "Unknown key 'sandbox.images.python.instanceType'",
    ],
    [[], '"sandbox.images" in void.json must be an object.'],
  ])('refuses the sandbox images %j', async (images, message) => {
    await setup(JSON.stringify({ sandbox: { images } }));
    expect(() => readConfig(tmpDir)).toThrow(message);
    await cleanup();
  });

  it('takes a sandbox image whose platformImage is not set, as from the environment', () => {
    const resolved = (python: object) =>
      resolveSandboxConfig(validateConfig({ sandbox: { images: { python } } }), '/app').images;
    expect(resolved({ image: './python.Dockerfile', platformImage: undefined })).toEqual(
      resolved({ image: './python.Dockerfile' }),
    );
  });

  it('takes up to 10 sandbox images with the default', async () => {
    const images = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`image-${i}`, { image: './a' }]));
    await setup(JSON.stringify({ sandbox: { images: images(9) } }));
    expect(readConfig(tmpDir).sandbox).toEqual({ images: images(9) });
    await cleanup();
    await setup(JSON.stringify({ sandbox: { images: images(10) } }));
    expect(() => readConfig(tmpDir)).toThrow(
      '"sandbox.images" in void.json lists 11 images with the default. An app can have up to 10.',
    );
    await cleanup();
  });

  it('preserves registry sandbox images when resolving config', () => {
    const config = resolveSandboxConfig(
      {
        sandbox: {
          image:
            'registry.cloudflare.com/account/code-sandbox@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        },
      },
      tmpDir,
    );

    expect(config.image).toBe(
      'registry.cloudflare.com/account/code-sandbox@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    );
    expect(config.platformImage).toBe(
      'registry.cloudflare.com/account/code-sandbox@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    );
  });

  it('rejects external registries and mutable tags for Sandbox scheduling', () => {
    expect(() =>
      resolveSandboxConfig({ sandbox: { image: 'docker.io/cloudflare/sandbox:1.0.0' } }, tmpDir),
    ).toThrow('digest-pinned');
    expect(() =>
      resolveSandboxConfig(
        { sandbox: { platformImage: 'registry.cloudflare.com/account/sandbox:latest' } },
        tmpDir,
      ),
    ).toThrow('digest-pinned');
  });

  it('uses a packaged native Dockerfile and the managed Node image by default', async () => {
    const config = resolveSandboxConfig({ sandbox: true }, tmpDir);

    expect(config.image).toMatch(/sandbox\.Dockerfile$/);
    // Docker reads this path during `vp dev` and native deploys, so it must name the file the
    // package publishes at its root.
    expect(await readFile(config.image, 'utf8')).toBe(
      await readFile(join(import.meta.dirname, '..', '..', 'sandbox.Dockerfile'), 'utf8'),
    );
    expect(config.platformImage).toBe('cloudflare/debian-trixie');
  });

  it('reads sandbox basic instanceType', async () => {
    await setup(
      JSON.stringify({
        sandbox: {
          image: './Dockerfile.sandbox',
          instanceType: 'basic',
        },
      }),
    );
    expect(readConfig(tmpDir).sandbox).toEqual({
      image: './Dockerfile.sandbox',
      instanceType: 'basic',
    });
    await cleanup();
  });

  it('accepts a sandbox size in numbers, down to the smallest', async () => {
    const instanceType = { vcpu: 0.0625, memoryMib: 256, diskMb: 2000 };
    await setup(JSON.stringify({ sandbox: { instanceType } }));
    expect(readConfig(tmpDir).sandbox).toEqual({ instanceType });
    await cleanup();
  });

  it("warns about a sandbox size only over Cloudflare's usual maximum", () => {
    const max = { vcpu: 8, memoryMib: 24_576, diskMb: 40_000 };
    const warning = (instanceType: SandboxInstanceType) =>
      largeSandboxWarning({ sandbox: { instanceType } });
    expect(warning(max)).toBeUndefined();
    expect(largeSandboxWarning({ sandbox: true })).toBeUndefined();
    expect(warning({ ...max, diskMb: 40_001 })).toBe(
      'sandbox.instanceType in void.config.ts is 8 vCPU, 24 GiB, 40001 MB. Cloudflare allows up to 8 vCPU, 24 GiB, 40 GB unless it raised the limit for your account.',
    );
    expect(warning({ ...max, vcpu: 8.5 })).toBeDefined();
    expect(warning({ ...max, memoryMib: 24_577 })).toBeDefined();
  });

  it('throws on invalid sandbox config', async () => {
    await setup(JSON.stringify({ sandbox: { instanceType: 'huge' } }));
    expect(() => readConfig(tmpDir)).toThrow(
      '"sandbox.instanceType" in void.json must be lite, basic, standard-1, standard-2, standard-3, standard-4, or { vcpu, memoryMib, diskMb } with at least 0.0625 vCPU, 256 MiB and 2000 MB, in whole MiB and MB.',
    );
    await cleanup();

    for (const instanceType of [
      { vcpu: 1, memoryMib: 1024 },
      { vcpu: 0.06, memoryMib: 256, diskMb: 2000 },
      { vcpu: 1, memoryMib: 255, diskMb: 2000 },
      { vcpu: 1, memoryMib: 256, diskMb: 1999 },
      { vcpu: 1, memoryMib: 256.5, diskMb: 2000 },
    ]) {
      await setup(JSON.stringify({ sandbox: { instanceType } }));
      expect(() => readConfig(tmpDir)).toThrow('"sandbox.instanceType"');
      await cleanup();
    }

    await setup(JSON.stringify({ sandbox: { maxInstances: 0 } }));
    expect(() => readConfig(tmpDir)).toThrow('sandbox.maxInstances');
    await cleanup();
  });

  it('throws on invalid appType', async () => {
    await setup(JSON.stringify({ inference: { appType: 'serverless' } }));
    expect(() => readConfig(tmpDir)).toThrow('must be one of: spa, static, void');
    await cleanup();
  });

  it('throws on non-string outputDir', async () => {
    await setup(JSON.stringify({ inference: { outputDir: 42 } }));
    expect(() => readConfig(tmpDir)).toThrow('must be a string');
    await cleanup();
  });

  it('throws on header pattern not starting with /', async () => {
    await setup(
      JSON.stringify({
        routing: { headers: { 'assets/*': ['Cache-Control: no-cache'] } },
      }),
    );
    expect(() => readConfig(tmpDir)).toThrow('must start with "/"');
    await cleanup();
  });

  it('throws on non-array header values', async () => {
    await setup(JSON.stringify({ routing: { headers: { '/*': 'X-Frame-Options: DENY' } } }));
    expect(() => readConfig(tmpDir)).toThrow('must be an array of strings');
    await cleanup();
  });

  it('throws on invalid worker type', async () => {
    await setup(JSON.stringify({ worker: 'yes' }));
    expect(() => readConfig(tmpDir)).toThrow('"worker"');
    await cleanup();
  });

  it('throws on invalid compatibility_date format', async () => {
    await setup(JSON.stringify({ worker: { compatibility_date: 'not-a-date' } }));
    expect(() => readConfig(tmpDir)).toThrow('YYYY-MM-DD format');
    await cleanup();
  });

  it('accepts valid worker.limits.cpu_ms', async () => {
    await setup(JSON.stringify({ worker: { limits: { cpu_ms: 50 } } }));
    const config = readConfig(tmpDir);
    expect(config.worker?.limits).toEqual({ cpu_ms: 50 });
    await cleanup();
  });

  it('accepts worker.limits.cpu_ms boundary values (1 and 300000)', async () => {
    await setup(JSON.stringify({ worker: { limits: { cpu_ms: 1 } } }));
    expect(readConfig(tmpDir).worker?.limits?.cpu_ms).toBe(1);
    await setup(JSON.stringify({ worker: { limits: { cpu_ms: 300_000 } } }));
    expect(readConfig(tmpDir).worker?.limits?.cpu_ms).toBe(300_000);
    await cleanup();
  });

  it('throws on non-object worker.limits', async () => {
    await setup(JSON.stringify({ worker: { limits: 50 } }));
    expect(() => readConfig(tmpDir)).toThrow('"worker.limits" in void.json must be an object');
    await cleanup();
  });

  it('throws on unknown key inside worker.limits', async () => {
    await setup(JSON.stringify({ worker: { limits: { cpuMs: 50 } } }));
    expect(() => readConfig(tmpDir)).toThrow("Unknown key 'worker.limits.cpuMs'");
    await cleanup();
  });

  it.each([0, -5, 50.5, 300_001])('throws on invalid worker.limits.cpu_ms: %s', async (cpuMs) => {
    await setup(JSON.stringify({ worker: { limits: { cpu_ms: cpuMs } } }));
    expect(() => readConfig(tmpDir)).toThrow('"worker.limits.cpu_ms"');
    await cleanup();
  });

  it('accepts routing.revalidate as a number', async () => {
    await setup(JSON.stringify({ routing: { revalidate: 60 } }));
    const config = readConfig(tmpDir);
    expect(config.routing?.revalidate).toBe(60);
    await cleanup();
  });

  it('accepts routing.revalidate as zero', async () => {
    await setup(JSON.stringify({ routing: { revalidate: 0 } }));
    const config = readConfig(tmpDir);
    expect(config.routing?.revalidate).toBe(0);
    await cleanup();
  });

  it('accepts routing.revalidate as a path map', async () => {
    await setup(
      JSON.stringify({
        routing: { revalidate: { '/': 60, '/docs/*': 31_536_000, '*': 30 } },
      }),
    );
    const config = readConfig(tmpDir);
    expect(config.routing?.revalidate).toEqual({ '/': 60, '/docs/*': 31_536_000, '*': 30 });
    await cleanup();
  });

  it('throws on negative routing.revalidate number', async () => {
    await setup(JSON.stringify({ routing: { revalidate: -1 } }));
    expect(() => readConfig(tmpDir)).toThrow('"routing.revalidate"');
    await cleanup();
  });

  it('throws on string routing.revalidate', async () => {
    await setup(JSON.stringify({ routing: { revalidate: '60' } }));
    expect(() => readConfig(tmpDir)).toThrow('"routing.revalidate"');
    await cleanup();
  });

  it('throws on non-numeric routing.revalidate path map value', async () => {
    await setup(JSON.stringify({ routing: { revalidate: { '/': '60' } } }));
    expect(() => readConfig(tmpDir)).toThrow('"routing.revalidate"');
    await cleanup();
  });

  it('throws on negative routing.revalidate path map value', async () => {
    await setup(JSON.stringify({ routing: { revalidate: { '/': -10 } } }));
    expect(() => readConfig(tmpDir)).toThrow('"routing.revalidate"');
    await cleanup();
  });

  it('throws on routing.revalidate path map key not starting with / or *', async () => {
    await setup(JSON.stringify({ routing: { revalidate: { docs: 60 } } }));
    expect(() => readConfig(tmpDir)).toThrow('"routing.revalidate"');
    await cleanup();
  });

  // `routing.notFound` is written straight into `assets.not_found_handling`, so a typo
  // must fail here instead of when Cloudflare rejects the deployed config.
  it.each(['404-page', 'single-page-application', 'none'])(
    'accepts routing.notFound: %j',
    async (notFound) => {
      await setup(JSON.stringify({ routing: { notFound } }));
      expect(readConfig(tmpDir).routing?.notFound).toBe(notFound);
      await cleanup();
    },
  );

  it('leaves routing.notFound undefined when omitted', async () => {
    await setup(JSON.stringify({ routing: { revalidate: 60 } }));
    expect(readConfig(tmpDir).routing?.notFound).toBeUndefined();
    await cleanup();
  });

  it('throws on an unknown routing.notFound value', async () => {
    await setup(JSON.stringify({ routing: { notFound: '404' } }));
    expect(() => readConfig(tmpDir)).toThrow('"routing.notFound"');
    await cleanup();
  });

  it('throws on a non-string routing.notFound', async () => {
    await setup(JSON.stringify({ routing: { notFound: true } }));
    expect(() => readConfig(tmpDir)).toThrow('"routing.notFound"');
    await cleanup();
  });

  it('throws on invalid routing type', async () => {
    await setup(JSON.stringify({ routing: 'invalid' }));
    expect(() => readConfig(tmpDir)).toThrow('"routing" in void.json must be an object');
    await cleanup();
  });

  it('accepts empty routing object', async () => {
    await setup(JSON.stringify({ routing: {} }));
    const config = readConfig(tmpDir);
    expect(config.routing).toEqual({});
    await cleanup();
  });

  it('accepts build command string', async () => {
    await setup(JSON.stringify({ inference: { build: 'nuxt build' } }));
    const config = readConfig(tmpDir);
    expect(config.inference?.build).toBe('nuxt build');
    await cleanup();
  });

  it('throws on non-string build', async () => {
    await setup(JSON.stringify({ inference: { build: true } }));
    expect(() => readConfig(tmpDir)).toThrow('"inference.build" in void.json must be a string');
    await cleanup();
  });

  it('accepts routing.prerender paths', async () => {
    await setup(JSON.stringify({ routing: { prerender: ['/', '/about', '/docs/intro'] } }));
    const config = readConfig(tmpDir);
    expect(config.routing?.prerender).toEqual(['/', '/about', '/docs/intro']);
    await cleanup();
  });

  it('throws on non-array routing.prerender', async () => {
    await setup(JSON.stringify({ routing: { prerender: '/about' } }));
    expect(() => readConfig(tmpDir)).toThrow('"routing.prerender" in void.json must be an array');
    await cleanup();
  });

  it('throws on routing.prerender path not starting with /', async () => {
    await setup(JSON.stringify({ routing: { prerender: ['about'] } }));
    expect(() => readConfig(tmpDir)).toThrow('must start with "/"');
    await cleanup();
  });

  it('accepts scanDirs as array of strings', async () => {
    await setup(JSON.stringify({ inference: { scanDirs: ['src', 'lib', 'server'] } }));
    const config = readConfig(tmpDir);
    expect(config.inference?.scanDirs).toEqual(['src', 'lib', 'server']);
    await cleanup();
  });

  it('throws on non-array scanDirs', async () => {
    await setup(JSON.stringify({ inference: { scanDirs: 'src' } }));
    expect(() => readConfig(tmpDir)).toThrow('"inference.scanDirs" in void.json must be an array');
    await cleanup();
  });

  it('throws on absolute path in scanDirs', async () => {
    await setup(JSON.stringify({ inference: { scanDirs: ['/etc/passwd'] } }));
    expect(() => readConfig(tmpDir)).toThrow('must be a relative directory');
    await cleanup();
  });

  it('throws on parent traversal in scanDirs', async () => {
    await setup(JSON.stringify({ inference: { scanDirs: ['../secrets'] } }));
    expect(() => readConfig(tmpDir)).toThrow('must be a relative directory');
    await cleanup();
  });
});

describe('inference.framework', () => {
  it('accepts solid-start', () => {
    expect(validateConfig({ inference: { framework: 'solid-start' } })).toMatchObject({
      inference: { framework: 'solid-start' },
    });
    expect(
      validateConfig({ inference: { framework: 'solid-start', appType: 'framework' } }),
    ).toMatchObject({ inference: { framework: 'solid-start' } });
  });

  it.each(['solid', 'tanstack-start', 1])('rejects %s', (framework) => {
    expect(() => validateConfig({ inference: { framework } })).toThrow('must be "solid-start".');
  });

  it.each(['spa', 'static', 'void'])('rejects it with appType %s', (appType) => {
    expect(() => validateConfig({ inference: { framework: 'solid-start', appType } })).toThrow(
      'needs "inference.appType" to be "framework" or unset',
    );
  });
});

describe('top-level ai config validation', () => {
  it('accepts an ai.gateway string', async () => {
    await setup(JSON.stringify({ ai: { gateway: 'my-gateway' } }));
    const config = readConfig(tmpDir);
    expect(config.ai?.gateway).toBe('my-gateway');
    await cleanup();
  });

  it('accepts an empty top-level ai object', async () => {
    await setup(JSON.stringify({ ai: {} }));
    const config = readConfig(tmpDir);
    expect(config.ai).toEqual({});
    await cleanup();
  });

  it('throws when ai is not an object (string)', async () => {
    await setup(JSON.stringify({ ai: 'my-gateway' }));
    expect(() => readConfig(tmpDir)).toThrow('"ai" in void.json must be an object');
    await cleanup();
  });

  it('throws when ai is an array', async () => {
    await setup(JSON.stringify({ ai: ['my-gateway'] }));
    expect(() => readConfig(tmpDir)).toThrow('"ai" in void.json must be an object');
    await cleanup();
  });

  it('throws when ai.gateway is not a string', async () => {
    await setup(JSON.stringify({ ai: { gateway: 123 } }));
    expect(() => readConfig(tmpDir)).toThrow(
      '"ai.gateway" in void.json must be a non-empty string',
    );
    await cleanup();
  });

  it('throws when ai.gateway is an empty string', async () => {
    await setup(JSON.stringify({ ai: { gateway: '' } }));
    expect(() => readConfig(tmpDir)).toThrow(
      '"ai.gateway" in void.json must be a non-empty string',
    );
    await cleanup();
  });

  it('rejects an unknown ai.* key', async () => {
    await setup(JSON.stringify({ ai: { gateway: 'gw', provider: 'openai' } }));
    expect(() => readConfig(tmpDir)).toThrow("Unknown key 'ai.provider'");
    await cleanup();
  });

  it('allows ai.gateway and inference.bindings.ai to coexist', async () => {
    await setup(
      JSON.stringify({
        ai: { gateway: 'my-gw' },
        inference: { bindings: { ai: true } },
      }),
    );
    const config = readConfig(tmpDir);
    expect(config.ai?.gateway).toBe('my-gw');
    expect(config.inference?.bindings?.ai).toBe(true);
    await cleanup();
  });
});

describe('readConfig migration errors', () => {
  it('throws when auth is not an object', async () => {
    await setup(JSON.stringify({ auth: ['github'] }));
    expect(() => readConfig(tmpDir)).toThrow('"auth" in void.json must be an object');
    await cleanup();
  });

  it.each([
    ['bindings', { db: true }, '"bindings" has moved to "inference.bindings"'],
    ['headers', { '/*': ['X-Frame-Options: DENY'] }, '"headers" has moved to "routing.headers"'],
    ['redirects', { '/old': '/new' }, '"redirects" has moved to "routing.redirects"'],
    ['cache', { revalidate: 60 }, '"cache" has been replaced by "routing"'],
    ['wrangler', { compatibility_date: '2025-12-01' }, '"wrangler" has been renamed to "worker"'],
    ['mode', 'spa', '"mode" has been renamed to "inference.appType"'],
    ['build', 'nuxt build', '"build" has moved to "inference.build"'],
    ['scanDirs', ['src'], '"scanDirs" has moved to "inference.scanDirs"'],
    ['appType', 'spa', '"appType" has moved to "inference.appType"'],
    ['outputDir', 'dist', '"outputDir" has moved to "inference.outputDir"'],
    ['revalidate', 60, '"revalidate" has moved to "routing.revalidate"'],
  ])('throws a migration error for the old %s key', async (key, value, message) => {
    await setup(JSON.stringify({ [key]: value }));
    expect(() => readConfig(tmpDir)).toThrow(message);
    await cleanup();
  });
});

describe('readConfig target', () => {
  it('accepts valid target values', async () => {
    for (const target of ['cloudflare', 'node', 'bun', 'deno', 'workerd']) {
      await setup(JSON.stringify({ target }));
      const config = readConfig(tmpDir);
      expect(config.target).toBe(target);
      await cleanup();
    }
  });

  it('rejects invalid target value', async () => {
    await setup(JSON.stringify({ target: 'lambda' }));
    expect(() => readConfig(tmpDir)).toThrow(
      '"target" in void.json must be one of: cloudflare, node, bun, deno, workerd.',
    );
    await cleanup();
  });

  it('isNodeTarget recognizes node, bun and deno', () => {
    expect(isNodeTarget('node')).toBe(true);
    expect(isNodeTarget('bun')).toBe(true);
    expect(isNodeTarget('deno')).toBe(true);
    expect(isNodeTarget(undefined)).toBe(false);
    expect(isNodeTarget('cloudflare')).toBe(false);
    // workerd runs the Worker of the Cloudflare build.
    expect(isNodeTarget('workerd')).toBe(false);
  });
});

describe('readConfig redirects', () => {
  it('accepts redirects with string destinations', async () => {
    await setup(JSON.stringify({ routing: { redirects: { '/old': '/new' } } }));
    const config = readConfig(tmpDir);
    expect(config.routing?.redirects).toEqual({ '/old': '/new' });
    await cleanup();
  });

  it('accepts redirects with object destinations', async () => {
    await setup(
      JSON.stringify({ routing: { redirects: { '/old': { to: '/new', status: 301 } } } }),
    );
    const config = readConfig(tmpDir);
    expect(config.routing?.redirects).toEqual({ '/old': { to: '/new', status: 301 } });
    await cleanup();
  });

  it('accepts mixed string and object destinations', async () => {
    await setup(
      JSON.stringify({
        routing: {
          redirects: {
            '/a': '/b',
            '/c': { to: '/d', status: 308 },
          },
        },
      }),
    );
    const config = readConfig(tmpDir);
    expect(config.routing?.redirects).toEqual({
      '/a': '/b',
      '/c': { to: '/d', status: 308 },
    });
    await cleanup();
  });

  it('throws on redirect source not starting with /', async () => {
    await setup(JSON.stringify({ routing: { redirects: { old: '/new' } } }));
    expect(() => readConfig(tmpDir)).toThrow('must start with "/"');
    await cleanup();
  });

  it('throws on invalid redirects type', async () => {
    await setup(JSON.stringify({ routing: { redirects: ['/old', '/new'] } }));
    expect(() => readConfig(tmpDir)).toThrow('"routing.redirects" in void.json must be an object');
    await cleanup();
  });

  it('throws on invalid destination type', async () => {
    await setup(JSON.stringify({ routing: { redirects: { '/old': 42 } } }));
    expect(() => readConfig(tmpDir)).toThrow('must be a string or an object');
    await cleanup();
  });

  it("throws on missing 'to' in object destination", async () => {
    await setup(JSON.stringify({ routing: { redirects: { '/old': { status: 301 } } } }));
    expect(() => readConfig(tmpDir)).toThrow('must have a "to" string');
    await cleanup();
  });

  it('throws on invalid status code', async () => {
    await setup(
      JSON.stringify({ routing: { redirects: { '/old': { to: '/new', status: 200 } } } }),
    );
    expect(() => readConfig(tmpDir)).toThrow('must be 301, 302, 303, 307, or 308');
    await cleanup();
  });

  it('accepts status 303', async () => {
    await setup(
      JSON.stringify({ routing: { redirects: { '/old': { to: '/new', status: 303 } } } }),
    );
    const config = readConfig(tmpDir);
    expect(config.routing?.redirects).toEqual({ '/old': { to: '/new', status: 303 } });
    await cleanup();
  });

  it('schema.json redirect status enum matches VALID_REDIRECT_STATUSES', async () => {
    const schema = JSON.parse(
      await readFile(join(import.meta.dirname, '../../schema.json'), 'utf8'),
    );
    const schemaEnum: Array<number> =
      schema.properties.routing.properties.redirects.patternProperties['^(/|https://)'].oneOf[1]
        .properties.status.enum;
    expect(new Set(schemaEnum)).toEqual(VALID_REDIRECT_STATUSES);
  });

  it('schema.json revalidate key pattern matches runtime validation', async () => {
    const schema = JSON.parse(
      await readFile(join(import.meta.dirname, '../../schema.json'), 'utf8'),
    );
    const forms = schema.properties.routing.properties.revalidate.oneOf as Array<{
      type?: string;
      patternProperties?: Record<string, unknown>;
    }>;
    const objectForm = forms.find((form) => form.type === 'object')!;
    const keyPattern = new RegExp(Object.keys(objectForm.patternProperties!)[0]);

    for (const key of ['*', '/x', '/docs/*']) {
      expect(keyPattern.test(key)).toBe(true);
    }
    for (const key of ['*foo', '**', '*/', 'foo']) {
      expect(keyPattern.test(key)).toBe(false);
    }
  });

  it('schema.json sourceDir pattern matches runtime validation', async () => {
    const schema = JSON.parse(
      await readFile(join(import.meta.dirname, '../../schema.json'), 'utf8'),
    );
    const sourceDirPattern = new RegExp(schema.properties.sourceDir.pattern);

    for (const value of ['src', 'app/server', './src', 's']) {
      expect(sourceDirPattern.test(value)).toBe(true);
    }

    for (const value of [
      '',
      ' src',
      'src ',
      '/',
      '.',
      './',
      '..',
      '../src',
      'src/../app',
      'src/..',
    ]) {
      expect(sourceDirPattern.test(value)).toBe(false);
    }
  });

  it('schema.json rewrite/fallback dest pattern rejects protocol-relative "//"', async () => {
    const schema = JSON.parse(
      await readFile(join(import.meta.dirname, '../../schema.json'), 'utf8'),
    );
    for (const field of ['rewrites', 'fallbacks']) {
      const destPattern = new RegExp(
        schema.properties.routing.properties[field].patternProperties['^(/|https://)'].pattern,
      );
      for (const dest of ['/en/docs', '/', '/index.html']) {
        expect(destPattern.test(dest)).toBe(true);
      }
      for (const dest of ['//evil.com/x', '//', '///x', '/x?a=1', 'en/docs']) {
        expect(destPattern.test(dest)).toBe(false);
      }
    }
  });

  it('schema.json worker.limits.cpu_ms bounds match runtime validation', async () => {
    const schema = JSON.parse(
      await readFile(join(import.meta.dirname, '../../schema.json'), 'utf8'),
    );
    const limits = schema.properties.worker.properties.limits;
    expect(limits.type).toBe('object');
    expect(limits.additionalProperties).toBe(false);
    expect(Object.keys(limits.properties)).toEqual(['cpu_ms']);
    expect(limits.properties.cpu_ms.type).toBe('integer');
    expect(limits.properties.cpu_ms.minimum).toBe(1);
    expect(limits.properties.cpu_ms.maximum).toBe(300_000);
  });

  it('publishes schema.json as a package file and subpath export', async () => {
    const packageJson = JSON.parse(
      await readFile(join(import.meta.dirname, '../../package.json'), 'utf8'),
    );

    expect(packageJson.files).toContain('schema.json');
    expect(packageJson.exports['./schema.json']).toBe('./schema.json');
  });
});

describe('routing.rewrites and routing.fallbacks validation', () => {
  it('accepts static rewrites without wildcards', async () => {
    await setup(JSON.stringify({ routing: { rewrites: { '/docs': '/en/docs' } } }));
    const config = readConfig(tmpDir);
    expect(config.routing?.rewrites).toEqual({ '/docs': '/en/docs' });
    await cleanup();
  });

  it('accepts valid fallbacks', async () => {
    await setup(JSON.stringify({ routing: { fallbacks: { '/*': '/index.html' } } }));
    const config = readConfig(tmpDir);
    expect(config.routing?.fallbacks).toEqual({ '/*': '/index.html' });
    await cleanup();
  });

  describe.each(['rewrites', 'fallbacks'])('routing.%s', (field) => {
    it.each<[unknown, string]>([
      [['/old', '/new'], `"routing.${field}" in void.json must be an object`],
      [{ docs: '/en/docs' }, 'must start with "/"'],
      [{ '/docs': 42 }, 'must be a string'],
      [{ '/docs': 'en/docs' }, 'must start with "/"'],
      [{ '/docs': '/en/docs?lang=en' }, 'must not contain "?"'],
      [{ '/docs': '//evil.com/x' }, 'must not start with "//"'],
    ])('rejects %j', async (rules, message) => {
      await setup(JSON.stringify({ routing: { [field]: rules } }));
      expect(() => readConfig(tmpDir)).toThrow(message);
      await cleanup();
    });
  });
});

describe('routing.redirects protocol-relative guard', () => {
  // Redirects legitimately support external destinations ("https://..."), so
  // the guard only applies when the destination is an internal path ("/..").
  it('throws on string destination starting with "//"', async () => {
    await setup(JSON.stringify({ routing: { redirects: { '/old': '//evil.com/new' } } }));
    expect(() => readConfig(tmpDir)).toThrow('must not start with "//"');
    await cleanup();
  });

  it('throws on object destination with `to` starting with "//"', async () => {
    await setup(
      JSON.stringify({
        routing: { redirects: { '/old': { to: '//evil.com/new', status: 301 } } },
      }),
    );
    expect(() => readConfig(tmpDir)).toThrow('must not start with "//"');
    await cleanup();
  });

  it('still accepts explicit "https://" external destinations', async () => {
    await setup(
      JSON.stringify({
        routing: { redirects: { '/old': 'https://example.com/new' } },
      }),
    );
    const config = readConfig(tmpDir);
    expect(config.routing?.redirects).toEqual({ '/old': 'https://example.com/new' });
    await cleanup();
  });
});

describe('routing rules: host-prefixed sources', () => {
  it('accepts a redirect with https:// prefixed source and emits host on rule', async () => {
    await setup(
      JSON.stringify({
        routing: { redirects: { 'https://www.foo.com/*': 'https://foo.com/:splat' } },
      }),
    );
    const config = readConfig(tmpDir);
    const rules = convertRedirectsConfig(config.routing?.redirects);
    expect(rules).toEqual([
      {
        source: '/*',
        destination: 'https://foo.com/:splat',
        status: 302,
        host: 'www.foo.com',
        origin: 'void.config.ts#routing.redirects',
      },
    ]);
    await cleanup();
  });

  it('lowercases mixed-case host on redirect source', async () => {
    await setup(
      JSON.stringify({ routing: { redirects: { 'https://WWW.FOO.COM/about': '/new' } } }),
    );
    const config = readConfig(tmpDir);
    const rules = convertRedirectsConfig(config.routing?.redirects);
    expect(rules?.[0].host).toBe('www.foo.com');
    expect(rules?.[0].source).toBe('/about');
    await cleanup();
  });

  it('accepts a rewrite with https:// prefixed source', async () => {
    await setup(
      JSON.stringify({ routing: { rewrites: { 'https://app.foo.com/api/*': '/api/:splat' } } }),
    );
    const config = readConfig(tmpDir);
    const rules = convertRewritesConfig(config.routing?.rewrites);
    expect(rules?.[0]).toMatchObject({
      source: '/api/*',
      destination: '/api/:splat',
      status: 200,
      force: true,
      host: 'app.foo.com',
    });
    await cleanup();
  });

  it('accepts a fallback with https:// prefixed source', async () => {
    await setup(
      JSON.stringify({ routing: { fallbacks: { 'https://app.foo.com/*': '/index.html' } } }),
    );
    const config = readConfig(tmpDir);
    const rules = convertFallbacksConfig(config.routing?.fallbacks);
    expect(rules?.[0]).toMatchObject({
      source: '/*',
      destination: '/index.html',
      status: 200,
      force: false,
      host: 'app.foo.com',
    });
    await cleanup();
  });

  it('omits host when source is path-only', async () => {
    await setup(JSON.stringify({ routing: { redirects: { '/old': '/new' } } }));
    const config = readConfig(tmpDir);
    const rules = convertRedirectsConfig(config.routing?.redirects);
    expect(rules?.[0]).not.toHaveProperty('host');
    await cleanup();
  });

  it('rejects http:// source on redirect', async () => {
    await setup(JSON.stringify({ routing: { redirects: { 'http://www.foo.com/*': '/x' } } }));
    expect(() => readConfig(tmpDir)).toThrow(/http:\/\//);
    await cleanup();
  });

  it('rejects protocol-relative // source on redirect', async () => {
    await setup(JSON.stringify({ routing: { redirects: { '//www.foo.com/*': '/x' } } }));
    expect(() => readConfig(tmpDir)).toThrow(/protocol-relative/);
    await cleanup();
  });

  it('rejects non-literal host (wildcard)', async () => {
    await setup(JSON.stringify({ routing: { redirects: { 'https://*.foo.com/*': '/x' } } }));
    expect(() => readConfig(tmpDir)).toThrow(/literal hostname/);
    await cleanup();
  });

  it('rejects host with port', async () => {
    await setup(JSON.stringify({ routing: { redirects: { 'https://www.foo.com:8080/*': '/x' } } }));
    expect(() => readConfig(tmpDir)).toThrow(/literal hostname/);
    await cleanup();
  });

  it('rejects host with userinfo', async () => {
    await setup(JSON.stringify({ routing: { redirects: { 'https://user@www.foo.com/*': '/x' } } }));
    expect(() => readConfig(tmpDir)).toThrow(/literal hostname/);
    await cleanup();
  });

  it('treats https://host (no path) as https://host/', async () => {
    await setup(JSON.stringify({ routing: { redirects: { 'https://www.foo.com': '/x' } } }));
    const config = readConfig(tmpDir);
    const rules = convertRedirectsConfig(config.routing?.redirects);
    expect(rules?.[0]).toMatchObject({ source: '/', host: 'www.foo.com' });
    await cleanup();
  });
});

describe('duplicate "*" wildcards in rule sources', () => {
  // Dispatch compiles each `*` into a `(?<splat>...)` capture group, so two
  // in one source makes `new RegExp()` throw on duplicate group name at
  // startup. Catch these at config-read time with a clear message.
  it.each<[string, Record<string, unknown>]>([
    ['redirect source', { redirects: { '/a/*/b/*': '/dest' } }],
    ['rewrite source', { rewrites: { '/*/docs/*': '/dest' } }],
    ['fallback source', { fallbacks: { '/*/*': '/index.html' } }],
    ['header pattern', { headers: { '/assets/*/img/*': ['Cache-Control: no-cache'] } }],
    ['revalidateQueryAllowlist pattern', { revalidateQueryAllowlist: { '/a/*/b/*': ['q'] } }],
  ])('rejects a %s with two "*"', async (_kind, routing) => {
    await setup(JSON.stringify({ routing }));
    expect(() => readConfig(tmpDir)).toThrow('must contain at most one "*" wildcard');
    await cleanup();
  });

  it('accepts a source with exactly one "*"', async () => {
    await setup(JSON.stringify({ routing: { rewrites: { '/docs/*': '/en/docs/:splat' } } }));
    const config = readConfig(tmpDir);
    expect(config.routing?.rewrites).toEqual({ '/docs/*': '/en/docs/:splat' });
    await cleanup();
  });

  // `countSplats` only counts anonymous `*` wildcards. The `*` that terminates
  // a `:name*` multi-segment named capture compiles to `(?<name>.*)` (distinct
  // group name from the legacy `(?<splat>.*)`), so it doesn't trigger the
  // duplicate-group-name `RegExp` failure that `assertSingleSplat` guards.
  describe('countSplats', () => {
    it('returns 0 for a path with no wildcards', () => {
      expect(countSplats('/foo')).toBe(0);
    });

    it('counts a bare trailing splat', () => {
      expect(countSplats('/foo/*')).toBe(1);
    });

    it('counts multiple anonymous splats', () => {
      expect(countSplats('/foo/*/bar/*')).toBe(2);
    });

    it('does not count the "*" inside a named multi-segment capture', () => {
      expect(countSplats('/users/:id*/files/*')).toBe(1);
    });

    it('returns 0 when both "*"s are tails of named captures', () => {
      expect(countSplats('/users/:id*/files/:rest*')).toBe(0);
    });

    it('counts a single bare splat alongside a single-segment named param', () => {
      expect(countSplats('/users/:id/files/*')).toBe(1);
    });
  });

  it('accepts a rewrite combining ":name*" and "*"', async () => {
    // `:id*` → `(?<id>.*)` and `*` → `(?<splat>.*)` are distinct named groups.
    // The validator must not reject this pattern as a duplicate-splat pattern.
    await setup(
      JSON.stringify({
        routing: { rewrites: { '/users/:id*/files/*': '/v2/:id/files/:splat' } },
      }),
    );
    const config = readConfig(tmpDir);
    expect(config.routing?.rewrites).toEqual({
      '/users/:id*/files/*': '/v2/:id/files/:splat',
    });
    await cleanup();
  });

  it('rejects a redirect with two ":name" tokens sharing an identifier', async () => {
    // `/:id/:id` would compile to `(?<id>...)/(?<id>...)`, which throws
    // `SyntaxError: Duplicate capture group name` at request time. The
    // validator must reject this at config-read time.
    await setup(JSON.stringify({ routing: { redirects: { '/:id/:id': '/x' } } }));
    expect(() => readConfig(tmpDir)).toThrow(/duplicate capture group name/);
    await cleanup();
  });

  it('rejects a rewrite with ":splat" colliding with a bare "*"', async () => {
    // The bare `*` emits `(?<splat>.*)`; an explicit `:splat` token also
    // emits a `<splat>` group. Both compile to a duplicate group name.
    await setup(JSON.stringify({ routing: { rewrites: { '/:splat/*': '/x' } } }));
    expect(() => readConfig(tmpDir)).toThrow(/duplicate capture group name/);
    await cleanup();
  });

  it('rejects a fallback with two ":name*" tokens sharing an identifier', async () => {
    // `/:rest{splat-suffix}/:rest{splat-suffix}` would emit two `<rest>` groups.
    await setup(
      JSON.stringify({
        routing: { fallbacks: { '/api/:rest*/v2/:rest*': '/index.html' } },
      }),
    );
    expect(() => readConfig(tmpDir)).toThrow(/duplicate capture group name/);
    await cleanup();
  });
});

describe('routing.revalidateQueryAllowlist validation', () => {
  it('accepts path-pattern arrays', async () => {
    await setup(
      JSON.stringify({
        routing: {
          revalidateQueryAllowlist: {
            '/search': ['q'],
            '/products/*': ['variant'],
            '*': [],
          },
        },
      }),
    );
    const config = readConfig(tmpDir);
    expect(config.routing?.revalidateQueryAllowlist).toEqual({
      '/search': ['q'],
      '/products/*': ['variant'],
      '*': [],
    });
    await cleanup();
  });

  it('throws when allowlist is not an object', async () => {
    await setup(JSON.stringify({ routing: { revalidateQueryAllowlist: ['/search'] } }));
    expect(() => readConfig(tmpDir)).toThrow(
      '"routing.revalidateQueryAllowlist" in void.json must be an object',
    );
    await cleanup();
  });

  it('throws when pattern does not start with /', async () => {
    await setup(JSON.stringify({ routing: { revalidateQueryAllowlist: { search: ['q'] } } }));
    expect(() => readConfig(tmpDir)).toThrow('must start with "/" or be "*"');
    await cleanup();
  });

  it('throws when params are not string arrays', async () => {
    await setup(JSON.stringify({ routing: { revalidateQueryAllowlist: { '/search': ['q', 1] } } }));
    expect(() => readConfig(tmpDir)).toThrow('must be an array of strings');
    await cleanup();
  });
});

describe('convertHeadersConfig', () => {
  it('returns undefined for undefined input', () => {
    expect(convertHeadersConfig(undefined)).toBeUndefined();
  });

  it('returns undefined for empty object', () => {
    expect(convertHeadersConfig({})).toBeUndefined();
  });

  it('converts a single pattern with one header', () => {
    const result = convertHeadersConfig({
      '/assets/*': ['Cache-Control: public, max-age=31536000, immutable'],
    });
    expect(result).toEqual([
      {
        pattern: '/assets/*',
        headers: [['Cache-Control', 'public, max-age=31536000, immutable']],
      },
    ]);
  });

  it('converts multiple patterns with multiple headers', () => {
    const result = convertHeadersConfig({
      '/assets/*': ['Cache-Control: public, max-age=31536000, immutable'],
      '/*': ['X-Frame-Options: DENY', 'X-Content-Type-Options: nosniff'],
    });
    expect(result).toEqual([
      {
        pattern: '/assets/*',
        headers: [['Cache-Control', 'public, max-age=31536000, immutable']],
      },
      {
        pattern: '/*',
        headers: [
          ['X-Frame-Options', 'DENY'],
          ['X-Content-Type-Options', 'nosniff'],
        ],
      },
    ]);
  });

  it('handles header values with colons', () => {
    const result = convertHeadersConfig({
      '/api/*': ['Link: <https://example.com>; rel="preconnect"'],
    });
    expect(result).toEqual([
      {
        pattern: '/api/*',
        headers: [['Link', '<https://example.com>; rel="preconnect"']],
      },
    ]);
  });

  it('skips entries without colons', () => {
    const result = convertHeadersConfig({
      '/*': ['not-a-header', 'X-Frame-Options: DENY'],
    });
    expect(result).toEqual([
      {
        pattern: '/*',
        headers: [['X-Frame-Options', 'DENY']],
      },
    ]);
  });

  it('skips patterns with only invalid entries', () => {
    const result = convertHeadersConfig({
      '/assets/*': ['Cache-Control: ok'],
      '/*': ['not-a-header'],
    });
    expect(result).toEqual([
      {
        pattern: '/assets/*',
        headers: [['Cache-Control', 'ok']],
      },
    ]);
  });
});

describe('convertRedirectsConfig', () => {
  it('returns undefined for undefined input', () => {
    expect(convertRedirectsConfig(undefined)).toBeUndefined();
  });

  it('returns undefined for empty object', () => {
    expect(convertRedirectsConfig({})).toBeUndefined();
  });

  it('converts string destinations with default 302', () => {
    const result = convertRedirectsConfig({ '/old': '/new' });
    expect(result).toEqual([
      {
        source: '/old',
        destination: '/new',
        status: 302,
        origin: 'void.config.ts#routing.redirects',
      },
    ]);
  });

  it('converts object destinations with explicit status', () => {
    const result = convertRedirectsConfig({ '/old': { to: '/new', status: 301 } });
    expect(result).toEqual([
      {
        source: '/old',
        destination: '/new',
        status: 301,
        origin: 'void.config.ts#routing.redirects',
      },
    ]);
  });

  it('converts mixed entries preserving order', () => {
    const result = convertRedirectsConfig({
      '/a': '/b',
      '/c/*': { to: '/d/:splat', status: 308 },
    });
    expect(result).toEqual([
      { source: '/a', destination: '/b', status: 302, origin: 'void.config.ts#routing.redirects' },
      {
        source: '/c/*',
        destination: '/d/:splat',
        status: 308,
        origin: 'void.config.ts#routing.redirects',
      },
    ]);
  });
});

describe('convertRewritesConfig', () => {
  it('returns undefined for undefined input', () => {
    expect(convertRewritesConfig(undefined)).toBeUndefined();
  });

  it('returns undefined for empty object', () => {
    expect(convertRewritesConfig({})).toBeUndefined();
  });

  it('converts entries with status 200 and force=true (always-rewrite)', () => {
    const result = convertRewritesConfig({ '/docs': '/en/docs' });
    expect(result).toEqual([
      {
        source: '/docs',
        destination: '/en/docs',
        status: 200,
        force: true,
        origin: 'void.config.ts#routing.rewrites',
      },
    ]);
  });

  it('converts multiple entries preserving order', () => {
    const result = convertRewritesConfig({
      '/': '/en',
      '/docs/*': '/en/docs/:splat',
    });
    expect(result).toEqual([
      {
        source: '/',
        destination: '/en',
        status: 200,
        force: true,
        origin: 'void.config.ts#routing.rewrites',
      },
      {
        source: '/docs/*',
        destination: '/en/docs/:splat',
        status: 200,
        force: true,
        origin: 'void.config.ts#routing.rewrites',
      },
    ]);
  });
});

describe('convertFallbacksConfig', () => {
  it('returns undefined for undefined input', () => {
    expect(convertFallbacksConfig(undefined)).toBeUndefined();
  });

  it('returns undefined for empty object', () => {
    expect(convertFallbacksConfig({})).toBeUndefined();
  });

  it('converts entries with status 200 and force=false (asset-miss only)', () => {
    const result = convertFallbacksConfig({ '/*': '/index.html' });
    expect(result).toEqual([
      {
        source: '/*',
        destination: '/index.html',
        status: 200,
        force: false,
        origin: 'void.config.ts#routing.fallbacks',
      },
    ]);
  });

  it('converts multiple entries preserving order', () => {
    const result = convertFallbacksConfig({
      '/api/*': '/api/fallback',
      '/*': '/index.html',
    });
    expect(result).toEqual([
      {
        source: '/api/*',
        destination: '/api/fallback',
        status: 200,
        force: false,
        origin: 'void.config.ts#routing.fallbacks',
      },
      {
        source: '/*',
        destination: '/index.html',
        status: 200,
        force: false,
        origin: 'void.config.ts#routing.fallbacks',
      },
    ]);
  });
});

describe('lintDestinationSplats', () => {
  beforeEach(() => {
    warnMock.mockClear();
  });

  // Platform `substituteParams` only replaces `:name` tokens — a literal `*`
  // in a destination passes through unchanged, which is almost never what the
  // author meant. Warn (not fail) so misuse surfaces at deploy-time without
  // blocking otherwise-valid configs.
  it('emits no warning when destinations only contain :splat / :name', async () => {
    const { lintDestinationSplats } = await import('../../src/cli/headers.ts');
    const rules = convertRewritesConfig({
      '/docs/*': '/en/docs/:splat',
      '/posts/:id': '/archive/:id',
    });
    lintDestinationSplats(rules, 'rewrites');
    expect(warnMock).not.toHaveBeenCalled();
  });

  it('emits a single aggregated warning for a redirect destination with *', async () => {
    const { lintDestinationSplats } = await import('../../src/cli/headers.ts');
    const rules = convertRedirectsConfig({ '/old/*': '/new/*' });
    lintDestinationSplats(rules, 'redirects/rewrites (pre-asset)');
    expect(warnMock).toHaveBeenCalledOnce();
    const msg = warnMock.mock.calls[0][0];
    expect(msg).toContain('/old/*');
    expect(msg).toContain('/new/*');
    expect(msg).toContain('void.config.ts#routing.redirects');
  });

  it('emits a single aggregated warning covering all affected rules', async () => {
    const { lintDestinationSplats } = await import('../../src/cli/headers.ts');
    const rules = [
      ...(convertRewritesConfig({ '/a/*': '/x/*' }) ?? []),
      ...(convertRewritesConfig({ '/b/*': '/y/:splat' }) ?? []),
      ...(convertRewritesConfig({ '/c': '/z/*' }) ?? []),
    ];
    lintDestinationSplats(rules, 'rewrites');
    expect(warnMock).toHaveBeenCalledOnce();
    const msg = warnMock.mock.calls[0][0];
    expect(msg).toContain('/a/*');
    expect(msg).toContain('/x/*');
    expect(msg).toContain('/c');
    expect(msg).toContain('/z/*');
    // The rule with a clean `:splat` destination must not appear.
    expect(msg).not.toContain('/y/:splat');
  });

  it('works with fallbacks output shape as well', async () => {
    const { lintDestinationSplats } = await import('../../src/cli/headers.ts');
    const rules = convertFallbacksConfig({ '/docs/*': '/docs/*' });
    lintDestinationSplats(rules, 'fallbacks (post-asset)');
    expect(warnMock).toHaveBeenCalledOnce();
    expect(warnMock.mock.calls[0][0]).toContain('void.config.ts#routing.fallbacks');
  });
});

describe('database config', () => {
  it('defaults to sqlite when omitted', async () => {
    await setup('{}');
    const config = readConfig(tmpDir);
    expect(getDatabaseDialect(config)).toBe('sqlite');
    await cleanup();
  });

  it('accepts pg', async () => {
    await setup(JSON.stringify({ database: 'pg' }));
    const config = readConfig(tmpDir);
    expect(getDatabaseDialect(config)).toBe('postgresql');
    await cleanup();
  });

  it('accepts mysql', async () => {
    await setup(JSON.stringify({ database: 'mysql' }));
    const config = readConfig(tmpDir);
    expect(getDatabaseDialect(config)).toBe('mysql');
    await cleanup();
  });

  it('has no casing in the string form', async () => {
    await setup(JSON.stringify({ database: 'pg' }));
    expect(getDatabaseCasing(readConfig(tmpDir))).toBeUndefined();
    await cleanup();
  });

  it.each([
    [{ dialect: 'pg', casing: 'snake_case' }, 'postgresql', 'snake_case'],
    [{ dialect: 'mysql', casing: 'camelCase' }, 'mysql', 'camelCase'],
    [{ dialect: 'mysql', authDateType: 'datetime' }, 'mysql', undefined],
    [{ dialect: 'mysql', authDateType: 'timestamp' }, 'mysql', undefined],
    [{ dialect: 'sqlite', casing: 'snake_case' }, 'sqlite', 'snake_case'],
    [{ casing: 'snake_case' }, 'sqlite', 'snake_case'],
    [{ dialect: 'pg' }, 'postgresql', undefined],
    [{}, 'sqlite', undefined],
    [{ readReplication: true }, 'sqlite', undefined],
    [{ readReplication: false }, 'sqlite', undefined],
    [{ dialect: 'sqlite', readReplication: true }, 'sqlite', undefined],
  ])('accepts the object form %j', async (database, dialect, casing) => {
    await setup(JSON.stringify({ database }));
    const config = readConfig(tmpDir);
    expect(config.database).toEqual(database);
    expect(getDatabaseDialect(config)).toBe(dialect);
    expect(getDatabaseCasing(config)).toBe(casing);
    await cleanup();
  });

  it.each([
    ['mariadb', '"database" in void.json must be "pg", "mysql" or an object'],
    [1, '"database" in void.json must be "pg", "mysql" or an object'],
    [['pg'], '"database" in void.json must be "pg", "mysql" or an object'],
    [{ dialect: 'mariadb' }, '"database.dialect" in void.json must be "sqlite", "pg" or "mysql"'],
    [
      { dialect: 'postgresql' },
      '"database.dialect" in void.json must be "sqlite", "pg" or "mysql"',
    ],
    [{ casing: 'snake' }, '"database.casing" in void.json must be "snake_case" or "camelCase"'],
    [{ casing: 'preserve' }, '"database.casing" in void.json must be "snake_case" or "camelCase"'],
    [{ readReplication: 'true' }, '"database.readReplication" in void.json must be a boolean'],
    [{ readReplication: null }, '"database.readReplication" in void.json must be a boolean'],
    [{ dialect: 'pg', readReplication: true }, 'only supported for D1 (sqlite)'],
    [{ dialect: 'mysql', readReplication: false }, 'only supported for D1 (sqlite)'],
    [{ dialect: 'mysql', authDateType: 'date' }, 'must be "timestamp" or "datetime"'],
    [{ dialect: 'pg', authDateType: 'datetime' }, 'only supported for MySQL'],
    [{ authDateType: 'datetime' }, 'only supported for MySQL'],
    [
      { dialect: 'pg', url: 'x' },
      "Unknown key 'database.url' in void.json. Valid: dialect, casing, readReplication, authDateType.",
    ],
  ])('rejects %j', async (database, message) => {
    await setup(JSON.stringify({ database }));
    expect(() => readConfig(tmpDir)).toThrow(message);
    await cleanup();
  });

  it('writes the string form unless a casing is set', () => {
    expect(databaseConfigValue('sqlite', undefined)).toBeUndefined();
    expect(databaseConfigValue('postgresql', undefined)).toBe('pg');
    expect(databaseConfigValue('mysql', undefined)).toBe('mysql');
    expect(databaseConfigValue('sqlite', 'snake_case')).toEqual({ casing: 'snake_case' });
    expect(databaseConfigValue('postgresql', 'snake_case')).toEqual({
      dialect: 'pg',
      casing: 'snake_case',
    });
  });

  it('schema.json database matches runtime validation', async () => {
    const schema = JSON.parse(
      await readFile(join(import.meta.dirname, '../../schema.json'), 'utf8'),
    );
    const [shorthand, object] = schema.properties.database.oneOf;
    expect(shorthand.enum).toEqual(['pg', 'mysql']);
    expect(Object.keys(object.properties)).toEqual([
      'dialect',
      'casing',
      'readReplication',
      'authDateType',
    ]);
    expect(object.properties.readReplication).toMatchObject({ type: 'boolean' });
    expect(object.properties.readReplication).not.toHaveProperty('default');
    expect(object.if).toEqual({ required: ['readReplication'] });
    expect(object.then).toEqual({ properties: { dialect: { const: 'sqlite' } } });
    expect(object.properties.authDateType.enum).toEqual(['timestamp', 'datetime']);
    expect(object.allOf).toEqual([
      {
        if: { required: ['authDateType'] },
        then: { required: ['dialect'], properties: { dialect: { const: 'mysql' } } },
      },
    ]);
    expect(object.properties.dialect.enum).toEqual(['sqlite', 'pg', 'mysql']);
    expect(object.properties.casing.enum).toEqual(['snake_case', 'camelCase']);
    expect(object.additionalProperties).toBe(false);
  });
});

describe('resolveBindingNames', () => {
  it('returns undefined for no bindings', () => {
    expect(resolveBindingNames(undefined)).toBeUndefined();
  });

  it('returns undefined for boolean-only bindings', () => {
    expect(resolveBindingNames({ db: true, kv: true })).toBeUndefined();
  });

  it('returns custom names for string bindings', () => {
    expect(resolveBindingNames({ db: 'MY_DB', kv: true, storage: 'BUCKET' })).toEqual({
      d1: 'MY_DB',
      r2: 'BUCKET',
    });
  });

  it('returns all custom names', () => {
    expect(resolveBindingNames({ db: 'D', kv: 'K', storage: 'S', ai: 'A' })).toEqual({
      d1: 'D',
      kv: 'K',
      r2: 'S',
      ai: 'A',
    });
  });
});

describe('top-level email config validation', () => {
  it('accepts a bare email.from address', async () => {
    await setup(JSON.stringify({ email: { from: 'noreply@mail.acme.com' } }));
    expect(readConfig(tmpDir).email?.from).toBe('noreply@mail.acme.com');
    await cleanup();
  });

  it('accepts email.from with a display name', async () => {
    await setup(JSON.stringify({ email: { from: 'Acme <noreply@mail.acme.com>' } }));
    expect(readConfig(tmpDir).email?.from).toBe('Acme <noreply@mail.acme.com>');
    await cleanup();
  });

  it('accepts email.from with a quoted display name', async () => {
    await setup(JSON.stringify({ email: { from: '"Acme, Inc." <noreply@mail.acme.com>' } }));
    expect(readConfig(tmpDir).email?.from).toBe('"Acme, Inc." <noreply@mail.acme.com>');
    await cleanup();
  });

  it('accepts an empty top-level email object', async () => {
    await setup(JSON.stringify({ email: {} }));
    expect(readConfig(tmpDir).email).toEqual({});
    await cleanup();
  });

  it('throws when email is not an object', async () => {
    await setup(JSON.stringify({ email: 'noreply@mail.acme.com' }));
    expect(() => readConfig(tmpDir)).toThrow('"email" in void.json must be an object');
    await setup(JSON.stringify({ email: ['noreply@mail.acme.com'] }));
    expect(() => readConfig(tmpDir)).toThrow('"email" in void.json must be an object');
    await cleanup();
  });

  it('throws when email.from is not a non-empty string', async () => {
    await setup(JSON.stringify({ email: { from: 123 } }));
    expect(() => readConfig(tmpDir)).toThrow(
      '"email.from" in void.json must be a non-empty string',
    );
    await setup(JSON.stringify({ email: { from: '' } }));
    expect(() => readConfig(tmpDir)).toThrow(
      '"email.from" in void.json must be a non-empty string',
    );
    await cleanup();
  });

  // The same shapes `sendEmail()` refuses for `from`: no `@`, two addresses,
  // a list, whitespace, a smuggled header, an `@` in the display name.
  it.each([
    'noreply',
    'noreply@',
    '@mail.acme.com',
    'a@mail.acme.com,b@mail.acme.com',
    'a@mail.acme.com b@mail.acme.com',
    'Acme <noreply@mail.acme.com>, Sales <sales@mail.acme.com>',
    'noreply@mail.acme.com\r\nBcc: x@evil.example',
    'a@x.dev<b@evil.dev>',
    '"Acme <noreply@mail.acme.com>',
  ])('rejects email.from %j', async (from) => {
    await setup(JSON.stringify({ email: { from } }));
    expect(() => readConfig(tmpDir)).toThrow(
      '"email.from" in void.json must be a single email address, optionally with a display name',
    );
    await cleanup();
  });

  it('rejects an unknown email.* key', async () => {
    await setup(
      JSON.stringify({ email: { from: 'noreply@mail.acme.com', domain: 'mail.acme.com' } }),
    );
    expect(() => readConfig(tmpDir)).toThrow("Unknown key 'email.domain'");
    await cleanup();
  });

  it('allows email.from and inference.bindings.email to coexist', async () => {
    await setup(
      JSON.stringify({
        email: { from: 'noreply@mail.acme.com' },
        inference: { bindings: { email: true } },
      }),
    );
    const config = readConfig(tmpDir);
    expect(config.email?.from).toBe('noreply@mail.acme.com');
    expect(config.inference?.bindings?.email).toBe(true);
    await cleanup();
  });
});

describe('apps and callers', () => {
  it('accepts names with project slugs, and unset targets', () => {
    const config = validateConfig(
      {
        apps: { inbox: { project: 'inbox-prod' }, feeds: { project: undefined } },
        callers: { dashboard: 'dashboard-prod', staging: undefined },
      },
      'void.config.ts',
    );
    expect(config.apps).toEqual({
      inbox: { project: 'inbox-prod' },
      feeds: { project: undefined },
    });
    expect(config.callers).toEqual({ dashboard: 'dashboard-prod', staging: undefined });
  });

  it.each([
    [{ apps: [] }, '"apps" in void.config.ts must be an object.'],
    [{ callers: 'dashboard-prod' }, '"callers" in void.config.ts must be an object.'],
    [
      { apps: { '1inbox': { project: 'inbox' } } },
      `"apps" name '1inbox' in void.config.ts must start with a letter`,
    ],
    [{ callers: { 'dash.board': 'dashboard' } }, `"callers" name 'dash.board'`],
    [{ apps: { inbox: 'inbox-prod' } }, '"apps.inbox" in void.config.ts must be an object'],
    [
      { apps: { inbox: { project: 'inbox', url: 'x' } } },
      `Unknown key 'apps.inbox.url' in void.config.ts. Valid: project.`,
    ],
    [
      { apps: { inbox: { project: 'Inbox_Prod' } } },
      '"apps.inbox.project" in void.config.ts must be a project slug',
    ],
    [
      { callers: { dashboard: 42 } },
      '"callers.dashboard" in void.config.ts must be a project slug',
    ],
    [
      { apps: { 'my-inbox': { project: 'a' }, MY_INBOX: { project: 'b' } } },
      `"apps" names 'my-inbox' and 'MY_INBOX' in void.config.ts differ only by case`,
    ],
    [
      { callers: { dashboard: 'dashboard-prod', board: 'dashboard-prod' } },
      `"callers.dashboard" and "callers.board" in void.config.ts both name project 'dashboard-prod'`,
    ],
  ])('rejects %j', (config, message) => {
    expect(() => validateConfig(config, 'void.config.ts')).toThrow(message);
  });

  it('lets two apps reach one project, and unset callers repeat', () => {
    expect(() =>
      validateConfig({
        apps: { inbox: { project: 'inbox-prod' }, mail: { project: 'inbox-prod' } },
        callers: { dashboard: undefined, board: undefined },
      }),
    ).not.toThrow();
  });
});
