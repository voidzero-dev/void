import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { win32 } from 'pathslash';
import { describe, expect, it } from 'vite-plus/test';
import {
  parseRootWranglerConfig,
  renderCloudflareStaticEntry,
  stageCloudflareStaticAssets,
  writeCloudflareStaticDeployConfig,
} from '../../src/index.ts';
import { isPathInside } from '../../src/static.ts';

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

  it('updates target fields, detaches worker-only configuration, and preserves migration history', () => {
    const root = mkdtempSync(join(tmpdir(), 'void-static-config-'));
    const configPath = join(root, 'wrangler.jsonc');
    mkdirSync(join(root, 'dist'));
    writeFileSync(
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

    const raw = readFileSync(configPath, 'utf8');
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

  it('writes authored html_handling instead of the default fallback', () => {
    const root = mkdtempSync(join(tmpdir(), 'void-static-html-handling-'));
    const configPath = join(root, 'wrangler.jsonc');
    writeFileSync(configPath, '{}\n');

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

  it('writes the given run_worker_first and falls back to true', () => {
    const root = mkdtempSync(join(tmpdir(), 'void-static-run-worker-first-'));
    const configPath = join(root, 'wrangler.jsonc');
    writeFileSync(configPath, '{}\n');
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

  it('rejects duplicate keys before an edit can silently target the wrong member', () => {
    const root = mkdtempSync(join(tmpdir(), 'void-static-duplicate-'));
    const configPath = join(root, 'wrangler.jsonc');
    writeFileSync(configPath, '{"main":"first.mjs","main":"last.mjs"}\n');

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
    expect(readFileSync(configPath, 'utf8')).toBe('{"main":"first.mjs","main":"last.mjs"}\n');
  });

  it('preserves a UTF-8 BOM and fails closed rather than dropping nested comments', () => {
    const root = mkdtempSync(join(tmpdir(), 'void-static-comments-'));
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
    writeFileSync(configPath, '\uFEFF{"name":"old"}\n');
    writeCloudflareStaticDeployConfig(input);
    expect(readFileSync(configPath, 'utf8').startsWith('\uFEFF')).toBe(true);

    const commented = '{"queues":{"consumers":[/* keep */{"queue":"jobs"}]}}\n';
    writeFileSync(configPath, commented);
    expect(() => writeCloudflareStaticDeployConfig(input)).toThrow(/without dropping comment/);
    expect(readFileSync(configPath, 'utf8')).toBe(commented);
  });

  it('stages assets without routing files that the thin Worker already consumed', () => {
    const root = mkdtempSync(join(tmpdir(), 'void-static-assets-'));
    const sourceDirectory = join(root, 'public');
    const destinationDirectory = join(root, '.void/deploy/cloudflare/assets');
    mkdirSync(join(sourceDirectory, 'nested'), { recursive: true });
    writeFileSync(join(sourceDirectory, 'index.html'), '<h1>Home</h1>');
    writeFileSync(join(sourceDirectory, '_headers'), '/*\n  X-Test: yes\n');
    writeFileSync(join(sourceDirectory, '_redirects'), '/* /index.html 200\n');
    writeFileSync(join(sourceDirectory, '.assetsignore'), 'private/**\n');
    writeFileSync(join(sourceDirectory, 'nested/_redirects'), 'ordinary nested asset');

    stageCloudflareStaticAssets({ sourceDirectory, destinationDirectory });

    expect(readFileSync(join(destinationDirectory, 'index.html'), 'utf8')).toBe('<h1>Home</h1>');
    expect(readFileSync(join(destinationDirectory, '.assetsignore'), 'utf8')).toBe('private/**\n');
    expect(readFileSync(join(destinationDirectory, 'nested/_redirects'), 'utf8')).toBe(
      'ordinary nested asset',
    );
    expect(existsSync(join(destinationDirectory, '_headers'))).toBe(false);
    expect(existsSync(join(destinationDirectory, '_redirects'))).toBe(false);

    writeFileSync(join(destinationDirectory, 'stale.txt'), 'stale');
    stageCloudflareStaticAssets({ sourceDirectory, destinationDirectory });
    expect(existsSync(join(destinationDirectory, 'stale.txt'))).toBe(false);

    const headers = '/assets/app.js\n  Cache-Control: public, max-age=31536000, immutable\n';
    stageCloudflareStaticAssets({ sourceDirectory, destinationDirectory, headers });
    expect(readFileSync(join(destinationDirectory, '_headers'), 'utf8')).toBe(headers);
    expect(existsSync(join(destinationDirectory, '_redirects'))).toBe(false);
  });

  it.each(['assets/public', 'assets'])(
    'refuses a source at staging path %s without deleting it',
    (sourcePath) => {
      const root = mkdtempSync(join(tmpdir(), 'void-static-assets-'));
      const staging = join(root, '.void/deploy/cloudflare');
      const sourceDirectory = join(staging, sourcePath);
      const destinationDirectory = join(staging, 'assets');
      mkdirSync(sourceDirectory, { recursive: true });
      writeFileSync(join(sourceDirectory, 'index.html'), '<h1>Home</h1>');

      expect(() => stageCloudflareStaticAssets({ sourceDirectory, destinationDirectory })).toThrow(
        /overlaps the staging directory/,
      );
      expect(readFileSync(join(sourceDirectory, 'index.html'), 'utf8')).toBe('<h1>Home</h1>');
    },
  );

  it('refuses a symlinked source that resolves inside the staging directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'void-static-assets-'));
    const destinationDirectory = join(root, '.void/deploy/cloudflare/assets');
    const target = join(destinationDirectory, 'public');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'index.html'), '<h1>Home</h1>');
    const sourceDirectory = join(root, 'public');
    symlinkSync(target, sourceDirectory, 'junction');

    expect(() => stageCloudflareStaticAssets({ sourceDirectory, destinationDirectory })).toThrow(
      /overlaps the staging directory/,
    );
    expect(readFileSync(join(target, 'index.html'), 'utf8')).toBe('<h1>Home</h1>');
  });

  // macOS and Windows temp folders are usually case-insensitive; Linux CI's aren't, and there
  // `Assets` and `assets` are different folders that can't overlap.
  it.skipIf(!isCaseInsensitive(tmpdir()))(
    'refuses a source inside a differently cased staging directory without deleting it',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'void-static-assets-'));
      const sourceDirectory = join(root, '.void/deploy/cloudflare/Assets/public');
      const destinationDirectory = join(root, '.void/deploy/cloudflare/assets');
      mkdirSync(sourceDirectory, { recursive: true });
      writeFileSync(join(sourceDirectory, 'index.html'), '<h1>Home</h1>');

      expect(() => stageCloudflareStaticAssets({ sourceDirectory, destinationDirectory })).toThrow(
        /overlaps the staging directory/,
      );
      expect(readFileSync(join(sourceDirectory, 'index.html'), 'utf8')).toBe('<h1>Home</h1>');
    },
  );

  it('replaces a symlinked staging directory without following it into the source', () => {
    const root = mkdtempSync(join(tmpdir(), 'void-static-assets-'));
    const linked = join(root, 'linked');
    const sourceDirectory = join(linked, 'public');
    mkdirSync(sourceDirectory, { recursive: true });
    writeFileSync(join(sourceDirectory, 'index.html'), '<h1>Home</h1>');
    const destinationDirectory = join(root, '.void/deploy/cloudflare/assets');
    mkdirSync(join(root, '.void/deploy/cloudflare'), { recursive: true });
    symlinkSync(linked, destinationDirectory, 'junction');

    stageCloudflareStaticAssets({ sourceDirectory, destinationDirectory });

    expect(lstatSync(destinationDirectory).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(destinationDirectory, 'index.html'), 'utf8')).toBe('<h1>Home</h1>');
    expect(readFileSync(join(sourceDirectory, 'index.html'), 'utf8')).toBe('<h1>Home</h1>');
  });
  it('refuses a source that contains the staging directory without deleting or staging it', () => {
    const root = mkdtempSync(join(tmpdir(), 'void-static-assets-'));
    const destinationDirectory = join(root, '.void/deploy/cloudflare/assets');
    mkdirSync(destinationDirectory, { recursive: true });
    writeFileSync(join(destinationDirectory, 'previous.html'), 'previous');
    writeFileSync(join(root, 'index.html'), '<h1>Home</h1>');
    // An alias of the root, as /var and /private/var are on macOS, must not hide the overlap.
    const alias = join(mkdtempSync(join(tmpdir(), 'void-static-alias-')), 'root');
    symlinkSync(root, alias, 'junction');

    for (const sourceDirectory of [root, alias]) {
      expect(() => stageCloudflareStaticAssets({ sourceDirectory, destinationDirectory })).toThrow(
        /overlaps the staging directory/,
      );
      expect(readFileSync(join(root, 'index.html'), 'utf8')).toBe('<h1>Home</h1>');
      expect(readFileSync(join(destinationDirectory, 'previous.html'), 'utf8')).toBe('previous');
      expect(existsSync(join(destinationDirectory, 'index.html'))).toBe(false);
    }
  });

  it('refuses alternating production and preview deploys of a project root', () => {
    const root = mkdtempSync(join(tmpdir(), 'void-static-assets-'));
    writeFileSync(join(root, 'index.html'), '<h1>Home</h1>');
    const targets = ['cloudflare', 'cloudflare-preview', 'cloudflare'];

    for (const target of targets) {
      const destinationDirectory = join(root, '.void/deploy', target, 'assets');
      expect(() =>
        stageCloudflareStaticAssets({ sourceDirectory: root, destinationDirectory }),
      ).toThrow(/overlaps the staging directory/);
    }
    for (const target of targets) {
      expect(existsSync(join(root, '.void/deploy', target, 'assets'))).toBe(false);
    }
    expect(readFileSync(join(root, 'index.html'), 'utf8')).toBe('<h1>Home</h1>');
  });

  it.each([
    ['C:/site', 'C:/site', true],
    ['C:/site', 'C:/site/public', true],
    ['C:/site', 'c:/SITE/public', true],
    ['C:/site/public', 'C:/site', false],
    ['C:/site', 'C:/site-public', false],
    ['C:/proj/.void/deploy/cloudflare/assets', 'D:/site', false],
    ['D:/site', 'C:/proj/.void/deploy/cloudflare/assets', false],
  ])('treats Windows path %s as containing %s: %s', (directory, path, expected) => {
    expect(isPathInside(directory, path, win32)).toBe(expected);
  });
});

function isCaseInsensitive(directory: string): boolean {
  const probe = mkdtempSync(join(directory, 'void-case-probe-'));
  try {
    return existsSync(join(directory, basename(probe).toUpperCase()));
  } finally {
    rmSync(probe, { recursive: true });
  }
}
