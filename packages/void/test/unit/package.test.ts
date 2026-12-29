import { createHash, randomBytes } from 'node:crypto';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateManifestShape } from '@void/deploy-core';
import { toSlash } from 'pathslash';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { resolveManagedCloudflareSettings } from '../../src/cli/managed-cloudflare-support.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';
import {
  buildFrameworkManifest,
  buildStaticManifest,
  readWranglerHtmlHandling,
  buildVoidManifest,
  computeAssetHash,
  collectAndHashAssets,
  hashAssetFile,
  collectWorkerFiles,
  resolveSpaFallbackChain,
} from '../../src/cli/package.ts';
import { readHashedAssetsPrefix, recordClientBuildFiles } from '../../src/client-asset-manifest.ts';
import type { InferredBindings } from '../../src/inference/walk.ts';

const TMP = await packageFixturePath(import.meta.dirname, '.tmp-package-test');

function makeBindings(overrides: Partial<InferredBindings> = {}): InferredBindings {
  return {
    needsD1: false,
    needsKV: false,
    needsR2: false,
    needsAuth: false,
    needsQueues: false,
    needsAI: false,
    needsSandbox: false,
    ...overrides,
  };
}

beforeEach(async () => {
  await mkdir(TMP, { recursive: true });
});

afterEach(async () => {
  await rm(TMP, { recursive: true, force: true });
  await rm(join(import.meta.dirname, 'outside-secret.txt'), { force: true });
});

describe('worker packaging', () => {
  it('packages inferred feature flags in both Worker manifests', () => {
    const bindings = makeBindings({ needsFlags: true });
    for (const manifest of [
      buildVoidManifest({ bindings }),
      buildFrameworkManifest({ frameworkName: 'astro', workerMain: 'index.mjs', bindings }),
    ]) {
      expect(manifest).toMatchObject({ version: 8, bindings: { flagship: true } });
      expect(validateManifestShape(manifest)).toBeNull();
    }
  });

  it.each([undefined, false, true])(
    'publishes explicit D1 replication settings: %s',
    (readReplication) => {
      for (const dialect of ['sqlite', 'postgresql', 'mysql'] as const) {
        for (const needsD1 of [false, true]) {
          const bindings = makeBindings({ needsD1 });
          for (const manifest of [
            buildVoidManifest({ bindings, dialect, database: { readReplication } }),
            buildFrameworkManifest({
              frameworkName: 'nuxt',
              workerMain: 'index.mjs',
              bindings,
              dialect,
              database: { readReplication },
            }),
          ]) {
            if (needsD1 && dialect === 'sqlite' && readReplication !== undefined) {
              expect(manifest.database).toEqual({ readReplication });
            } else {
              expect(manifest).not.toHaveProperty('database');
            }
          }
        }
      }
    },
  );
  it.each([true, false])('only includes the storage hint when R2 is used: %s', (needsR2) => {
    const bindings = makeBindings({ needsR2 });
    for (const manifest of [
      buildVoidManifest({ bindings, storage: { locationHint: 'apac' } }),
      buildFrameworkManifest({
        frameworkName: 'nuxt',
        workerMain: 'index.mjs',
        bindings,
        storage: { locationHint: 'apac' },
      }),
    ]) {
      expect(manifest.version).toBe(needsR2 ? 5 : 3);
      if (needsR2) {
        expect(manifest.storage).toEqual({ locationHint: 'apac' });
      } else {
        expect(manifest).not.toHaveProperty('storage');
      }
    }
  });
  it.each([true, false, undefined])(
    'preserves alwaysUseHttps %s in every app manifest',
    (value) => {
      const manifests = [
        buildVoidManifest({ bindings: makeBindings(), alwaysUseHttps: value }),
        buildStaticManifest({ appType: 'static', alwaysUseHttps: value }),
        buildFrameworkManifest({
          frameworkName: 'nuxt',
          workerMain: 'index.mjs',
          bindings: makeBindings(),
          alwaysUseHttps: value,
        }),
      ];
      for (const manifest of manifests) {
        // oxlint-disable-next-line unicorn/prefer-structured-clone -- Compare the package manifest as it is written to JSON.
        const published = JSON.parse(JSON.stringify(manifest));
        expect(published.alwaysUseHttps).toBe(value);
        expect(Object.hasOwn(published, 'alwaysUseHttps')).toBe(value !== undefined);
      }
    },
  );
  it('sends a manifest version that older platforms refuse only when several images are listed', () => {
    const reference = (name: string) =>
      `registry.cloudflare.com/account/${name}@sha256:${'a'.repeat(64)}`;
    const image = { image: reference('app'), platformImage: reference('app') };
    const manifest = (images: Record<string, typeof image>) =>
      buildVoidManifest({
        bindings: makeBindings({ needsSandbox: true }),
        options: {
          sandbox: {
            binding: 'SANDBOX',
            className: 'Sandbox',
            containerName: 'void-sandbox',
            ...image,
            images,
          },
        },
      });
    expect(manifest({ python: image }).version).toBe(20);
    expect(manifest({}).version).toBe(buildVoidManifest({ bindings: makeBindings() }).version);
  });

  it('marks Sandbox bundles as controller-capable and omits metadata for apps without Sandbox', () => {
    const manifest = buildVoidManifest({
      bindings: makeBindings({ needsSandbox: true }),
      options: {
        sandbox: {
          binding: 'SANDBOX',
          className: 'Sandbox',
          containerName: 'void-sandbox',
          image:
            'registry.cloudflare.com/account/code-sandbox@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          platformImage:
            'registry.cloudflare.com/account/code-sandbox@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          images: {},
        },
      },
    });
    expect(manifest.sandbox).toMatchObject({ controllerProtocol: 2, bindingName: 'SANDBOX' });
    expect(buildVoidManifest({ bindings: makeBindings() }).sandbox).toBeUndefined();
  });

  it('keeps the manifest workerMain aligned with uploaded worker modules', async () => {
    await writeFile(join(TMP, 'index.mjs'), 'export default { fetch() {} };');
    await writeFile(join(TMP, 'index.js.map'), '{}');
    await writeFile(join(TMP, 'wrangler.json'), JSON.stringify({ main: 'index.mjs' }));

    const manifest = buildVoidManifest({
      bindings: makeBindings(),
      ssr: true,
      options: {
        workerMain: 'index.mjs',
      },
    });
    const workerFiles = collectWorkerFiles(TMP);

    expect(manifest.workerMain).toBe('index.mjs');
    expect(workerFiles.has(manifest.workerMain!)).toBe(true);
    expect(workerFiles.has('wrangler.json')).toBe(false);
  });

  it('excludes generated compressed variants when packaging a prebuilt Node target', async () => {
    const variant = '.void-precompressed/br/assets/entry.js';
    await mkdir(join(TMP, '.void-precompressed/br/assets'), { recursive: true });
    await writeFile(join(TMP, variant), 'compressed bytes');
    await writeFile(join(TMP, 'index.js'), 'export default {};');

    expect([...collectWorkerFiles(TMP, { excludePrecompressed: true }).keys()]).toEqual([
      'index.js',
    ]);
    expect(collectWorkerFiles(TMP).has(variant)).toBe(true);
  });
});

describe('buildVoidManifest', () => {
  it('emits the managed Durable Object protocol only for apps that use custom classes', () => {
    const plain = buildVoidManifest({ bindings: makeBindings() });
    expect(plain.version).toBe(3);
    expect(plain.durableObjects).toBeUndefined();
    const durable = buildVoidManifest({
      bindings: makeBindings(),
      durableObjects: [{ bindingName: 'WORKSPACE', className: 'WorkspaceDurableObject' }],
    });
    expect(durable.version).toBe(4);
    expect(durable.durableObjects).toEqual({
      bindings: [
        { bindingName: 'WORKSPACE', className: 'WorkspaceDurableObject', storage: 'sqlite' },
      ],
    });
    const withStorage = buildVoidManifest({
      bindings: makeBindings({ needsR2: true }),
      durableObjects: [{ bindingName: 'WORKSPACE', className: 'WorkspaceDurableObject' }],
      storage: { locationHint: 'apac' },
    });
    expect(withStorage.version).toBe(5);
    expect(withStorage.durableObjects).toEqual(durable.durableObjects);
  });
  it('raises the manifest version to the newest feature the app uses', () => {
    const cloudflareSettings = resolveManagedCloudflareSettings(
      {},
      { needsBrowser: true, needsR2: false },
    );
    const browser = buildVoidManifest({ bindings: makeBindings(), cloudflareSettings });
    expect(browser.version).toBe(6);
    expect(browser.bindings.browser).toBe('BROWSER');
    const everything = buildVoidManifest({
      bindings: makeBindings({ needsR2: true }),
      durableObjects: [{ bindingName: 'WORKSPACE', className: 'WorkspaceDurableObject' }],
      storage: { locationHint: 'apac' },
      cloudflareSettings,
    });
    expect(everything.version).toBe(6);
    expect(validateManifestShape(everything)).toBeNull();
    expect(
      buildFrameworkManifest({
        frameworkName: 'nuxt',
        workerMain: 'index.mjs',
        bindings: makeBindings({ needsR2: true }),
        storage: { locationHint: 'apac' },
        cloudflareSettings,
      }).version,
    ).toBe(6);
  });
  it('declares apps and callers at version 16 only when the app has them', () => {
    for (const absent of [{}, { apps: {} }]) {
      const manifest = buildVoidManifest({ bindings: makeBindings(), ...absent });
      expect(manifest.version).toBe(3);
      expect(manifest).not.toHaveProperty('apps');
      expect(manifest).not.toHaveProperty('callers');
    }
    const caller = buildVoidManifest({
      bindings: makeBindings(),
      apps: { inbox: { project: 'inbox-prod' } },
    });
    expect(caller).toMatchObject({ version: 16, apps: { inbox: { project: 'inbox-prod' } } });
    expect(caller).not.toHaveProperty('callers');
    const callers = { dashboard: { project: 'dashboard-prod' } };
    const appCallRoutes = [
      { pattern: '/api/notifications/secret', methods: ['GET'], apps: [] },
      { pattern: '/api/notifications/:id', apps: ['dashboard'] },
    ];
    const callee = buildVoidManifest({
      bindings: makeBindings(),
      appCallGate: { callers, appCallRoutes },
    });
    expect(callee).toMatchObject({ version: 16, callers, appCallRoutes });
    expect(callee).not.toHaveProperty('apps');
    expect(validateManifestShape(callee)).toBeNull();
  });
  it('advertises authenticated email protocol only for a managed inbound handler', () => {
    expect(
      buildVoidManifest({ bindings: makeBindings(), hasEmailHandlers: true }).emailProtocolVersion,
    ).toBe(1);
    expect(
      buildVoidManifest({ bindings: makeBindings({ needsEmail: true }) }).emailProtocolVersion,
    ).toBeUndefined();
    const noEmail = buildVoidManifest({ bindings: makeBindings() });
    expect(noEmail.emailProtocolVersion).toBeUndefined();
    expect(noEmail.bindings).toEqual({});
  });

  it('sets bindings.ai === true when the app needs Workers AI', () => {
    const manifest = buildVoidManifest({ bindings: makeBindings({ needsAI: true }) });
    expect(manifest.bindings.ai).toBe(true);
  });

  it('carries revalidate into manifest.revalidate and omits it when unset or 0', () => {
    const revalidate = { '/blog/:slug': 120, '*': 60 };
    expect(
      Object.entries(buildVoidManifest({ bindings: makeBindings(), revalidate }).revalidate ?? {}),
    ).toEqual(Object.entries(revalidate));
    expect(buildVoidManifest({ bindings: makeBindings() }).revalidate).toBeUndefined();
    expect(
      buildVoidManifest({ bindings: makeBindings(), revalidate: 0 }).revalidate,
    ).toBeUndefined();
  });

  it('carries a pages array verbatim into manifest.pages', () => {
    const pages = [
      { pattern: '/docs/setup/install' },
      { pattern: '/docs/:path{.+}', revalidate: 3600 },
    ];
    const manifest = buildVoidManifest({ bindings: makeBindings(), pages });
    expect(manifest.pages).toEqual(pages);
  });

  it('omits manifest.pages when the pages array is empty or missing', () => {
    expect(buildVoidManifest({ bindings: makeBindings(), pages: [] }).pages).toBeUndefined();
    expect(buildVoidManifest({ bindings: makeBindings() }).pages).toBeUndefined();
  });
});

describe('manifest limits (worker.limits.cpu_ms)', () => {
  it('emits manifest.limits when options.cpuMs is set (void manifest)', () => {
    const manifest = buildVoidManifest({ bindings: makeBindings(), options: { cpuMs: 50 } });
    expect(manifest.limits).toEqual({ cpuMs: 50 });
  });

  it('omits the limits key entirely when options.cpuMs is unset (void manifest)', () => {
    const manifest = buildVoidManifest({ bindings: makeBindings(), options: {} });
    expect('limits' in manifest).toBe(false);
  });

  it('emits manifest.limits when packageOptions.cpuMs is set (framework manifest)', () => {
    const manifest = buildFrameworkManifest({
      frameworkName: 'astro',
      workerMain: 'index.mjs',
      bindings: makeBindings(),
      packageOptions: { cpuMs: 30_000 },
    });
    expect(manifest.limits).toEqual({ cpuMs: 30_000 });
  });

  it('omits the limits key entirely when packageOptions.cpuMs is unset (framework manifest)', () => {
    const manifest = buildFrameworkManifest({
      frameworkName: 'astro',
      workerMain: 'index.mjs',
      bindings: makeBindings(),
      packageOptions: {},
    });
    expect('limits' in manifest).toBe(false);
  });
});

describe('resolveSpaFallbackChain', () => {
  it('returns SPA platform switch with no rules when user has no fallbacks (SPA)', () => {
    const result = resolveSpaFallbackChain('spa', undefined);
    expect(result.assetConfig).toEqual({ not_found_handling: 'single-page-application' });
    expect(result.fallbackRules).toBeUndefined();
  });

  it('appends synthetic catch-all after user fallbacks (SPA)', () => {
    // Under first-match-wins, user rules must come BEFORE the synthetic
    // catch-all so a more-specific user rule fires first; the synthetic
    // `/*` only catches paths no user rule matched.
    const userRules = [{ source: '/docs/*', destination: '/docs.html', status: 200, force: false }];
    const result = resolveSpaFallbackChain('spa', userRules);
    expect(result.assetConfig).toEqual({ not_found_handling: 'none' });
    expect(result.fallbackRules).toEqual([
      { source: '/docs/*', destination: '/docs.html', status: 200, force: false },
      {
        source: '/*',
        destination: '/index.html',
        status: 200,
        force: false,
        origin: 'spa-default',
      },
    ]);
  });

  it('returns the user rules verbatim (no append, no duplication) when user already has /* -> /index.html', () => {
    const userRules = [
      {
        source: '/*',
        destination: '/index.html',
        status: 200,
        force: false,
        origin: 'void.config.ts#routing.fallbacks',
      },
    ];
    const result = resolveSpaFallbackChain('spa', userRules);

    // Platform SPA switch disabled — we're handling the catch-all via rules.
    expect(result.assetConfig).toEqual({ not_found_handling: 'none' });
    // No synthetic rule prepended: the returned list is exactly what the user supplied.
    expect(result.fallbackRules).toEqual(userRules);
  });

  it('still appends synthetic catch-all when user catch-all is host-scoped (SPA)', () => {
    // A host-scoped `/*` -> `/index.html` only covers one hostname, so other
    // bound hosts still need the synthetic global SPA fallback.
    const userRules = [
      {
        host: 'www.example.com',
        source: '/*',
        destination: '/index.html',
        status: 200,
        force: false,
        origin: 'void.config.ts#routing.fallbacks',
      },
    ];
    const result = resolveSpaFallbackChain('spa', userRules);
    expect(result.assetConfig).toEqual({ not_found_handling: 'none' });
    expect(result.fallbackRules).toEqual([
      ...userRules,
      {
        source: '/*',
        destination: '/index.html',
        status: 200,
        force: false,
        origin: 'spa-default',
      },
    ]);
  });

  it('keeps the SPA switch beside user fallbacks for a platform that applies both', () => {
    const userRules = [{ source: '/docs/*', destination: '/docs.html', status: 200, force: false }];
    expect(resolveSpaFallbackChain('spa', userRules, undefined, true)).toEqual({
      assetConfig: { not_found_handling: 'single-page-application' },
      fallbackRules: userRules,
    });
  });

  it('leaves user fallbacks untouched for static app type', () => {
    const userRules = [{ source: '/docs/*', destination: '/docs.html', status: 200, force: false }];
    const result = resolveSpaFallbackChain('static', userRules);
    expect(result.assetConfig).toEqual({ not_found_handling: '404-page' });
    expect(result.fallbackRules).toEqual(userRules);
  });

  it('returns none and undefined rules for undefined app type with no user rules', () => {
    const result = resolveSpaFallbackChain(undefined, undefined);
    expect(result.assetConfig).toEqual({ not_found_handling: 'none' });
    expect(result.fallbackRules).toBeUndefined();
  });

  // `routing.notFound` (void.json) is appType-independent — the worker path
  // already honors it via `resolveAssetRoutingPolicy`. `detectPreset`
  // classifies any Vite project with no backend files as `spa`, so a plain
  // Vite MPA lands on `appType: 'spa'` and this override is its only way to
  // get a real 404 instead of the SPA shell with HTTP 200.
  it('honors an explicit notFound over the appType-inferred handling (SPA)', () => {
    expect(resolveSpaFallbackChain('spa', undefined, '404-page').assetConfig).toEqual({
      not_found_handling: '404-page',
    });
    expect(resolveSpaFallbackChain('spa', undefined, 'none').assetConfig).toEqual({
      not_found_handling: 'none',
    });
  });

  it('does not synthesise the SPA catch-all when notFound overrides away from SPA', () => {
    // Applying the override AFTER the SPA branch would leave the synthetic
    // `/* -> /index.html` rule in place, so the SPA shell would still be
    // served (via a rule instead of the platform switch) and the override
    // would be a no-op.
    const userRules = [{ source: '/docs/*', destination: '/docs.html', status: 200, force: false }];
    const result = resolveSpaFallbackChain('spa', userRules, '404-page');
    expect(result.assetConfig).toEqual({ not_found_handling: '404-page' });
    expect(result.fallbackRules).toEqual(userRules);
  });

  it('takes the SPA branch when notFound explicitly asks for single-page-application', () => {
    const userRules = [{ source: '/docs/*', destination: '/docs.html', status: 200, force: false }];
    const result = resolveSpaFallbackChain('static', userRules, 'single-page-application');
    expect(result.assetConfig).toEqual({ not_found_handling: 'none' });
    expect(result.fallbackRules).toEqual([
      ...userRules,
      {
        source: '/*',
        destination: '/index.html',
        status: 200,
        force: false,
        origin: 'spa-default',
      },
    ]);
  });
});

describe('buildStaticManifest', () => {
  it('infers not_found_handling from appType when notFound is unset', () => {
    expect(buildStaticManifest({ appType: 'static' }).assetConfig).toEqual({
      not_found_handling: '404-page',
    });
    expect(buildStaticManifest({ appType: 'spa' }).assetConfig).toEqual({
      not_found_handling: 'single-page-application',
    });
  });

  it('ships only the user fallbacks when notFound overrides the SPA default', () => {
    const manifest = buildStaticManifest({
      appType: 'spa',
      notFound: '404-page',
      fallbackRules: [{ source: '/docs/*', destination: '/docs.html', status: 200, force: false }],
    });
    expect(manifest.type).toBe('spa');
    expect(manifest.assetConfig).toEqual({ not_found_handling: '404-page' });
    expect(manifest.fallbackRules).toEqual([
      { source: '/docs/*', destination: '/docs.html', status: 200 },
    ]);
  });

  it('carries authored html_handling into assetConfig', () => {
    expect(
      buildStaticManifest({ appType: 'static', html_handling: 'drop-trailing-slash' }).assetConfig,
    ).toEqual({
      not_found_handling: '404-page',
      html_handling: 'drop-trailing-slash',
    });
  });
});

describe('readWranglerHtmlHandling', () => {
  it('reads a supported assets.html_handling value', () => {
    expect(
      readWranglerHtmlHandling({
        assets: { html_handling: 'drop-trailing-slash' },
      }),
    ).toBe('drop-trailing-slash');
  });

  it('ignores missing or invalid values', () => {
    expect(readWranglerHtmlHandling({})).toBeUndefined();
    expect(readWranglerHtmlHandling({ assets: { html_handling: 'bogus' } })).toBeUndefined();
  });
});

describe('collectAndHashAssets', () => {
  it('collects files with hashes and sizes', async () => {
    await mkdir(join(TMP, 'assets'), { recursive: true });
    await writeFile(join(TMP, 'index.html'), '<html>hello</html>');
    await writeFile(join(TMP, 'assets', 'app.js'), "console.log('hi')");

    const { assetManifest, assetPaths } = await collectAndHashAssets(TMP);

    expect(Object.keys(assetManifest).sort()).toEqual(['/assets/app.js', '/index.html']);
    expect(assetManifest['/index.html'].hash).toHaveLength(32);
    expect(assetManifest['/index.html'].size).toBe(Buffer.from('<html>hello</html>').length);
    expect(assetPaths.get('/assets/app.js')).toBe(toSlash(join(TMP, 'assets', 'app.js')));
    expect(assetPaths.size).toBe(2);
  });

  it('says which files are fingerprinted, and which of them a `! Cache-Control` line is about', async () => {
    const files = {
      'assets/a-1.js': '',
      'assets/b-2.js': '',
      'assets/page.html': '',
      'robots.txt': '',
      _headers: '/assets/b-*\n  ! Cache-Control\n',
    };
    await mkdir(join(TMP, 'assets'), { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      await writeFile(join(TMP, name), content);
    }
    const flags = async () => {
      const { assetManifest } = await collectAndHashAssets(TMP);
      return Object.fromEntries(
        Object.entries(assetManifest).map(([path, { fingerprinted, revalidated }]) => [
          path,
          [fingerprinted, revalidated],
        ]),
      );
    };
    // An output that Void didn't build doesn't say.
    expect(await flags()).toEqual({
      '/assets/a-1.js': [undefined, undefined],
      '/assets/b-2.js': [undefined, true],
      '/assets/page.html': [undefined, undefined],
      '/robots.txt': [undefined, undefined],
    });
    expect(readHashedAssetsPrefix(TMP)).toBe('assets');
    // An earlier version of Void marked them in the client manifest.
    await mkdir(join(TMP, '.vite'), { recursive: true });
    const manifest = { main: { file: 'assets/a-1.js', immutableFiles: ['assets/a-1.js'] } };
    await writeFile(join(TMP, '.vite/manifest.json'), JSON.stringify(manifest));
    expect(await flags()).toMatchObject({
      '/assets/a-1.js': [true, undefined],
      '/assets/b-2.js': [false, true],
    });
    // The build's own record comes first, also when it lists none.
    try {
      recordClientBuildFiles(TMP, { fingerprinted: new Set(), buildFolder: undefined });
      expect(await flags()).toMatchObject({
        '/assets/a-1.js': [false, undefined],
        '/assets/b-2.js': [false, true],
      });
      expect(readHashedAssetsPrefix(TMP)).toBeUndefined();
      // An older platform keeps every file in the folder for a year, so it isn't told about this one.
      recordClientBuildFiles(TMP, { fingerprinted: new Set(), buildFolder: '/js/' });
      expect(readHashedAssetsPrefix(TMP)).toBeUndefined();
      const fingerprinted = new Set(['/js/a-1.js']);
      recordClientBuildFiles(TMP, { fingerprinted, buildFolder: '/js/' });
      expect(readHashedAssetsPrefix(TMP)).toBe('js');
    } finally {
      await rm(`${TMP}.fingerprinted.txt`, { force: true });
    }
  });

  // The hasher reads 1.5 MiB at a time and streams only files larger than that.
  const chunk = 3 * 512 * 1024;
  it.each([0, 1, 2, 3, 4, chunk - 1, chunk, chunk + 1, chunk + 2, 2 * chunk + 1])(
    'streams a %d-byte file to the same hash as computeAssetHash',
    async (size) => {
      const bytes = randomBytes(size);
      const file = join(TMP, 'asset.woff2');
      await writeFile(file, bytes);

      expect(hashAssetFile(file)).toEqual({
        blake3: computeAssetHash(bytes, file),
        md5: createHash('md5').update(bytes).digest('hex'),
        size,
      });
    },
  );

  it('emits { blake3, md5, size, hash } per entry', async () => {
    await writeFile(join(TMP, 'a.js'), 'hello\n');

    const { assetManifest } = await collectAndHashAssets(TMP);

    expect(assetManifest['/a.js']).toEqual({
      blake3: 'dc6c72af24e164d6188743458a7da473',
      md5: 'b1946ac92492d2347c6235b4d2611184',
      size: Buffer.from('hello\n').length,
      hash: 'dc6c72af24e164d6188743458a7da473',
    });
  });

  it("matches Wrangler's hashFile BLAKE3 recipe", () => {
    expect(computeAssetHash(Buffer.from('const x = 1;\n'), 'foo.js')).toBe(
      '3725f96aa779d1959d5942b1b4e04567',
    );
  });

  it('returns empty manifest for missing directory', async () => {
    const { assetManifest, assetPaths } = await collectAndHashAssets(join(TMP, 'nonexistent'));

    expect(Object.keys(assetManifest)).toHaveLength(0);
    expect(assetPaths.size).toBe(0);
  });

  it('excludes _headers, _redirects, and .assetsignore from manifest', async () => {
    await writeFile(join(TMP, 'index.html'), '<html></html>');
    await writeFile(join(TMP, '_headers'), '/* X-Frame-Options: DENY');
    await writeFile(join(TMP, '_redirects'), '/old /new 301');
    await writeFile(join(TMP, '.assetsignore'), '');

    const { assetManifest, assetPaths } = await collectAndHashAssets(TMP);

    expect(Object.keys(assetManifest)).toEqual(['/index.html']);
    expect(assetPaths.size).toBe(1);
  });

  it('excludes macOS .DS_Store metadata files from manifest', async () => {
    await mkdir(join(TMP, 'assets'), { recursive: true });
    await writeFile(join(TMP, 'index.html'), '<html></html>');
    await writeFile(join(TMP, '.DS_Store'), 'metadata');
    await writeFile(join(TMP, 'assets', '.DS_Store'), 'metadata');

    const { assetManifest, assetPaths } = await collectAndHashAssets(TMP);

    expect(Object.keys(assetManifest)).toEqual(['/index.html']);
    expect(assetPaths.size).toBe(1);
  });

  it('excludes dotenv files from manifest', async () => {
    await mkdir(join(TMP, 'nested'), { recursive: true });
    await writeFile(join(TMP, 'index.html'), '<html></html>');
    await writeFile(join(TMP, '.env.local'), 'SECRET_TOKEN=should-not-be-public');
    await writeFile(join(TMP, '.env.production.local'), 'PROD_SECRET=should-not-be-public');
    await writeFile(join(TMP, 'nested', '.env'), 'NESTED_SECRET=should-not-be-public');

    const { assetManifest, assetPaths } = await collectAndHashAssets(TMP);

    expect(Object.keys(assetManifest)).toEqual(['/index.html']);
    expect(assetPaths.size).toBe(1);
  });

  it('honors custom .assetsignore patterns', async () => {
    await mkdir(join(TMP, 'secret'), { recursive: true });
    await writeFile(join(TMP, 'index.html'), '<html></html>');
    await writeFile(join(TMP, 'draft.txt'), 'draft');
    await writeFile(join(TMP, 'secret', 'key.pem'), 'secret');
    await writeFile(join(TMP, '.assetsignore'), '*.txt\nsecret/');

    const { assetManifest } = await collectAndHashAssets(TMP);

    expect(Object.keys(assetManifest)).toEqual(['/index.html']);
  });
});

describe('_worker.js safety guard (collectAndHashAssets)', () => {
  it('throws when a static asset is a symlink', async () => {
    await writeFile(join(TMP, 'index.html'), '<html></html>');
    await writeFile(join(import.meta.dirname, 'outside-secret.txt'), 'secret');
    await symlink('../outside-secret.txt', join(TMP, 'linked-secret.txt'));

    await expect(collectAndHashAssets(TMP)).rejects.toThrow(
      'deploy: Refusing to upload symlink as an asset',
    );
  });

  it('allows symlinks excluded by .assetsignore', async () => {
    await writeFile(join(TMP, 'index.html'), '<html></html>');
    await writeFile(join(import.meta.dirname, 'outside-secret.txt'), 'secret');
    await symlink('../outside-secret.txt', join(TMP, 'linked-secret.txt'));
    await writeFile(join(TMP, '.assetsignore'), 'linked-secret.txt');

    const { assetManifest, assetPaths } = await collectAndHashAssets(TMP);

    expect(Object.keys(assetManifest)).toEqual(['/index.html']);
    expect(assetPaths.size).toBe(1);
  });

  it('allows symlinks excluded by deploy ignore patterns', async () => {
    await writeFile(join(TMP, 'index.html'), '<html></html>');
    await writeFile(join(import.meta.dirname, 'outside-secret.txt'), 'secret');
    await symlink('../outside-secret.txt', join(TMP, 'linked-secret.txt'));

    const { assetManifest, assetPaths } = await collectAndHashAssets(TMP, undefined, {
      ignorePatterns: ['/linked-secret.txt'],
    });

    expect(Object.keys(assetManifest)).toEqual(['/index.html']);
    expect(assetPaths.size).toBe(1);
  });

  it('throws when _worker.js file exists without .assetsignore', async () => {
    await writeFile(join(TMP, 'index.html'), '<html></html>');
    await writeFile(join(TMP, '_worker.js'), 'export default {}');

    await expect(collectAndHashAssets(TMP)).rejects.toThrow(
      'deploy: Refusing to upload _worker.js file as an asset',
    );
  });

  it('throws when _worker.js directory exists without .assetsignore', async () => {
    await mkdir(join(TMP, '_worker.js'), { recursive: true });
    await writeFile(join(TMP, 'index.html'), '<html></html>');
    await writeFile(join(TMP, '_worker.js', 'index.js'), 'export default {}');

    await expect(collectAndHashAssets(TMP)).rejects.toThrow(
      'deploy: Refusing to upload _worker.js directory as an asset',
    );
  });

  it('allows _worker.js when .assetsignore exists (even if empty)', async () => {
    await writeFile(join(TMP, 'index.html'), '<html></html>');
    await writeFile(join(TMP, '_worker.js'), 'export default {}');
    await writeFile(join(TMP, '.assetsignore'), '');

    const { assetManifest } = await collectAndHashAssets(TMP);
    // _worker.js is included because .assetsignore doesn't exclude it
    expect(Object.keys(assetManifest).sort()).toEqual(['/_worker.js', '/index.html']);
  });

  it('excludes _worker.js when .assetsignore lists it', async () => {
    await writeFile(join(TMP, 'index.html'), '<html></html>');
    await writeFile(join(TMP, '_worker.js'), 'export default {}');
    await writeFile(join(TMP, '.assetsignore'), '_worker.js');

    const { assetManifest } = await collectAndHashAssets(TMP);
    expect(Object.keys(assetManifest)).toEqual(['/index.html']);
  });

  it('lets framework deploys ignore co-located worker control files during preflight', async () => {
    await writeFile(join(TMP, 'index.html'), '<html></html>');
    await writeFile(join(TMP, '_worker.js'), 'export default {}');
    await writeFile(join(TMP, '_routes.json'), '{}');

    const { assetManifest } = await collectAndHashAssets(TMP, undefined, {
      ignorePatterns: ['/_worker.js', '/_routes.json'],
    });

    expect(Object.keys(assetManifest).sort()).toEqual(['/index.html']);
  });
});
