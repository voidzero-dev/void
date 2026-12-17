import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { parseInitArgs, runInitCommand } from '../../../void/src/cli/init.ts';
import { detectPM, runVoidInit } from '../../src/pm.ts';

const VOID_VERSION = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', '..', 'package.json'), 'utf8'),
) as { version: string };

describe('create-void delegation', () => {
  beforeEach(() => {
    vi.stubEnv('VP_USER_AGENT', '');
    vi.stubEnv('VP_PACKAGE_MANAGER', '');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('preserves --no-install for an npm Vite+ starter with a package-manager override', async () => {
    vi.stubEnv('VP_USER_AGENT', 'vp/1.8.0');
    vi.stubEnv('VP_PACKAGE_MANAGER', 'npm@11.19.1');
    vi.stubEnv('npm_config_user_agent', 'npm/11.0.0 node/v24.22.1');
    const root = await mkdtemp(join(tmpdir(), 'create-void-npm-'));
    try {
      expect(detectPM()).toBe('npm');

      await runVoidInit(
        detectPM(),
        VOID_VERSION.version,
        [
          '--toolchain',
          'vite-plus',
          '--framework',
          'react',
          '--starter',
          'static',
          '--deploy',
          'none',
          '--no-install',
        ],
        root,
        async (argv, cwd, env) => {
          expect(argv).not.toContain('--package-manager');
          expect(env).toMatchObject({ VOID_PACKAGE_MANAGER: 'npm' });
          vi.stubEnv('VOID_PACKAGE_MANAGER', env.VOID_PACKAGE_MANAGER);
          await runInitCommand(cwd!, parseInitArgs(argv.slice(argv.indexOf('init') + 1)));
        },
      );

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(pkg.devEngines.packageManager).toEqual({ name: 'npm', onFail: 'download' });
      expect(await pathExists(join(root, 'node_modules'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('delegates to void init in a pnpm workspace member and forwards --no-install', async () => {
    const root = await mkdtemp(join(tmpdir(), 'create-void-workspace-'));
    try {
      const appDirectory = join(root, 'apps', 'my-app');
      await mkdir(appDirectory, { recursive: true });
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'fixture', private: true }),
      );
      await writeFile(
        join(root, 'pnpm-workspace.yaml'),
        [
          '# Keep this workspace comment',
          'packages:',
          '  - apps/*',
          'allowBuilds:',
          '  esbuild: false # Keep this approval decision',
          '  custom-build: true',
          '',
        ].join('\n'),
      );

      let invoked = false;
      await runVoidInit(
        'pnpm',
        VOID_VERSION.version,
        [
          '--toolchain',
          'vite',
          '--framework',
          'react',
          '--starter',
          'static',
          '--deploy',
          'none',
          '--no-install',
        ],
        appDirectory,
        async (argv, cwd, env) => {
          invoked = true;
          expect(env).toMatchObject({ VOID_PACKAGE_MANAGER: 'pnpm' });
          vi.stubEnv('VOID_PACKAGE_MANAGER', env.VOID_PACKAGE_MANAGER);
          expect(argv).toEqual([
            'pnpm',
            'dlx',
            `void@${VOID_VERSION.version}`,
            'init',
            '--toolchain',
            'vite',
            '--framework',
            'react',
            '--starter',
            'static',
            '--deploy',
            'none',
            '--no-install',
          ]);
          expect(cwd).toBe(appDirectory);
          await runInitCommand(cwd!, parseInitArgs(argv.slice(4)));
        },
      );
      expect(invoked).toBe(true);

      expect(await pathExists(join(appDirectory, 'package.json'))).toBe(true);
      expect(await pathExists(join(appDirectory, 'pages', 'index.tsx'))).toBe(true);
      expect(await pathExists(join(appDirectory, 'pnpm-workspace.yaml'))).toBe(false);
      expect(await pathExists(join(appDirectory, 'pnpm-lock.yaml'))).toBe(false);
      expect(await pathExists(join(appDirectory, 'package-lock.json'))).toBe(false);
      expect(await pathExists(join(appDirectory, 'node_modules'))).toBe(false);

      const updatedWorkspaceConfig = await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8');
      expect(updatedWorkspaceConfig).toContain('# Keep this workspace comment');
      expect(updatedWorkspaceConfig).toContain('esbuild: false # Keep this approval decision');
      expect(updatedWorkspaceConfig).toContain('custom-build: true');
      expect(updatedWorkspaceConfig).toContain('better-sqlite3: false');
      expect(updatedWorkspaceConfig).toContain('sharp: true');
      expect(updatedWorkspaceConfig).toContain('workerd: true');
      expect(await pathExists(join(root, 'pnpm-lock.yaml'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
