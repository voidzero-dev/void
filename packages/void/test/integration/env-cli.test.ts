import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { pathExists } from '../../../../test/path-exists.ts';

const PACKAGE_ROOT = join(import.meta.dirname, '..', '..');
const CLI_ENTRY = join(PACKAGE_ROOT, 'dist', 'cli', 'cli.mjs');
const ENV_PUBLIC_DIST = join(PACKAGE_ROOT, 'dist', 'runtime', 'env/public.mjs');

const roots: Array<string> = [];

async function createProject(envSchemaBody?: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-env-cli-'));
  roots.push(root);
  // Node loads env.ts with the nearest package's module type; tmpdir has no package.json.
  await writeFile(join(root, 'package.json'), '{"type":"module"}\n');
  if (envSchemaBody !== undefined) {
    // Import defineEnv from dist so the CLI and env.ts share one schema registry.
    const envPublicUrl = pathToFileURL(ENV_PUBLIC_DIST).href;
    await writeFile(
      join(root, 'env.ts'),
      `import { defineEnv, string, number } from "${envPublicUrl}";\n` +
        `export default defineEnv(${envSchemaBody});\n`,
    );
  }
  return root;
}

async function runVoid(
  root: string,
  args: Array<string>,
): Promise<{ stdout: string; stderr: string; status: number }> {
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
  return {
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    status: res.status ?? 1,
  };
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0, roots.length).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe('void env check (subprocess)', () => {
  it('exits 0 and reports "nothing to validate" when no env.ts exists', async () => {
    const root = await createProject();
    const { stdout, status } = await runVoid(root, ['env', 'check']);
    expect(status).toBe(0);
    expect(stdout).toContain('No env.ts found');
  });

  it('exits 1 and names the missing key when a required env var is absent', async () => {
    const root = await createProject('{ STRIPE_KEY: string() }');
    const { stdout, status } = await runVoid(root, ['env', 'check']);
    expect(status).toBe(1);
    expect(stdout).toContain('Env validation failed');
    expect(stdout).toContain('STRIPE_KEY');
  });

  it('exits 0 when .env satisfies every required key locally', async () => {
    const root = await createProject('{ STRIPE_KEY: string(), PORT: number() }');
    await writeFile(join(root, '.env'), 'STRIPE_KEY=sk_dev\nPORT=8080\n');
    const { stdout, status } = await runVoid(root, ['env', 'check']);
    expect(status).toBe(0);
    expect(stdout).toContain('Local .env values are valid');
  });

  it('redacts secret-looking values from invalid-env report output', async () => {
    // PORT expects a number; the user accidentally pasted an API key.
    // The CLI output must NOT contain the raw token.
    const root = await createProject('{ PORT: number() }');
    await writeFile(join(root, '.env'), 'PORT=sk_live_abc123456\n');
    const { stdout, status } = await runVoid(root, ['env', 'check']);
    expect(status).toBe(1);
    expect(stdout).toContain('PORT');
    expect(stdout).not.toContain('sk_live_abc123456');
    expect(stdout).toContain('<redacted>');
  });

  // Errors go to stderr, like every `void` error, so stdout stays clean for scripts.
  it('rejects legacy .env.local files', async () => {
    const root = await createProject('{ STRIPE_KEY: string() }');
    await writeFile(join(root, '.env.local'), 'STRIPE_KEY=sk_dev\n');
    const { stderr, status } = await runVoid(root, ['env', 'check']);
    expect(status).toBe(1);
    expect(stderr).toContain('only .env is supported');
    expect(stderr).toContain('.env.local');
    expect(stderr).not.toContain('env.ts lists the keys');
  });

  it('points .env.example users at env.ts', async () => {
    const root = await createProject('{ STRIPE_KEY: string() }');
    await writeFile(join(root, '.env.example'), 'STRIPE_KEY=\n');
    const { stderr, status } = await runVoid(root, ['env', 'check']);
    expect(status).toBe(1);
    expect(stderr).toContain('Remove .env.example');
    expect(stderr).toContain('env.ts lists the keys');
  });
});

describe('void env types (subprocess)', () => {
  it('writes .void/env.d.ts augmenting void/env and void/handler', async () => {
    const root = await createProject('{ API_KEY: string() }');
    const { stdout, status } = await runVoid(root, ['env', 'types']);
    expect(status).toBe(0);
    expect(stdout).toContain('Wrote');

    const dtsPath = join(root, '.void', 'env.d.ts');
    expect(await pathExists(dtsPath)).toBe(true);
    const dts = await readFile(dtsPath, 'utf8');
    expect(dts).toContain('declare module "void/env"');
    expect(dts).toContain('declare module "void/handler"');
    expect(dts).toContain('typeof import("../env.ts")');
  });

  it('prints a friendly message and exits 0 when no env.ts exists', async () => {
    const root = await createProject();
    const { stdout, status } = await runVoid(root, ['env', 'types']);
    expect(status).toBe(0);
    expect(stdout).toContain('No env.ts found');
    expect(await pathExists(join(root, '.void', 'env.d.ts'))).toBe(false);
  });
});
