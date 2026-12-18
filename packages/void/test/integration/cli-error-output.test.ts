import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';

const PACKAGE_ROOT = join(import.meta.dirname, '..', '..');
const CLI_ENTRY = join(PACKAGE_ROOT, 'dist', 'cli', 'cli.mjs');

const roots: Array<string> = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0, roots.length).map((root) => rm(root, { recursive: true, force: true })),
  );
});

/** Runs the built CLI in an empty, signed-out project. */
async function runVoid(
  args: Array<string>,
): Promise<{ stdout: string; stderr: string; status: number }> {
  const root = await mkdtemp(join(tmpdir(), 'void-cli-errors-'));
  roots.push(root);
  const res = await spawnAsync(process.execPath, [CLI_ENTRY, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: root,
      USERPROFILE: root,
      NODE_OPTIONS: process.env.NODE_OPTIONS,
    },
  });
  return { stdout: res.stdout, stderr: res.stderr, status: res.status ?? 1 };
}

describe('command failures (subprocess)', () => {
  it('prints a deploy failure on stderr', async () => {
    const { stdout, stderr, status } = await runVoid([
      'deploy',
      '--dir',
      'dist',
      '--platform',
      'cloudflare',
    ]);
    expect(status).toBe(1);
    expect(stderr).toContain('deploy: Cloudflare authentication is required.');
    expect(stdout).toBe('');
  });

  it('prints a signed-out build logs error on stderr', async () => {
    const { stdout, stderr, status } = await runVoid(['build', 'logs']);
    expect(status).toBe(1);
    expect(stderr).toContain('Not logged in. Run `void account login` first.');
    // The command starts with a blank line.
    expect(stdout.trim()).toBe('');
  });

  it('reports a --json child failure as one JSON object on stderr', async () => {
    const { stdout, stderr, status } = await runVoid(['db', 'execute', 'select 1', '--json']);
    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(JSON.parse(stderr)).toEqual({
      error: 'invalid_command',
      message: 'No local database found. Start the dev server first.',
    });
  });

  it('reports a signed-out --json project command as JSON', async () => {
    const { stdout, stderr, status } = await runVoid(['project', 'requests', '--json']);
    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(JSON.parse(stderr)).toEqual({
      error: 'invalid_command',
      message: 'Not logged in. Run `void account login` first.',
    });
  });
});
