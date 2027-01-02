import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { toSlash } from 'pathslash';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { writeProvisionedWranglerConfig } from '../../src/cli/wrangler.ts';
import {
  materializeCloudflareConfig,
  persistCloudflareConfig,
  readCloudflareConfig,
  restoreCloudflarePreviewPointer,
  seedCloudflareConfig,
  stashCloudflareDeployPointer,
} from '../../src/cloudflare-config.ts';

const root = await packageFixturePath(import.meta.dirname, '.tmp-cloudflare-config-test');

async function config(source: string): Promise<void> {
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'void.config.ts'), source);
}

afterEach(async () => await rm(root, { recursive: true, force: true }));

describe('materializeCloudflareConfig', () => {
  it('stashes a build deploy pointer for preview and restores it only when needed', async () => {
    await config('export default {};\n');
    const directory = join(root, '.wrangler', 'deploy');
    await mkdir(directory, { recursive: true });
    const pointer = join(directory, 'config.json');
    const original = '{"configPath":"../../dist/ssr/wrangler.json"}';
    await writeFile(pointer, original);
    stashCloudflareDeployPointer(root);
    expect(await pathExists(pointer)).toBe(false);
    expect(restoreCloudflarePreviewPointer(root)).toBe(true);
    expect(await readFile(pointer, 'utf8')).toBe(original);
  });

  it('passes through custom Cloudflare settings and keeps the generated file outside Wrangler discovery', async () => {
    await config(
      'export default { cloudflare: { name: "app", vars: { FOO: "bar" }, limits: { cpu_ms: 50 } } };\n',
    );
    const path = materializeCloudflareConfig(root);
    expect(path).toBe(toSlash(join(root, '.void-wrangler.jsonc')));
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
      name: 'app',
      vars: { FOO: 'bar' },
      limits: { cpu_ms: 50 },
    });
    expect(await pathExists(join(root, 'wrangler.jsonc'))).toBe(false);
    expect(await pathExists(join(root, 'void.lock.json'))).toBe(false);
  });

  it('gives tools a stand-in stream but keeps the one in the lock file', async () => {
    await config("export default { cloudflare: { pipelines: [{ binding: 'EVENTS' }] } };\n");
    const written = async (path: string) => JSON.parse(await readFile(path, 'utf8')) as object;
    const path = materializeCloudflareConfig(root);
    const standIn = { pipelines: [{ binding: 'EVENTS', stream: 'void-platform-stream' }] };
    expect(await written(path)).toEqual(standIn);
    persistCloudflareConfig(root);
    expect(await pathExists(join(root, 'void.lock.json'))).toBe(false);

    const source = { pipelines: [{ binding: 'EVENTS' }] };
    const resolved = { pipelines: [{ binding: 'EVENTS', stream: 'real' }] };
    const lock = { version: 1, source, resolved, text: `${JSON.stringify(resolved, null, 2)}\n` };
    await writeFile(join(root, 'void.lock.json'), JSON.stringify(lock));
    expect(readCloudflareConfig(root)).toEqual(resolved);
    expect(await written(materializeCloudflareConfig(root))).toEqual(resolved);
    persistCloudflareConfig(root);
    expect(await written(join(root, 'void.lock.json'))).toEqual(lock);
  });

  it('retains provisioned fields while explicit authored changes win', async () => {
    await config('export default { cloudflare: { name: "app", vars: { FOO: "old" } } };\n');
    const path = materializeCloudflareConfig(root);
    await writeFile(
      path,
      JSON.stringify({ name: 'app', account_id: '123', vars: { FOO: 'old', GENERATED: 'yes' } }),
    );
    persistCloudflareConfig(root);
    await writeFile(
      join(root, 'void.config.ts'),
      'export default { cloudflare: { name: "new", vars: { FOO: "new" } } };\n',
    );
    expect(JSON.parse(await readFile(materializeCloudflareConfig(root), 'utf8'))).toEqual({
      name: 'new',
      account_id: '123',
      vars: { FOO: 'new', GENERATED: 'yes' },
    });
  });

  it('reads the merged settings without writing generated files', async () => {
    await config('export default { cloudflare: { name: "app", vars: { FOO: "old" } } };\n');
    const path = materializeCloudflareConfig(root);
    await writeFile(path, JSON.stringify({ name: 'app', account_id: '123', vars: { FOO: 'old' } }));
    persistCloudflareConfig(root);
    await rm(path);
    const lock = await readFile(join(root, 'void.lock.json'), 'utf8');
    await writeFile(
      join(root, 'void.config.ts'),
      'export default { cloudflare: { name: "app", vars: { FOO: "new" } } };\n',
    );

    expect(readCloudflareConfig(root)).toEqual({
      name: 'app',
      account_id: '123',
      vars: { FOO: 'new' },
    });
    expect(await pathExists(path)).toBe(false);
    expect(await readFile(join(root, 'void.lock.json'), 'utf8')).toBe(lock);
  });

  it('retains provisioned bindings when authored binding arrays change', async () => {
    await config(
      'export default { cloudflare: { d1_databases: [{ binding: "CUSTOM", database_id: "old" }] } };\n',
    );
    const path = materializeCloudflareConfig(root);
    await writeFile(
      path,
      JSON.stringify({
        d1_databases: [
          { binding: 'CUSTOM', database_id: 'old' },
          { binding: 'DB', database_id: 'provisioned-id' },
        ],
      }),
    );
    persistCloudflareConfig(root);
    await writeFile(
      join(root, 'void.config.ts'),
      'export default { cloudflare: { d1_databases: [{ binding: "CUSTOM", database_id: "new" }] } };\n',
    );
    expect(
      JSON.parse(await readFile(materializeCloudflareConfig(root), 'utf8')).d1_databases,
    ).toEqual([
      { binding: 'CUSTOM', database_id: 'new' },
      { binding: 'DB', database_id: 'provisioned-id' },
    ]);
  });

  it('restores exact JSONC provenance from a migration seed', async () => {
    await config('export default { cloudflare: { name: "app" } };\n');
    const raw =
      '// void:published-traffic:v1:eyJ3b3JrZXJzX2RldiI6ZmFsc2UsInByZXZpZXdfdXJscyI6ZmFsc2UsInJvdXRlcyI6W119\n{ "name": "app" }\n';
    seedCloudflareConfig(root, { name: 'app' }, raw);
    expect(await readFile(materializeCloudflareConfig(root), 'utf8')).toBe(raw);
  });

  it('rejects a root Wrangler file alongside typed config', async () => {
    await config('export default {};\n');
    await writeFile(join(root, 'wrangler.jsonc'), '{}');
    expect(() => materializeCloudflareConfig(root)).toThrow('Run `void migrate`');
  });

  it('records provisioned settings and reconstructs them from the checked-in files', async () => {
    await config('export default { cloudflare: { name: "app", vars: { CUSTOM: "yes" } } };\n');
    const path = materializeCloudflareConfig(root);
    writeProvisionedWranglerConfig(root, {
      accountId: 'account-1',
      compatibilityDate: '2026-02-24',
    });
    expect(await pathExists(join(root, 'void.lock.json'))).toBe(true);
    await rm(path);
    expect(JSON.parse(await readFile(materializeCloudflareConfig(root), 'utf8'))).toEqual({
      name: 'app',
      vars: { CUSTOM: 'yes' },
      account_id: 'account-1',
      compatibility_date: '2026-02-24',
    });
    expect(await pathExists(join(root, 'wrangler.jsonc'))).toBe(false);
  });

  it('accepts an edit to resolved lock settings and refreshes generated text', async () => {
    await config('export default { cloudflare: { name: "app" } };\n');
    const path = materializeCloudflareConfig(root);
    await writeFile(path, JSON.stringify({ name: 'app', addresses: ['old@example.com'] }));
    persistCloudflareConfig(root);
    const lockPath = join(root, 'void.lock.json');
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    delete lock.resolved.addresses;
    await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
    expect(JSON.parse(await readFile(materializeCloudflareConfig(root), 'utf8'))).toEqual({
      name: 'app',
    });
    expect(JSON.parse(JSON.parse(await readFile(lockPath, 'utf8')).text)).toEqual({ name: 'app' });
  });

  it('leaves an equivalently formatted checked-in lock unchanged', async () => {
    await config('export default { cloudflare: { compatibility_flags: ["nodejs_als"] } };\n');
    const path = materializeCloudflareConfig(root);
    await writeFile(
      path,
      JSON.stringify({ compatibility_flags: ['nodejs_als'], account_id: '123' }),
    );
    persistCloudflareConfig(root);
    const lockPath = join(root, 'void.lock.json');
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    const formatted = `${JSON.stringify(lock)}\n`;
    await writeFile(lockPath, formatted);
    materializeCloudflareConfig(root);
    expect(await readFile(lockPath, 'utf8')).toBe(formatted);
  });

  it('preserves framework compatibility tracking across materialize and persist', async () => {
    await config('export default { cloudflare: { name: "app" } };\n');
    const path = materializeCloudflareConfig(root);
    writeProvisionedWranglerConfig(root, { compatibilityFlags: ['nodejs_compat'] });
    const lockPath = join(root, 'void.lock.json');
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    lock.frameworkCompatibilityFlags = ['nodejs_compat'];
    await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);

    materializeCloudflareConfig(root);
    expect(JSON.parse(await readFile(lockPath, 'utf8')).frameworkCompatibilityFlags).toEqual([
      'nodejs_compat',
    ]);

    await writeFile(path, JSON.stringify({ name: 'app', compatibility_flags: ['nodejs_compat'] }));
    persistCloudflareConfig(root);
    expect(JSON.parse(await readFile(lockPath, 'utf8')).frameworkCompatibilityFlags).toEqual([
      'nodejs_compat',
    ]);
  });
});
