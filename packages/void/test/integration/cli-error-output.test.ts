import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';

const PACKAGE_ROOT = join(import.meta.dirname, '..', '..');
const CLI_ENTRY = join(PACKAGE_ROOT, 'dist', 'cli', 'cli.mjs');

const roots: Array<string> = [];

afterEach(() => {
  for (const root of roots.splice(0, roots.length)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Runs the built CLI in an empty, signed-out project. */
function runVoid(args: Array<string>): { stdout: string; stderr: string; status: number } {
  const root = mkdtempSync(join(tmpdir(), 'void-cli-errors-'));
  roots.push(root);
  const res = spawnSync(process.execPath, [CLI_ENTRY, ...args], {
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
  it('prints a deploy failure on stderr', () => {
    const { stdout, stderr, status } = runVoid([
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

  it('prints a signed-out build logs error on stderr', () => {
    const { stdout, stderr, status } = runVoid(['build', 'logs']);
    expect(status).toBe(1);
    expect(stderr).toContain('Not logged in. Run `void account login` first.');
    // The command starts with a blank line.
    expect(stdout.trim()).toBe('');
  });

  it('reports a --json child failure as one JSON object on stderr', () => {
    const { stdout, stderr, status } = runVoid(['db', 'execute', 'select 1', '--json']);
    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(JSON.parse(stderr)).toEqual({
      error: 'invalid_command',
      message: 'No local database found. Start the dev server first.',
    });
  });

  it('reports a signed-out --json project command as JSON', () => {
    const { stdout, stderr, status } = runVoid(['project', 'requests', '--json']);
    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(JSON.parse(stderr)).toEqual({
      error: 'invalid_command',
      message: 'Not logged in. Run `void account login` first.',
    });
  });
});
