import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import {
  parseRootWranglerConfig,
  renderCloudflareStaticEntry,
  stageCloudflareStaticAssets,
  writeCloudflareStaticDeployConfig,
} from '../../src/index.ts';

describe('Cloudflare static deployment', () => {
  it.each([true, false, undefined])(
    'preserves alwaysUseHttps %s in the generated entry',
    (alwaysUseHttps) => {
      const entry = renderCloudflareStaticEntry({ alwaysUseHttps });
      if (alwaysUseHttps === undefined) {
        expect(entry).not.toContain('alwaysUseHttps');
      } else {
        expect(entry).toContain(`"alwaysUseHttps":${alwaysUseHttps}`);
      }
    },
  );
  it('renders one deterministic shared-runtime entry', () => {
    expect(
      renderCloudflareStaticEntry({
        redirectRules: [{ source: '/old', destination: '/new', status: 301 }],
      }),
    ).toBe(
      `import { createStaticEdgeHandler } from "@void/edge";\n` +
        `export default createStaticEdgeHandler({"redirectRules":[{"source":"/old","destination":"/new","status":301}]});\n`,
    );
  });

  it('passes an authored metadata binding to the native static readiness handler', () => {
    expect(renderCloudflareStaticEntry({ versionMetadataBinding: 'APP_VERSION' })).toContain(
      '"versionMetadataBinding":"APP_VERSION"',
    );
    expect(renderCloudflareStaticEntry({})).not.toContain('versionMetadataBinding');
  });

  it('updates target fields, detaches worker-only configuration, and preserves migration history', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-static-config-'));
    const configPath = join(root, 'wrangler.jsonc');
    await mkdir(join(root, 'dist'));
    await writeFile(
      configPath,
      `{
  // keep this comment
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Room"] }],
  "durable_objects": { "bindings": [{ "name": "ROOM", "class_name": "Room" }] },
  "queues": {
    "producers": [{ "binding": "JOBS", "queue": "jobs" }],
    "consumers": [{ "queue": "jobs" }]
  },
  "triggers": { "crons": ["0 * * * *"] },
  "containers": [{ "class_name": "Sandbox" }],
  "workflows": [{ "binding": "FLOW", "class_name": "Workflow" }],
  "no_bundle": true,
  "assets": { "experimental_serve_directly": false }
}\n`,
    );

    const input = {
      configPath,
      name: 'my-site',
      accountId: 'account-id',
      main: '.void/deploy/cloudflare/edge.mjs',
      assetsDirectory: 'dist',
      compatibilityDate: '2026-09-11',
      assetConfig: { not_found_handling: 'single-page-application' as const },
    };
    expect(writeCloudflareStaticDeployConfig(input)).toBe(true);
    expect(writeCloudflareStaticDeployConfig(input)).toBe(false);

    const raw = await readFile(configPath, 'utf8');
    expect(raw).toContain('// keep this comment');
    const parsed = parseRootWranglerConfig(configPath);
    expect(parsed).toMatchObject({
      name: 'my-site',
      account_id: 'account-id',
      main: '.void/deploy/cloudflare/edge.mjs',
      compatibility_date: '2026-09-11',
      no_bundle: false,
      migrations: [{ tag: 'v1', new_sqlite_classes: ['Room'] }],
      durable_objects: { bindings: [] },
      queues: { producers: [], consumers: [] },
      triggers: { crons: [] },
      containers: [],
      workflows: [],
      assets: {
        directory: 'dist',
        binding: 'ASSETS',
        run_worker_first: true,
        not_found_handling: 'single-page-application',
        html_handling: 'auto-trailing-slash',
        experimental_serve_directly: false,
      },
    });
  });

  it('writes authored html_handling instead of the default fallback', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-static-html-handling-'));
    const configPath = join(root, 'wrangler.jsonc');
    await writeFile(configPath, '{}\n');

    writeCloudflareStaticDeployConfig({
      configPath,
      name: 'site',
      accountId: 'account-id',
      main: 'static.mjs',
      assetsDirectory: 'dist',
      compatibilityDate: '2026-09-11',
      assetConfig: { not_found_handling: '404-page', html_handling: 'drop-trailing-slash' },
    });

    expect(parseRootWranglerConfig(configPath).assets).toMatchObject({
      html_handling: 'drop-trailing-slash',
    });
  });

  it('writes the given run_worker_first and falls back to true', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-static-run-worker-first-'));
    const configPath = join(root, 'wrangler.jsonc');
    await writeFile(configPath, '{}\n');
    const input = {
      configPath,
      name: 'site',
      accountId: 'account-id',
      main: 'static.mjs',
      assetsDirectory: 'dist',
      compatibilityDate: '2026-09-11',
    };

    writeCloudflareStaticDeployConfig({
      ...input,
      assetConfig: { not_found_handling: '404-page', run_worker_first: ['/__void', '/__void/*'] },
    });
    expect(parseRootWranglerConfig(configPath).assets).toMatchObject({
      run_worker_first: ['/__void', '/__void/*'],
    });

    writeCloudflareStaticDeployConfig({
      ...input,
      assetConfig: { not_found_handling: '404-page' },
    });
    expect(parseRootWranglerConfig(configPath).assets).toMatchObject({ run_worker_first: true });
  });

  it('rejects duplicate keys before an edit can silently target the wrong member', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-static-duplicate-'));
    const configPath = join(root, 'wrangler.jsonc');
    await writeFile(configPath, '{"main":"first.mjs","main":"last.mjs"}\n');

    expect(() =>
      writeCloudflareStaticDeployConfig({
        configPath,
        name: 'site',
        accountId: 'account-id',
        main: 'static.mjs',
        assetsDirectory: 'dist',
        compatibilityDate: '2026-09-11',
        assetConfig: { not_found_handling: 'none' },
      }),
    ).toThrow(/duplicate key "main"/);
    expect(await readFile(configPath, 'utf8')).toBe('{"main":"first.mjs","main":"last.mjs"}\n');
  });

  it('preserves a UTF-8 BOM and fails closed rather than dropping nested comments', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-static-comments-'));
    const configPath = join(root, 'wrangler.jsonc');
    const input = {
      configPath,
      name: 'site',
      accountId: 'account-id',
      main: 'static.mjs',
      assetsDirectory: 'dist',
      compatibilityDate: '2026-09-11',
      assetConfig: { not_found_handling: 'none' as const },
    };
    await writeFile(configPath, '\uFEFF{"name":"old"}\n');
    writeCloudflareStaticDeployConfig(input);
    expect((await readFile(configPath, 'utf8')).startsWith('\uFEFF')).toBe(true);

    const commented = '{"queues":{"consumers":[/* keep */{"queue":"jobs"}]}}\n';
    await writeFile(configPath, commented);
    expect(() => writeCloudflareStaticDeployConfig(input)).toThrow(/without dropping comment/);
    expect(await readFile(configPath, 'utf8')).toBe(commented);
  });

  it('stages assets without routing files that the thin Worker already consumed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-static-assets-'));
    const sourceDirectory = join(root, 'public');
    const destinationDirectory = join(root, '.void/deploy/cloudflare/assets');
    await mkdir(join(sourceDirectory, 'nested'), { recursive: true });
    await writeFile(join(sourceDirectory, 'index.html'), '<h1>Home</h1>');
    await writeFile(join(sourceDirectory, '_headers'), '/*\n  X-Test: yes\n');
    await writeFile(join(sourceDirectory, '_redirects'), '/* /index.html 200\n');
    await writeFile(join(sourceDirectory, '.assetsignore'), 'private/**\n');
    await writeFile(join(sourceDirectory, 'nested/_redirects'), 'ordinary nested asset');

    stageCloudflareStaticAssets({ sourceDirectory, destinationDirectory });

    expect(await readFile(join(destinationDirectory, 'index.html'), 'utf8')).toBe('<h1>Home</h1>');
    expect(await readFile(join(destinationDirectory, '.assetsignore'), 'utf8')).toBe(
      'private/**\n',
    );
    expect(await readFile(join(destinationDirectory, 'nested/_redirects'), 'utf8')).toBe(
      'ordinary nested asset',
    );
    expect(await pathExists(join(destinationDirectory, '_headers'))).toBe(false);
    expect(await pathExists(join(destinationDirectory, '_redirects'))).toBe(false);

    await writeFile(join(destinationDirectory, 'stale.txt'), 'stale');
    stageCloudflareStaticAssets({ sourceDirectory, destinationDirectory });
    expect(await pathExists(join(destinationDirectory, 'stale.txt'))).toBe(false);

    const headers = '/assets/app.js\n  Cache-Control: public, max-age=31536000, immutable\n';
    stageCloudflareStaticAssets({ sourceDirectory, destinationDirectory, headers });
    expect(await readFile(join(destinationDirectory, '_headers'), 'utf8')).toBe(headers);
    expect(await pathExists(join(destinationDirectory, '_redirects'))).toBe(false);
  });

  it('leaves out the files the caller excludes, by path relative to the source', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-static-assets-'));
    const sourceDirectory = join(root, 'public');
    const destinationDirectory = join(root, '.void/deploy/cloudflare/assets');
    await mkdir(join(sourceDirectory, 'docs/.git'), { recursive: true });
    await Promise.all([
      writeFile(join(sourceDirectory, 'index.html'), '<h1>Home</h1>'),
      writeFile(join(sourceDirectory, 'docs/index.html'), '<h1>Docs</h1>'),
      writeFile(join(sourceDirectory, 'docs/.git/HEAD'), 'ref: refs/heads/main'),
    ]);
    const seen: Array<string> = [];

    stageCloudflareStaticAssets({
      sourceDirectory,
      destinationDirectory,
      exclude: (path) => {
        seen.push(path);
        return path === 'docs/.git';
      },
    });

    expect(seen.sort()).toEqual(['docs', 'docs/.git', 'docs/index.html', 'index.html']);
    expect(await pathExists(join(destinationDirectory, 'docs/index.html'))).toBe(true);
    expect(await pathExists(join(destinationDirectory, 'docs/.git'))).toBe(false);
  });
});
