import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';

const packageRoot = join(import.meta.dirname, '../..');
const cliEntry = join(packageRoot, 'dist/cli/cli.mjs');
const envPublicUrl = pathToFileURL(join(packageRoot, 'dist/runtime/env/public.mjs')).href;
const roots: Array<string> = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

it.each(['', 'true'])('rejects secret sync with closed stdin and CI=%s', async (ci) => {
  const root = await mkdtemp(join(tmpdir(), 'void-secret-cli-'));
  roots.push(root);
  await mkdir(join(root, '.void'));
  await writeFile(join(root, 'package.json'), '{"type":"module"}\n');
  await writeFile(join(root, '.void/project.json'), '{"platform":"cloudflare"}\n');
  await writeFile(
    join(root, 'void.config.ts'),
    'export default { cloudflare: { name: "test-worker", account_id: "test-account" } };\n',
  );
  await writeFile(
    join(root, 'env.ts'),
    `import { defineEnv, string } from ${JSON.stringify(envPublicUrl)};\n` +
      'export default defineEnv({ API_TOKEN: string() });\n',
  );
  const file = join(root, 'production.env');
  await writeFile(file, 'API_TOKEN=test-secret-value\n');

  const result = await spawnAsync(process.execPath, [cliEntry, 'secret', 'sync', file], {
    cwd: root,
    input: '',
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: root,
      USERPROFILE: root,
      NODE_OPTIONS: process.env.NODE_OPTIONS,
      CI: ci,
      CLOUDFLARE_API_BASE_URL: 'http://127.0.0.1:1',
    },
  });

  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const output = result.stdout + result.stderr;
  expect(output).toContain('--yes');
  expect(output).not.toContain('Continue?');
  expect(output).not.toContain('Synced');
  expect(output).not.toContain('test-secret-value');
});
