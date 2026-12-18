import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';

const roots: Array<string> = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

const cli = fileURLToPath(new URL('../../dist/cli/cli.mjs', import.meta.url));

async function runVoid(root: string, args: Array<string>) {
  return await spawnAsync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, CI: '1', NO_COLOR: '1' },
  });
}

it('keeps config output and failures off `void deploy --json` stdout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'void-deploy-json-stdout-'));
  roots.push(root);
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'workerapp' }));
  await writeFile(
    join(root, 'void.config.ts'),
    `import { writeSync } from 'node:fs';
console.log('config log');
writeSync(1, 'config fd\\n');
export default {};
`,
  );
  await mkdir(join(root, 'routes'));
  await writeFile(join(root, 'routes/index.ts'), 'export const GET = () => "hi";\n');

  // A Worker app is refused before any Cloudflare call, after void.config.ts ran.
  const refused = await runVoid(root, [
    'deploy',
    '--platform',
    'cloudflare',
    '--preview',
    'pr-1',
    '--json',
  ]);
  expect(refused.status).toBe(1);
  expect(refused.stdout).toBe('');
  expect(refused.stderr).toContain('config log');
  expect(refused.stderr).toContain('config fd');
  expect(refused.stderr).toContain('--preview currently supports static sites');

  const parseError = await runVoid(root, ['deploy', '--json']);
  expect(parseError.status).toBe(1);
  expect(parseError.stdout).toBe('');
  expect(parseError.stderr).toContain('--json is available only with --preview');
}, 60_000);

it('fails `void deploy --json` when the deploy exits 0 without a record', async () => {
  const root = await mkdtemp(join(tmpdir(), 'void-deploy-json-stdout-'));
  roots.push(root);
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'staticapp' }));
  // Project code that ends the process early, as a signal handler calling process.exit(0) can.
  await writeFile(join(root, 'void.config.ts'), 'process.exit(0);\nexport default {};\n');

  const result = await runVoid(root, [
    'deploy',
    '--platform',
    'cloudflare',
    '--preview',
    'pr-1',
    '--json',
  ]);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('the deploy finished without a single JSON result');
}, 30_000);
