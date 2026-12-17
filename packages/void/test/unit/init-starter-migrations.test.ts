import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { hasDeploySchemaDrift } from '../../src/cli/deploy-drift.ts';
import { generateStarterMigration } from '../../src/cli/init.ts';
import { createPagesStarterTemplate } from '../../src/cli/template.ts';
import type { ScaffoldStarterMode } from '../../src/cli/template.ts';

vi.mock('@voidzero-dev/vite-plus-prompts', () => ({
  intro: vi.fn(),
  outro: vi.fn(),
  note: vi.fn(),
  cancel: vi.fn(),
  confirm: vi.fn(),
  isCancel: vi.fn(),
  isCI: () => false,
  settings: { accessible: false },
  select: vi.fn(),
  text: vi.fn(),
  spinner: () => ({ start: vi.fn(), stop: vi.fn(), message: vi.fn() }),
  log: { success: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn(), step: vi.fn() },
}));

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
const tempDirs: Array<string> = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

// Each case runs real Drizzle Kit subprocesses for generation and drift checking.
// Windows CI needs more than the default five seconds to start both processes.
describe('starter migration generation', { timeout: 30_000 }, () => {
  it('creates a sqlite starter migration that deploy sees as drift-free', async () => {
    const root = await createStarterApp('sqlite');

    await generateStarterMigration(root, 'sqlite');

    expect(await readSqlMigrations(root)).toHaveLength(1);
    expect(await pathExists(join(root, 'db', 'migrations', 'meta', '_journal.json'))).toBe(true);
    expect(hasDeploySchemaDrift(root, 'sqlite')).toBe(false);
  });

  it('creates a postgresql starter migration that deploy sees as drift-free', async () => {
    const root = await createStarterApp('postgresql');

    await generateStarterMigration(root, 'postgresql');

    expect(await readSqlMigrations(root)).toHaveLength(1);
    expect(await pathExists(join(root, 'db', 'migrations', 'meta', '_journal.json'))).toBe(true);
    expect(hasDeploySchemaDrift(root, 'postgresql')).toBe(false);
  });
});

async function createStarterApp(
  starterMode: Exclude<ScaffoldStarterMode, 'static'>,
): Promise<string> {
  const root = await mkdtemp(
    await packageFixturePath(join(packageRoot, 'test/unit'), '.tmp-init-starter-'),
  );
  tempDirs.push(root);

  const template = createPagesStarterTemplate({
    framework: 'react',
    starterMode,
    voidPackageSpec: 'workspace:*',
    adapterPackageSpec: 'workspace:*',
  });

  await Promise.all(
    Object.entries(template.files).map(async ([filePath, content]) => {
      const fullPath = join(root, filePath);
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, content);
    }),
  );

  const nodeModulesDir = join(root, 'node_modules');
  await mkdir(nodeModulesDir, { recursive: true });
  await symlink(packageRoot, join(nodeModulesDir, 'void'), 'dir');

  return root;
}

async function readSqlMigrations(root: string): Promise<Array<string>> {
  const migrationsDir = join(root, 'db', 'migrations');
  if (!(await pathExists(migrationsDir))) {
    return [];
  }

  return (await readdir(migrationsDir)).filter((entry) => entry.endsWith('.sql')).sort();
}
