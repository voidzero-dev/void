import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path/posix';
import { test } from 'node:test';
import { resolveSourceVoidCli } from '../../platform/packages/api/container/build-agent.mjs';

void test('the hosted source checkout connects and deploys with the released docs CLI', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'void-docs-checkout-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const put = (path, text) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const manifest = readFileSync('packages/void/package.json', 'utf8');
  put('packages/void/package.json', manifest);
  put('packages/void/dist/cli/cli.mjs', "console.log('workspace')");
  const entry = JSON.parse(manifest).bin.void;
  if (entry !== 'dist/cli/cli.mjs') {
    put('packages/void/' + entry, readFileSync('packages/void/' + entry));
  }
  put('scripts/docs-cli.mjs', readFileSync('scripts/docs-cli.mjs'));
  put('node_modules/vite-plus/bin/vp', 'console.log(JSON.stringify(process.argv.slice(2)))');
  const bin = resolveSourceVoidCli(root);
  assert(bin);
  const env = {
    CI: 'true',
    VOID_PROJECT: 'docs',
    VOID_API_URL: 'https://api.example.test',
    VOID_CLI_VERSION: '9.9.9',
  };
  const invoke = (args, environment) =>
    String(
      execFileSync(process.execPath, [bin, ...args], {
        cwd: root,
        env: environment,
        encoding: 'utf8',
      }),
    ).trim();
  assert.equal(invoke(['deploy'], {}), 'workspace');
  for (const args of [
    ['connect', env.VOID_API_URL, '--no-login'],
    ['deploy', '--project', 'docs'],
  ]) {
    const command = JSON.parse(invoke(args, env));
    assert.match(command[2], /^void@\d+\.\d+\.\d+$/);
    assert.deepEqual(command, ['dlx', '--', command[2], ...args]);
  }
});
