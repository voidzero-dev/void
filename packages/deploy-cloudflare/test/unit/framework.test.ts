import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { parseRootWranglerConfig, writeCloudflareFrameworkDeployConfig } from '../../src/index.ts';

describe('Cloudflare framework deployment', () => {
  it.each([undefined, 'AUTHORED_VERSION'])(
    'adds native readiness metadata without overwriting an existing binding (%s)',
    async (authored) => {
      const root = await mkdtemp(join(tmpdir(), 'void-framework-metadata-'));
      const configPath = join(root, 'wrangler.jsonc');
      await writeFile(
        configPath,
        JSON.stringify(authored ? { version_metadata: { binding: authored } } : {}),
      );
      const input = {
        configPath,
        deployPointerPath: join(root, '.wrangler/deploy/config.json'),
        name: 'framework-app',
        accountId: 'account-id',
        main: 'dist/worker.js',
        assetsDirectory: 'dist/assets',
        compatibilityDate: '2026-09-11',
        versionMetadataBinding: '__VOID_VERSION_METADATA',
      };
      writeCloudflareFrameworkDeployConfig(input);
      expect(parseRootWranglerConfig(configPath).version_metadata).toEqual({
        binding: authored ?? '__VOID_VERSION_METADATA',
      });
      expect(writeCloudflareFrameworkDeployConfig(input)).toBe(false);
    },
  );

  it('preserves root state and points Wrangler at the standalone Worker', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-framework-config-'));
    const configPath = join(root, 'wrangler.jsonc');
    const pointerPath = join(root, '.wrangler/deploy/config.json');
    const assetsDirectory = '.svelte-kit/cloudflare';
    await mkdir(join(root, assetsDirectory), { recursive: true });
    await writeFile(join(root, assetsDirectory, '.assetsignore'), '# framework rule\n.keep-out\n');
    await writeFile(
      configPath,
      `{
  // retain operator context
  "compatibility_flags": ["custom-flag"],
  "secrets": { "required": ["MANUAL_SECRET"] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Room"] }],
  "kv_namespaces": [{ "binding": "KV", "id": "abc" }]
}\n`,
    );

    const input = {
      configPath,
      deployPointerPath: pointerPath,
      name: 'my-sveltekit-app',
      accountId: 'account-id',
      main: '.svelte-kit/cloudflare/_worker.js',
      assetsDirectory,
      compatibilityDate: '2026-09-11',
      compatibilityFlags: ['nodejs_als'],
      assetsIgnore: ['_worker.js', '_routes.json'],
      crons: ['0 * * * *'],
      requiredSecrets: ['API_TOKEN', 'MANUAL_SECRET'],
    };
    expect(writeCloudflareFrameworkDeployConfig(input)).toBe(true);
    expect(writeCloudflareFrameworkDeployConfig(input)).toBe(false);

    const raw = await readFile(configPath, 'utf8');
    expect(raw).toContain('// retain operator context');
    expect(parseRootWranglerConfig(configPath)).toMatchObject({
      name: 'my-sveltekit-app',
      account_id: 'account-id',
      main: '.svelte-kit/cloudflare/_worker.js',
      compatibility_date: '2026-09-11',
      compatibility_flags: ['custom-flag', 'nodejs_als'],
      no_bundle: false,
      migrations: [{ tag: 'v1', new_sqlite_classes: ['Room'] }],
      kv_namespaces: [{ binding: 'KV', id: 'abc' }],
      assets: {
        directory: assetsDirectory,
        binding: 'ASSETS',
        run_worker_first: true,
        not_found_handling: 'none',
      },
      triggers: { crons: ['0 * * * *'] },
      secrets: { required: ['MANUAL_SECRET', 'API_TOKEN'] },
    });
    expect(JSON.parse(await readFile(pointerPath, 'utf8'))).toEqual({
      configPath: '../../wrangler.jsonc',
      auxiliaryWorkers: [],
    });
    expect(await readFile(join(root, assetsDirectory, '.assetsignore'), 'utf8')).toBe(
      '# framework rule\n.keep-out\n_worker.js\n_routes.json\n',
    );
  });

  it.each([[['/__void', '/__void/*']], [false]])(
    'writes the given run_worker_first over the value an earlier deploy wrote (%j)',
    async (runWorkerFirst) => {
      const root = await mkdtemp(join(tmpdir(), 'void-framework-config-'));
      const configPath = join(root, 'wrangler.jsonc');
      await writeFile(
        configPath,
        JSON.stringify({ assets: { run_worker_first: true, not_found_handling: 'none' } }),
      );
      const input = {
        configPath,
        deployPointerPath: join(root, '.wrangler/deploy/config.json'),
        name: 'framework-app',
        accountId: 'account-id',
        main: 'dist/server/entry.mjs',
        assetsDirectory: 'dist/client',
        compatibilityDate: '2026-09-11',
        runWorkerFirst,
      };
      expect(writeCloudflareFrameworkDeployConfig(input)).toBe(true);
      expect(writeCloudflareFrameworkDeployConfig(input)).toBe(false);
      expect(parseRootWranglerConfig(configPath).assets).toEqual({
        run_worker_first: runWorkerFirst,
        not_found_handling: 'none',
        directory: 'dist/client',
        binding: 'ASSETS',
      });
    },
  );

  it.each([
    [undefined, { binding: 'BROWSER' }, undefined],
    [undefined, { binding: 'RENDERER' }, 'RENDERER'],
    [{ binding: 'BROWSER', remote: true }, { binding: 'BROWSER' }, undefined],
  ])(
    'adds the inferred Browser Run binding only when none is declared (%j)',
    async (authored, browser, runtimeVar) => {
      const root = await mkdtemp(join(tmpdir(), 'void-framework-browser-'));
      const configPath = join(root, 'wrangler.jsonc');
      await writeFile(configPath, JSON.stringify(authored ? { browser: authored } : {}));
      const input = {
        configPath,
        deployPointerPath: join(root, '.wrangler/deploy/config.json'),
        name: 'framework-app',
        accountId: 'account-id',
        main: 'dist/worker.js',
        assetsDirectory: 'dist/assets',
        compatibilityDate: '2026-09-11',
        browser,
      };
      writeCloudflareFrameworkDeployConfig(input);
      const config = parseRootWranglerConfig(configPath);
      expect(config.browser).toEqual(authored ?? browser);
      expect((config.vars as Record<string, unknown> | undefined)?.__VOID_BROWSER_BINDING).toBe(
        runtimeVar,
      );
      expect(writeCloudflareFrameworkDeployConfig(input)).toBe(false);
    },
  );

  it('removes stale cron schedules when the current source has none', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-framework-config-'));
    const configPath = join(root, 'wrangler.jsonc');
    const pointerPath = join(root, '.wrangler/deploy/config.json');
    await mkdir(join(root, 'dist/assets'), { recursive: true });
    await writeFile(
      configPath,
      JSON.stringify({ triggers: { crons: ['0 * * * *'] } }, null, 2) + '\n',
    );

    writeCloudflareFrameworkDeployConfig({
      configPath,
      deployPointerPath: pointerPath,
      name: 'framework-app',
      accountId: 'account-id',
      main: 'dist/worker.js',
      assetsDirectory: 'dist/assets',
      compatibilityDate: '2026-09-11',
      crons: [],
    });

    expect(parseRootWranglerConfig(configPath)).toMatchObject({ triggers: { crons: [] } });
  });

  it('rejects a malformed existing secrets.required field without writing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-framework-config-'));
    const configPath = join(root, 'wrangler.jsonc');
    const pointerPath = join(root, '.wrangler/deploy/config.json');
    const original = '{ "secrets": { "required": "API_TOKEN" } }\n';
    await writeFile(configPath, original);

    expect(() =>
      writeCloudflareFrameworkDeployConfig({
        configPath,
        deployPointerPath: pointerPath,
        name: 'framework-app',
        accountId: 'account-id',
        main: 'dist/worker.js',
        assetsDirectory: 'dist/assets',
        compatibilityDate: '2026-09-11',
        requiredSecrets: ['API_TOKEN'],
      }),
    ).toThrow('malformed secrets.required');
    expect(await readFile(configPath, 'utf8')).toBe(original);
  });
});
