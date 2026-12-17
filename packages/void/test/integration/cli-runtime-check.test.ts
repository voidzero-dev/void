import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';

const PACKAGE_ROOT = join(import.meta.dirname, '..', '..');
const CLI_ENTRY = join(PACKAGE_ROOT, 'dist', 'cli', 'cli.mjs');
const VERSION = (
  JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')) as { version: string }
).version;

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'void-cli-runtime-'));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function runVersion(preloadSource: string) {
  const preload = join(root, 'preload.mjs');
  await writeFile(preload, preloadSource);
  return await spawnAsync(
    process.execPath,
    ['--import', pathToFileURL(preload).href, CLI_ENTRY, '--version'],
    {
      cwd: root,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root },
    },
  );
}

async function runWithVersions(versions: Record<string, string>) {
  return await runVersion(`Object.defineProperty(process, 'versions', {
    value: { ...process.versions, ...${JSON.stringify(versions)} },
  });`);
}

describe('void runtime check (built bin)', () => {
  it('stops on an unsupported Node before the CLI loads', async () => {
    const result = await runWithVersions({ node: '22.23.4' });

    expect(result.status).toBe(1);
    expect(result.stderr).toBe(
      `void: Node.js 24.22+ or 26.12+ is required. Found Node.js v22.23.4 (${process.execPath}).\n` +
        'bunx, npx and package scripts use the `node` on PATH; vp/vpx use .node-version.\n' +
        'Update .node-version or the node on PATH. In GitHub Actions add actions/setup-node\n' +
        'with `node-version: lts/*` and `check-latest: true` before this step.\n',
    );
    // `--version` output would mean the main CLI module ran.
    expect(result.stdout).toBe('');
  });

  it('stops on Bun below the minimum', async () => {
    const result = await runWithVersions({ bun: '1.3.14', node: '24.3.0' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('void: Bun 1.4.0 or later is required. Found Bun 1.3.14');
    expect(result.stdout).toBe('');
  });

  it('prints the version without loading Vite', async () => {
    const result = await runVersion(`import { registerHooks } from 'node:module';
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === 'vite') throw new Error('Loading Vite for --version');
          return nextResolve(specifier, context);
        },
      });`);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(VERSION);
  });
});
