import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { getLocalD1Target } from '../../src/cli/db.ts';
import { openSqliteDatabase } from '../../src/migrations/runner.ts';

const roots: Array<string> = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

const cli = fileURLToPath(new URL('../../dist/cli/cli.mjs', import.meta.url));

it('keeps config and subprocess output off `void db execute --json` stdout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'void-execute-json-stdout-'));
  roots.push(root);
  const preload = join(root, 'preload.cjs');
  await writeFile(preload, 'globalThis.voidDbPreloaded = true;\n');
  const args = ['--require', preload, cli, 'db', 'execute', '--json'];
  await writeFile(join(root, 'fork.mjs'), "console.log('fork');\n");
  const { databasePath } = getLocalD1Target(root);
  await mkdir(dirname(databasePath), { recursive: true });
  (await openSqliteDatabase(databasePath)).close();
  const configPath = join(root, 'void.config.ts');
  await writeFile(
    configPath,
    `import { execFileSync, fork, spawn, spawnSync } from 'node:child_process';
import { writeSync } from 'node:fs';
if (!(globalThis as { voidDbPreloaded?: boolean }).voidDbPreloaded) {
  throw new Error('Node preload missing');
}
const print = (text: string) => ['-e', \`console.log(\${JSON.stringify(text)})\`];
console.log('config');
writeSync(1, 'config fd\\n');
setTimeout(() => writeSync(1, 'later fd\\n'), 10);
execFileSync(process.execPath, print('execFileSync'), { stdio: 'inherit' });
spawnSync(process.execPath, print('spawnSync'), { stdio: [0, process.stdout, 2] });
spawn(process.execPath, print('spawn'), { stdio: ['ignore', 'inherit', 'inherit'] });
fork('fork.mjs');
const warn = (text: string) => ['-e', \`console.log('out'); console.error(\${JSON.stringify(text)})\`];
// A child whose stdout the config reads and whose stderr it sends to stdout.
if (
  execFileSync(process.execPath, warn('stderr to process.stdout'), {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', process.stdout],
  }) !== 'out\\n'
) {
  throw new Error('captured output changed');
}
spawnSync(process.execPath, warn('stderr to fd 1'), { stdio: ['ignore', 'ignore', 1] });
spawn(process.execPath, warn('spawn stderr to stdout'), { stdio: ['ignore', 'ignore', process.stdout] });
// Output the config reads is still its own.
if (execFileSync(process.execPath, print('captured'), { encoding: 'utf8' }) !== 'captured\\n') {
  throw new Error('captured output changed');
}
export default {};
`,
  );
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    [...args, 'SELECT 1 AS one'],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 30_000,
    },
  );
  expect(JSON.parse(stdout)).toEqual([
    { results: [{ one: 1 }], success: true, meta: expect.any(Object) },
  ]);
  expect(stdout.endsWith(']\n')).toBe(true);
  expect(new Set(stderr.split('\n'))).toEqual(
    new Set([
      'config',
      'config fd',
      'later fd',
      'execFileSync',
      'spawnSync',
      'spawn',
      'fork',
      'stderr to process.stdout',
      'stderr to fd 1',
      'spawn stderr to stdout',
      '',
    ]),
  );
  // The success case already exercised each subprocess stream. Keep just the config output on failure.
  await writeFile(
    configPath,
    "import { writeSync } from 'node:fs'; writeSync(1, 'config fd\\n'); export default {};\n",
  );
  const failure = await spawnAsync(process.execPath, [...args, 'SELECT * FROM missing'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(failure.status).toBe(1);
  expect(failure.stdout).toBe('');
  expect(failure.stderr).toContain('no such table: missing');
  expect(failure.stderr).toContain('config fd');
}, 60_000);
