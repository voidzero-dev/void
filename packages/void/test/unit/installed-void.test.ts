import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { getPackageDir } from '../../src/cli/agents.ts';
import { assertInstalledVoidMatchesCli } from '../../src/cli/installed-void.ts';

let root: string;
const cliVersion = (
  JSON.parse(readFileSync(join(getPackageDir(), 'package.json'), 'utf8')) as {
    version: string;
  }
).version;

async function project(installedVersion?: string | 'linked'): Promise<void> {
  root = await mkdtemp(join(tmpdir(), 'void-installed-plugin-version-test-'));
  await writeFile(join(root, 'package.json'), '{"dependencies":{"void":"^0.20.0"}}');
  if (installedVersion) {
    const packageRoot = join(root, 'node_modules', 'void');
    if (installedVersion === 'linked') {
      await mkdir(join(root, 'node_modules'), { recursive: true });
      await symlink(getPackageDir(), packageRoot, 'dir');
      return;
    }
    await mkdir(join(packageRoot, 'dist'), { recursive: true });
    await writeFile(
      join(packageRoot, 'package.json'),
      JSON.stringify({ name: 'void', version: installedVersion, main: './dist/index.mjs' }),
    );
    await writeFile(join(packageRoot, 'dist', 'index.mjs'), 'export default {};\n');
  }
}

afterEach(async () => await rm(root, { recursive: true, force: true }));

describe('assertInstalledVoidMatchesCli', () => {
  it('accepts the same installed CLI and plugin version', async () => {
    await project('linked');
    expect(() => assertInstalledVoidMatchesCli(root)).not.toThrow();
  });

  it('stops different development builds with the same version', async () => {
    await project(cliVersion);
    expect(() => assertInstalledVoidMatchesCli(root)).toThrow('different Void builds');
  });

  it('stops a newer global CLI before an older project plugin can build', async () => {
    await project('0.20.0');
    expect(() => assertInstalledVoidMatchesCli(root)).toThrow(
      `this CLI is void@${cliVersion}, but the project's installed Vite plugin is void@0.20.0`,
    );
  });

  it('reports a declared but uninstalled project package', async () => {
    await project();
    // Vitest resolves missing bare imports through the workspace. Check the
    // missing-package case with Node's actual project-relative resolver.
    const source = new URL('../../src/cli/installed-void.ts', import.meta.url).href;
    const result = await spawnAsync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `import { assertInstalledVoidMatchesCli } from ${JSON.stringify(source)}; assertInstalledVoidMatchesCli(process.argv[1]);`,
        root,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' },
        timeout: 10_000,
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('installed Vite plugin is missing');
  });
});
