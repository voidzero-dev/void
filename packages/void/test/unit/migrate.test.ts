import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { migrateLegacyVoidConfig, runMigrateCommand } from '../../src/cli/migrate.ts';
import { renderDeploySeedConfig } from '../../src/config-write.ts';
import { readConfig } from '../../src/config.ts';

const root = await packageFixturePath(import.meta.dirname, '.tmp-migrate-test');

async function setup(config: string): Promise<void> {
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'void.json'), config);
}

afterEach(async () => await rm(root, { recursive: true, force: true }));

describe('void migrate build output ignores', () => {
  async function typedProject(): Promise<void> {
    await setup('{}');
    await rm(join(root, 'void.json'));
    await writeFile(join(root, 'void.config.ts'), 'export default {};\n');
  }

  it('adds the ignore to an already migrated project and leaves it unchanged on reruns', async () => {
    await typedProject();
    await runMigrateCommand(root);
    const path = join(root, '.gitignore');
    expect(await readFile(path, 'utf8')).toBe('.cloudflare\n');
    const before = await stat(path);
    await runMigrateCommand(root);
    expect(await readFile(path, 'utf8')).toBe('.cloudflare\n');
    expect((await stat(path)).mtimeMs).toBe(before.mtimeMs);
  });

  it.each(['\n', '\r\n'] as const)(
    'preserves existing rules and %j line endings, including an unterminated last line',
    async (newline) => {
      await typedProject();
      const path = join(root, '.gitignore');
      const original = `# Project rules${newline}node_modules/${newline}!important.log`;
      await writeFile(path, original);
      await runMigrateCommand(root);
      expect(await readFile(path, 'utf8')).toBe(`${original}${newline}.cloudflare${newline}`);
    },
  );

  it.each(['.cloudflare', '/.cloudflare', '.cloudflare/', '/.cloudflare/'])(
    'does not rewrite an existing %s entry',
    async (entry) => {
      await typedProject();
      const path = join(root, '.gitignore');
      const original = `# Keep these rules\r\n${entry}\r\n`;
      await writeFile(path, original);
      await runMigrateCommand(root);
      expect(await readFile(path, 'utf8')).toBe(original);
    },
  );

  it('adds the ignore after migrating legacy settings', async () => {
    await setup('{}');
    await runMigrateCommand(root);
    expect(await readFile(join(root, '.gitignore'), 'utf8')).toBe(
      '.void-wrangler.jsonc\n.cloudflare\n',
    );
  });

  it('preserves CRLF rules while migrating legacy settings', async () => {
    await setup('{}');
    const path = join(root, '.gitignore');
    await writeFile(path, '# Keep me\r\nnode_modules');
    await runMigrateCommand(root);
    expect(await readFile(path, 'utf8')).toBe(
      '# Keep me\r\nnode_modules\r\n.void-wrangler.jsonc\r\n.cloudflare\r\n',
    );
  });

  it.each(['# .cloudflare', '!.cloudflare', '.cloudflare-other'])(
    'keeps %s while adding the output ignore',
    async (rule) => {
      await typedProject();
      const path = join(root, '.gitignore');
      await writeFile(path, `${rule}\n`);
      await runMigrateCommand(root);
      expect(await readFile(path, 'utf8')).toBe(`${rule}\n.cloudflare\n`);
    },
  );

  it('leaves ignore rules untouched if configuration migration fails', async () => {
    await setup('{broken');
    const path = join(root, '.gitignore');
    await writeFile(path, '# Keep me\n');
    await expect(runMigrateCommand(root)).rejects.toThrow('Invalid JSON');
    expect(await readFile(path, 'utf8')).toBe('# Keep me\n');
  });
});

describe('migrateLegacyVoidConfig', () => {
  it('preserves config values and keeps the original bytes in a backup', async () => {
    const original =
      '{\n  "$schema": "./node_modules/void/schema.json",\n  "routing": { "isr": true },\n  "worker": { "compatibility_date": "2026-02-24" }\n}\n';
    await setup(original);

    expect(migrateLegacyVoidConfig(root)).toBe(true);
    expect(await pathExists(join(root, 'void.json'))).toBe(false);
    expect(readConfig(root)).toEqual({
      routing: { isr: true },
      worker: { compatibility_date: '2026-02-24' },
    });
    expect(await readFile(join(root, '.void/config-migration/void.json'), 'utf8')).toBe(original);
    expect(await readFile(join(root, '.gitignore'), 'utf8')).toBe('.void-wrangler.jsonc\n');
    expect(migrateLegacyVoidConfig(root)).toBe(false);
  });

  it('recovers the fallback void.json emitted by an older installed plugin after migration', async () => {
    await setup('{"head":{"title":"Blog"},"worker":{"compatibility_date":"2025-12-17"}}');
    migrateLegacyVoidConfig(root);
    await writeFile(join(root, 'void.json'), '{"worker":{"compatibility_date":"2026-02-24"}}\n');

    expect(migrateLegacyVoidConfig(root)).toBe(true);
    expect(await pathExists(join(root, 'void.json'))).toBe(false);
    expect(readConfig(root).head?.title).toBe('Blog');
  });

  it('preserves a conflicting legacy config rather than treating it as generated', async () => {
    await setup('{"head":{"title":"Blog"}}');
    migrateLegacyVoidConfig(root);
    await writeFile(
      join(root, 'void.json'),
      '{"head":{"title":"Changed"},"worker":{"compatibility_date":"2026-02-24"}}\n',
    );

    expect(() => migrateLegacyVoidConfig(root)).toThrow('differ');
    expect(await pathExists(join(root, 'void.json'))).toBe(true);
  });

  it('leaves invalid JSON untouched', async () => {
    await setup('{broken');
    expect(() => migrateLegacyVoidConfig(root)).toThrow('Invalid JSON');
    expect(await readFile(join(root, 'void.json'), 'utf8')).toBe('{broken');
  });

  it.each([
    ['authored', "export default { target: 'bun' };\n"],
    ['deploy-generated', renderDeploySeedConfig({ cloudflare: { name: 'site' } })],
  ])('gives recovery instructions for an existing %s typed config', async (_kind, source) => {
    await setup('{"target":"node"}');
    await writeFile(join(root, 'void.config.ts'), source);
    expect(() => migrateLegacyVoidConfig(root)).toThrow(
      'Rename it to a backup, run `void migrate`, then merge your saved settings into the new file and keep the migrated resource IDs.',
    );
    expect(await readFile(join(root, 'void.config.ts'), 'utf8')).toBe(source);
    expect(await readFile(join(root, 'void.json'), 'utf8')).toBe('{"target":"node"}');
  });

  it('asks to move legacy settings into the typed config when a provisioned lock exists', async () => {
    await setup('{}');
    await rm(join(root, 'void.json'));
    const typed = 'export default { cloudflare: { name: "existing" } };\n';
    const source = { name: 'existing' };
    const resolved = {
      ...source,
      kv_namespaces: [{ binding: 'KV', id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }],
    };
    const legacy = JSON.stringify(resolved);
    const lock = JSON.stringify({ version: 1, source, resolved, text: legacy });
    await writeFile(join(root, 'void.config.ts'), typed);
    await writeFile(join(root, 'wrangler.jsonc'), legacy);
    await writeFile(join(root, 'void.lock.json'), lock);

    expect(() => migrateLegacyVoidConfig(root)).toThrow(
      'migrate: void.config.ts already exists. Move the legacy settings into it before deleting the old files.',
    );
    expect(await readFile(join(root, 'void.config.ts'), 'utf8')).toBe(typed);
    expect(await readFile(join(root, 'wrangler.jsonc'), 'utf8')).toBe(legacy);
    expect(await readFile(join(root, 'void.lock.json'), 'utf8')).toBe(lock);
  });

  it('finishes an interrupted migration if the typed config matches', async () => {
    await setup('{"target":"node"}');
    migrateLegacyVoidConfig(root);
    await writeFile(join(root, 'void.json'), '{"target":"node"}');

    expect(migrateLegacyVoidConfig(root)).toBe(true);
    expect(await pathExists(join(root, 'void.json'))).toBe(false);
    expect(readConfig(root).target).toBe('node');
  });

  it('moves complete Wrangler JSONC settings into typed config and a checked-in lock', async () => {
    await setup('{"routing":{"isr":false}}');
    const original =
      '// keep this provenance\n{ "name": "existing", "account_id": "123", "vars": { "CUSTOM": "yes" }, "d1_databases": [{ "binding": "DB", "database_name": "app", "database_id": "abc" }], "routes": [{ "pattern": "example.com/*", "zone_name": "example.com" }], "future_field": { "custom": true }, }\n';
    await writeFile(join(root, 'wrangler.jsonc'), original);

    expect(migrateLegacyVoidConfig(root)).toBe(true);
    expect(readConfig(root).cloudflare).toEqual({
      name: 'existing',
      account_id: '123',
      vars: { CUSTOM: 'yes' },
      d1_databases: [{ binding: 'DB', database_name: 'app', database_id: 'abc' }],
      routes: [{ pattern: 'example.com/*', zone_name: 'example.com' }],
      future_field: { custom: true },
    });
    expect(await pathExists(join(root, 'wrangler.jsonc'))).toBe(false);
    expect(await readFile(join(root, '.void/config-migration/wrangler.jsonc'), 'utf8')).toBe(
      original,
    );
    expect(JSON.parse(await readFile(join(root, 'void.lock.json'), 'utf8')).text).toBe(original);
  });

  it('migrates a Wrangler-only project and rejects duplicate JSONC keys', async () => {
    await setup('{}');
    await rm(join(root, 'void.json'));
    await writeFile(join(root, 'wrangler.json'), '{"name":"existing"}');
    expect(migrateLegacyVoidConfig(root)).toBe(true);
    expect(readConfig(root).cloudflare?.name).toBe('existing');

    await setup('{}');
    await writeFile(join(root, 'wrangler.jsonc'), '{"name":"one", "name":"two"}');
    expect(() => migrateLegacyVoidConfig(root)).toThrow('Duplicate key');
    expect(await pathExists(join(root, 'void.json'))).toBe(true);
    expect(await pathExists(join(root, 'wrangler.jsonc'))).toBe(true);
  });

  it('leaves an already typed project with dynamic adapter options alone', async () => {
    await setup('{}');
    await rm(join(root, 'void.json'));
    const typed = 'export default { cloudflare: { name: "app" } };\n';
    const adapter =
      'import cloudflare from "@astrojs/cloudflare"; const options = { configPath: "./.void-wrangler.jsonc" }; export default { adapter: cloudflare(options) };\n';
    await writeFile(join(root, 'void.config.ts'), typed);
    await writeFile(join(root, 'astro.config.ts'), adapter);

    expect(migrateLegacyVoidConfig(root)).toBe(false);
    expect(await readFile(join(root, 'void.config.ts'), 'utf8')).toBe(typed);
    expect(await readFile(join(root, 'astro.config.ts'), 'utf8')).toBe(adapter);
  });

  it('removes an implicit deploy pointer left by a pre-migration build', async () => {
    await setup('{}');
    const pointerDir = join(root, '.wrangler', 'deploy');
    await mkdir(pointerDir, { recursive: true });
    const pointer = '{"configPath":"../../dist/ssr/wrangler.json"}';
    await writeFile(join(pointerDir, 'config.json'), pointer);

    expect(migrateLegacyVoidConfig(root)).toBe(true);
    expect(await pathExists(join(pointerDir, 'config.json'))).toBe(false);
    expect(await readFile(join(root, '.void', 'preview-deploy-config.json'), 'utf8')).toBe(pointer);

    await writeFile(join(pointerDir, 'config.json'), pointer);
    expect(migrateLegacyVoidConfig(root)).toBe(false);
    expect(await pathExists(join(pointerDir, 'config.json'))).toBe(false);
  });
});
