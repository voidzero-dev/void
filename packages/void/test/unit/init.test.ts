import type { SpawnSyncOptions } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import astroCloudflare from '@astrojs/cloudflare/package.json' with { type: 'json' };
import type { CloudflareCommandResult, CloudflareOperation } from '@void/deploy-cloudflare';
import { toSlash } from 'pathslash';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import wrangler from 'wrangler/package.json' with { type: 'json' };
import { parse as parseYaml } from 'yaml';
import { pathExists } from '../../../../test/path-exists.ts';
import { ANALOG_CONFIG } from '../../src/cli/analog-config-patch.ts';
import { ASTRO_CONFIG } from '../../src/cli/astro-config-patch.ts';
import { InitReport } from '../../src/cli/init-report.ts';
import {
  detectProjectState,
  ensureVoidWorkerCompatibilityDate,
  ensureVoidPlatformConnection,
  generateStarterMigration,
  getWorkflowYaml,
  isScaffoldableEmptyProject,
  isVoidResolvableFrom,
  resolveProjectInstall,
  runInitCommand,
} from '../../src/cli/init.ts';
import { NUXT_BINDINGS_DATE, nuxtConfig } from '../../src/cli/nuxt-config-patch.ts';
import { savePlatformConnection } from '../../src/cli/platform-registry.ts';
import { readDeploymentPlatform } from '../../src/cli/project.ts';
import { NODE_ENGINES } from '../../src/cli/runtime-support.ts';
import { SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES } from '../../src/cli/template.ts';
import { extractPnpmWorkspacePackages } from '../../src/cli/workspace.ts';
import { LATEST_KNOWN_COMPAT_DATE } from '../../src/cli/wrangler.ts';
import { buildDrizzleKitSpawnEnv } from '../../src/cli/yarn-pnp.ts';
import { renderVoidConfig } from '../../src/config-write.ts';
import { readConfig } from '../../src/config.ts';
import { parseInitArgs } from '../helpers/cli-args.ts';

const VITE_PLUS_HINT = expect.stringMatching(
  /^To use Vite\+, run `(cd \S+ && )?npx -p vite-plus vp migrate`$/,
);

const voidPackageJson = JSON.parse(
  await readFile(join(import.meta.dirname, '../../package.json'), 'utf8'),
) as { version: string; peerDependencies: { vite: string } };

type Prompts = typeof import('@voidzero-dev/vite-plus-prompts');
type PromptAnswer<T> = T | symbol | undefined | Promise<T | symbol | undefined>;

interface SpawnResult {
  status?: number | null;
  stdout?: string;
  stderr?: string;
  error?: Error;
  hang?: boolean;
}

/** Cloudflare sign-in runs in-process; this stands in for it, so no test reads a real session. */
const mockCloudflareAuth =
  vi.fn<(root: string, operation: CloudflareOperation) => Promise<CloudflareCommandResult>>();
const mockSpawnSync =
  vi.fn<
    (command: string, args: Array<string>, options: SpawnSyncOptions) => SpawnResult | undefined
  >();
/** Ends each mocked `spawn` whose result sets `hang`. */
const hangingCommands: Array<() => void> = [];
const HANGING_COMMAND_PID = 0x7f_ff_ff_ff;
const mockSelect = vi.fn<(options: Parameters<Prompts['select']>[0]) => PromptAnswer<string>>();
const mockConfirm = vi.fn<(options: Parameters<Prompts['confirm']>[0]) => PromptAnswer<boolean>>();
const mockText =
  vi.fn<
    (options: {
      message: string;
      validate?: (value: string) => string | undefined;
    }) => PromptAnswer<string>
  >();
const mockNote = vi.fn<(...args: Array<unknown>) => void>();
const mockOutro = vi.fn<(...args: Array<unknown>) => void>();
const mockLogWarn = vi.fn<(...args: Array<unknown>) => void>();
const mockLogError = vi.fn<(...args: Array<unknown>) => void>();
const mockLogInfo = vi.fn<(...args: Array<unknown>) => void>();
const mockLogStep = vi.fn<(...args: Array<unknown>) => void>();
const mockLogMessage =
  vi.fn<(message: string | Array<string>, options?: { symbol?: string }) => void>();
const mockGetToken = vi.fn<typeof import('../../src/cli/auth.ts').getToken>();
const mockGetApiUrl = vi.fn<typeof import('../../src/cli/auth.ts').getApiUrl>();
const mockRunLogin = vi.fn<typeof import('../../src/cli/auth.ts').runPlatformLogin>();
const mockSaveToken = vi.fn<typeof import('../../src/cli/auth.ts').savePlatformToken>();
const mockListProjects =
  vi.fn<() => Promise<Array<Omit<import('../../src/cli/client.ts').ProjectResponse, 'role'>>>>();
const mockCreateProject =
  vi.fn<import('../../src/cli/client.ts').PlatformClient['createProject']>();
const mockDiscoverPlatform =
  vi.fn<typeof import('../../src/cli/platform-cmd.ts').discoverPlatform>();
let platformRegistryDirectory: string;

it('pins compatibility date in the lock without rewriting authored TypeScript', async () => {
  const root = await mkdtemp(join(tmpdir(), 'void-init-authored-config-'));
  const source =
    "import { defineConfig } from 'void/config';\nexport default defineConfig({ remote: process.env.REMOTE === '1' });\n";
  try {
    await writeFile(join(root, 'void.config.ts'), source);
    ensureVoidWorkerCompatibilityDate(root, new InitReport());
    expect(await readFile(join(root, 'void.config.ts'), 'utf8')).toBe(source);
    const lock = JSON.parse(await readFile(join(root, 'void.lock.json'), 'utf8'));
    expect(lock.resolved.compatibility_date).toBe(LATEST_KNOWN_COMPAT_DATE);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps an existing typed Astro adapter with dynamic options during targeted init', async () => {
  const root = await mkdtemp(join(tmpdir(), 'void-init-typed-astro-'));
  const adapter =
    'import cloudflare from "@astrojs/cloudflare"; const options = { configPath: "./.void-wrangler.jsonc" }; export default { adapter: cloudflare(options) };\n';
  try {
    await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { astro: '*' } }));
    await writeFile(
      join(root, 'void.config.ts'),
      'export default { cloudflare: { name: "app" } };\n',
    );
    await writeFile(join(root, 'astro.config.ts'), adapter);

    await runInitCommand(root, { tsconfig: true, github: false });
    expect(await readFile(join(root, 'astro.config.ts'), 'utf8')).toBe(adapter);
    expect(await pathExists(join(root, 'wrangler.jsonc'))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

describe('init install command', () => {
  it('ignores a Vite+ that only NODE_PATH reaches', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'void-init-node-path-'));
    const root = await mkdtemp(join(tmpdir(), 'void-init-node-path-app-'));
    const nodePath = process.env.NODE_PATH;
    try {
      await mkdir(join(outside, 'vite-plus', 'bin'), { recursive: true });
      await writeFile(join(outside, 'vite-plus', 'package.json'), '{"name":"vite-plus"}');
      await writeFile(join(outside, 'vite-plus', 'bin', 'vp'), '');
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ devDependencies: { 'vite-plus': '^0.1.0' } }),
      );
      process.env.NODE_PATH = outside;
      (Module as unknown as { _initPaths(): void })._initPaths();
      const install = resolveProjectInstall(root, 'pnpm');
      expect(install.installer).toBe('vp');
      expect(install.manualCommand).not.toContain('bin/vp');
      expect(install.args.join(' ')).not.toContain(outside);
    } finally {
      if (nodePath === undefined) {
        delete process.env.NODE_PATH;
      } else {
        process.env.NODE_PATH = nodePath;
      }
      (Module as unknown as { _initPaths(): void })._initPaths();
      await rm(outside, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('init Git arguments', () => {
  it('keeps Git optional and honors the last positive or negative flag', () => {
    expect(parseInitArgs([]).git).toBeUndefined();
    expect(parseInitArgs(['--git']).git).toBe(true);
    expect(parseInitArgs(['--no-git']).git).toBe(false);
    expect(parseInitArgs(['--git', '--no-git']).git).toBe(false);
    expect(parseInitArgs(['--no-git', '--git']).git).toBe(true);
    expect(parseInitArgs(['--tsconfig', '--git'])).toMatchObject({ tsconfig: true, git: true });
    expect(() => parseInitArgs(['--vp-create'])).toThrow('Unknown option');
    expect(() => parseInitArgs(['--agents'])).toThrow('Unknown option');
  });

  it('accepts the default flags without effect', () => {
    expect(parseInitArgs(['--install', '--no-tsconfig', '--no-github'])).toEqual(parseInitArgs([]));
  });

  it('lets a later flag override the setup options supplied by a wrapper', () => {
    expect(parseInitArgs(['--tsconfig', '--github', '--no-github'])).toMatchObject({
      tsconfig: true,
      github: false,
    });
    expect(parseInitArgs(['--github', '--tsconfig', '--no-tsconfig'])).toMatchObject({
      github: true,
      tsconfig: false,
    });
    expect(parseInitArgs(['--no-install', '--install'])).toEqual(parseInitArgs([]));
    expect(parseInitArgs(['--install', '--no-install']).install).toBe(false);
  });

  it.each(['--git', '--no-git'])('keeps the full starter flow with %s', async (flag) => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-git-flow-'));
    try {
      mockSelect
        .mockResolvedValueOnce('react')
        .mockResolvedValueOnce('static')
        .mockResolvedValueOnce('none');
      await runInitCommand(root, parseInitArgs([flag]));
      expect(await pathExists(join(root, 'pages', 'index.tsx'))).toBe(true);
      expect(await pathExists(join(root, '.gitignore'))).toBe(true);
      const gitCalls = mockSpawnSync.mock.calls.filter(([command]) => command === 'git');
      expect(gitCalls).toHaveLength(flag === '--git' ? 1 : 0);
      if (flag === '--git') {
        expect(gitCalls[0][1]).toEqual(['init']);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['--git', '--no-git'])(
    'rejects %s in a workspace member before modifying it',
    async (flag) => {
      const root = await mkdtemp(join(tmpdir(), 'void-init-git-workspace-'));
      try {
        await writeFile(join(root, 'package.json'), JSON.stringify({ workspaces: ['apps/*'] }));
        const child = join(root, 'apps', 'web');
        await mkdir(child, { recursive: true });
        await expect(runInitCommand(child, parseInitArgs(['--tsconfig', flag]))).rejects.toThrow(
          'The --git/--no-git options are not available when adding a package to an existing monorepo',
        );
        expect(await readdir(child)).toEqual([]);
        expect(mockSpawnSync).not.toHaveBeenCalled();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ['leaves Git to vp create', [], 0],
    ['still honours --git under vp create', ['--git'], 1],
  ])('%s', async (_name, args, gitInits) => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-vp-create-'));
    // Outside CI, init asks whether to initialize Git.
    delete process.env.CI;
    vi.stubEnv('VP_RAW_SUBCOMMAND', 'create');
    try {
      mockSelect
        .mockResolvedValueOnce('react')
        .mockResolvedValueOnce('static')
        .mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValue(false);
      await runInitCommand(root, parseInitArgs(args));
      expect(await pathExists(join(root, 'pages', 'index.tsx'))).toBe(true);
      expect(mockConfirm).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Initialize a git repository?' }),
      );
      const gitCalls = mockSpawnSync.mock.calls.filter(([command]) => command === 'git');
      expect(gitCalls).toHaveLength(gitInits);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('adds a workspace member under vp create without Git options or prompts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-vp-create-workspace-'));
    delete process.env.CI;
    vi.stubEnv('VP_RAW_SUBCOMMAND', 'create');
    try {
      await writeFile(join(root, 'package.json'), JSON.stringify({ workspaces: ['apps/*'] }));
      const child = join(root, 'apps', 'web');
      await mkdir(child, { recursive: true });
      mockSelect
        .mockResolvedValueOnce('react')
        .mockResolvedValueOnce('static')
        .mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValue(false);
      await runInitCommand(child, parseInitArgs(['--no-install']));
      expect(await pathExists(join(child, 'pages', 'index.tsx'))).toBe(true);
      expect(mockConfirm).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Initialize a git repository?' }),
      );
      expect(mockSpawnSync.mock.calls.filter(([command]) => command === 'git')).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('still asks about Git when another vp command runs init', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-vp-dlx-'));
    delete process.env.CI;
    vi.stubEnv('VP_RAW_SUBCOMMAND', 'dlx');
    try {
      mockSelect
        .mockResolvedValueOnce('react')
        .mockResolvedValueOnce('static')
        .mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValue(false);
      await runInitCommand(root);
      expect(mockConfirm).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Initialize a git repository?' }),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('init scaffold arguments', () => {
  it('parses scaffold choices and rejects unknown values', () => {
    expect(
      parseInitArgs(['--framework=vue', '--starter', 'static', '--deploy', 'none']),
    ).toMatchObject({ framework: 'vue', starter: 'static', deploy: 'none' });
    expect(parseInitArgs([])).toMatchObject({
      framework: undefined,
      starter: undefined,
      deploy: undefined,
    });
    expect(parseInitArgs(['--toolchain', 'vite-plus'])).not.toHaveProperty('toolchain');
    expect(() => parseInitArgs(['--toolchain', 'vite'])).toThrow(
      'init: --toolchain is no longer supported. New apps use Vite+.',
    );
    expect(() => parseInitArgs(['--framework', 'angular'])).toThrow(
      'init: --framework must be react, vue, svelte, or solid.',
    );
    expect(parseInitArgs(['--no-install', '--no-git'])).toMatchObject({
      install: false,
      git: false,
    });
    expect(() => parseInitArgs(['--package-manager', 'pnpm'])).toThrow('Unknown option');
    vi.stubEnv('VOID_PACKAGE_MANAGER', 'pnpm');
    expect(parseInitArgs([])).not.toHaveProperty('packageManager');
    expect(() => parseInitArgs(['--vp-create'])).toThrow('Unknown option');
  });

  it('scaffolds with --no-install without running the package manager install', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-no-install-'));
    try {
      await runInitCommand(
        root,
        parseInitArgs([
          '--framework',
          'react',
          '--starter',
          'static',
          '--deploy',
          'none',
          '--no-install',
        ]),
      );

      expect(await pathExists(join(root, 'pages', 'index.tsx'))).toBe(true);
      expect(
        mockSpawnSync.mock.calls.filter(([, args]) => Array.isArray(args) && args[0] === 'install'),
      ).toEqual([]);
      expect(summaryMessages('→').join('\n')).toContain('vp install --no-frozen-lockfile');
      expect(
        summaryMessages('✓').some(
          (message) => typeof message === 'string' && message.startsWith('Installed dependencies'),
        ),
      ).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['static', 'sqlite'])(
    'pins the %s starter compatibility date without generating .void-wrangler.jsonc',
    async (starter) => {
      await withTempDirAsync(async (root) => {
        await runInitCommand(
          root,
          parseInitArgs([
            '--framework',
            'react',
            '--starter',
            starter,
            '--deploy',
            'none',
            '--no-install',
            '--no-git',
          ]),
        );

        expect(readConfig(root)).toMatchObject({
          worker: { compatibility_date: LATEST_KNOWN_COMPAT_DATE },
        });
        // The Vite plugin generates this file on dev and build.
        expect(await pathExists(join(root, '.void-wrangler.jsonc'))).toBe(false);
      });
    },
  );

  it('uses the delegated package manager for a starter', async () => {
    vi.stubEnv('VOID_PACKAGE_MANAGER', 'npm');
    const root = await mkdtemp(join(tmpdir(), 'void-init-delegated-pm-'));
    try {
      await runInitCommand(
        root,
        parseInitArgs([
          '--framework',
          'react',
          '--starter',
          'static',
          '--deploy',
          'none',
          '--no-install',
        ]),
      );

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(pkg.devEngines.packageManager).toEqual({ name: 'npm', onFail: 'download' });
      expect(await pathExists(join(root, 'pnpm-workspace.yaml'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('scaffolds from flags without prompting when stdin is not a terminal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-flags-'));
    try {
      Object.defineProperty(process.stdin, 'isTTY', { configurable: true, get: () => false });
      await runInitCommand(
        root,
        parseInitArgs(['--framework', 'react', '--starter', 'static', '--deploy', 'none']),
      );
      expect(mockSelect).not.toHaveBeenCalled();
      expect(await pathExists(join(root, 'pages', 'index.tsx'))).toBe(true);
      expect(readDeploymentPlatform(root)).toBe('none');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('writes an ESM Vite config for a CommonJS starter', async () => {
    await withTempDirAsync(async (root) => {
      await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'commonjs' }));

      await runInitCommand(
        root,
        parseInitArgs(['--framework=svelte', '--starter=static', '--deploy=none']),
      );

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(pkg.type).toBe('commonjs');
      const viteConfig = await readFile(join(root, 'vite.config.mts'), 'utf8');
      expect(viteConfig).toContain('from "vite-plus"');
      expect(viteConfig).toContain('from "@void/svelte/plugin"');
      expect(await pathExists(join(root, 'vite.config.ts'))).toBe(false);
    });
  });

  it('fails with the missing flag instead of prompting when stdin is not a terminal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-flags-missing-'));
    try {
      Object.defineProperty(process.stdin, 'isTTY', { configurable: true, get: () => false });
      await expect(runInitCommand(root, parseInitArgs(['--starter', 'static']))).rejects.toThrow(
        'init: Pass --framework (react, vue, svelte, solid) when running without an interactive terminal.',
      );
      expect(mockSelect).not.toHaveBeenCalled();
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps a missing deployment choice retryable without a terminal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-flags-retry-'));
    const flags = ['--framework', 'react', '--starter', 'static'];
    try {
      Object.defineProperty(process.stdin, 'isTTY', { configurable: true, get: () => false });
      await expect(runInitCommand(root, parseInitArgs(flags))).rejects.toThrow(
        'init: Pass --deploy (cloudflare, void, none) when running without an interactive terminal.',
      );
      expect(await readdir(root)).toEqual([]);
      expect(mockSpawnSync).not.toHaveBeenCalled();
      expect(mockSelect).not.toHaveBeenCalled();

      await runInitCommand(root, parseInitArgs([...flags, '--deploy', 'none']));
      expect(mockSelect).not.toHaveBeenCalled();
      expect(await pathExists(join(root, 'pages', 'index.tsx'))).toBe(true);
      expect(readDeploymentPlatform(root)).toBe('none');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('init question order', () => {
  const DEPLOY_PROMPT = 'Where should this project deploy?';
  const answers: Record<string, string | undefined> = {
    'Choose a Pages framework to scaffold:': 'react',
    'Choose a Pages starter:': 'static',
    'Choose a database setup for this project:': 'none',
    [DEPLOY_PROMPT]: 'none',
  };

  it('asks where a new starter deploys before writing its files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-order-'));
    let entriesAtDeployPrompt: Array<string> | undefined;
    try {
      mockSelect.mockImplementation(async (options: { message: string }) => {
        if (options.message === DEPLOY_PROMPT) {
          entriesAtDeployPrompt = await readdir(root);
        }
        return answers[options.message];
      });

      await runInitCommand(root);

      expect(entriesAtDeployPrompt).toEqual([]);
      expect(await pathExists(join(root, 'pages', 'index.tsx'))).toBe(true);
      expect(readDeploymentPlatform(root)).toBe('none');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('leaves the folder empty when the deployment question is cancelled', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-order-cancel-'));
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('Cancelled');
    });
    try {
      mockSelect.mockImplementation((options: { message: string }) =>
        options.message === DEPLOY_PROMPT ? Symbol.for('cancel') : answers[options.message],
      );

      await expect(runInitCommand(root)).rejects.toThrow('Cancelled');

      expect(exit).toHaveBeenCalledWith(0);
      expect(await readdir(root)).toEqual([]);
    } finally {
      exit.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['an empty folder', 'Empty project detected. Creating a Pages starter.', false],
    ['an existing app', 'Existing project detected. Configuring Void.', true],
  ])('says what it does in %s before asking about Git', async (_name, message, existing) => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-order-git-'));
    // Outside CI, init asks whether to initialize Git.
    delete process.env.CI;
    try {
      if (existing) {
        await writeExistingViteApp(root, { void: '^0.0.1' });
      }
      mockSelect.mockImplementation((options: { message: string }) => answers[options.message]);
      mockConfirm.mockResolvedValue(false);

      await runInitCommand(root);

      const infoIndex = mockLogInfo.mock.calls.findIndex(([text]) => text === message);
      const gitIndex = mockConfirm.mock.calls.findIndex(
        ([options]) => options?.message === 'Initialize a git repository?',
      );
      expect(infoIndex).not.toBe(-1);
      expect(gitIndex).not.toBe(-1);
      expect(mockLogInfo.mock.invocationCallOrder[infoIndex]).toBeLessThan(
        mockConfirm.mock.invocationCallOrder[gitIndex],
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('init summary', () => {
  const STARTER_FLAGS = ['--framework', 'react', '--starter', 'sqlite', '--deploy', 'none'];

  it('describes a new starter in one line instead of listing its files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-summary-starter-'));
    // The user's shell is in the project, so the Git command needs no -C.
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    try {
      await mkdir(join(root, '.claude'));

      await runInitCommand(root, parseInitArgs(['--git', ...STARTER_FLAGS]));

      expect(await pathExists(join(root, 'pages', 'index.tsx'))).toBe(true);
      const fileSteps = mockLogStep.mock.calls.filter(([text]) =>
        /^(Created|Updated|Pinned) /.test(String(text)),
      );
      expect(fileSteps).toEqual([]);
      expect(summaryMessages('✓')).toEqual([
        'Created a React Pages starter with D1 (SQLite)',
        'Linked Void skills for Claude Code',
        INSTALLED,
        'Generated the initial database migration',
      ]);
      expect(summaryMessages('→')).toEqual([
        'Git (optional): git add -A && git commit -m "chore: initial commit"',
      ]);
      // The summary comes last, right before the success line.
      const [lastSummary] = mockLogMessage.mock.invocationCallOrder.slice(-1);
      expect(lastSummary).toBeLessThan(mockOutro.mock.invocationCallOrder[0]);
      expect(mockLogStep.mock.invocationCallOrder.every((order) => order < lastSummary)).toBe(true);
    } finally {
      cwd.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    { name: 'an older release', installs: '1.0.0', lintRules: false },
    { name: 'a release with the rules', installs: '1.99.0', lintRules: true },
    {
      name: 'an older release than the parent folder',
      installs: '1.0.0',
      parent: '1.99.0',
      lintRules: false,
    },
    {
      name: 'a newer release than the parent folder',
      installs: '1.99.0',
      parent: '1.0.0',
      lintRules: true,
    },
    { name: 'no install', lintRules: false },
    // Init keeps the one in `devDependencies`.
    {
      name: 'no install and an older development dependency',
      manifest: {
        dependencies: { void: voidPackageJson.version },
        devDependencies: { void: '1.0.0' },
      },
      lintRules: false,
    },
    {
      name: 'no install and an older dependency',
      manifest: {
        dependencies: { void: '1.0.0' },
        devDependencies: { void: voidPackageJson.version },
      },
      lintRules: true,
    },
    // The copy of the parent folder isn't the one that the app gets.
    { name: 'no install below a release with the rules', parent: '1.99.0', lintRules: false },
    {
      name: 'an install that waits for the workspace',
      parent: '1.99.0',
      workspace: true,
      lintRules: false,
    },
  ])(
    'loads the lint rules only if the Void that the project asked for has them: $name',
    async ({ installs, parent, workspace, manifest, lintRules }) => {
      const folder = await mkdtemp(join(tmpdir(), 'void-init-lint-rules-'));
      const root = join(folder, 'app');
      const install = (directory: string, version: string) => {
        const target = join(directory, 'node_modules/void');
        mkdirSync(target, { recursive: true });
        const exports = {
          '.': './index.mjs',
          ...(version === '1.99.0' && { './oxlint-plugin': './a.mjs' }),
        };
        writeFileSync(
          join(target, 'package.json'),
          JSON.stringify({ name: 'void', version, exports }),
        );
      };
      try {
        await mkdir(root);
        await writeFile(
          join(root, 'package.json'),
          JSON.stringify({
            name: 'app',
            type: 'module',
            ...(manifest ?? { devDependencies: { void: '^1.0.0' } }),
          }),
        );
        if (workspace) {
          await writeFile(join(folder, 'package.json'), '{ "name": "all", "private": true }');
          await writeFile(join(folder, 'pnpm-workspace.yaml'), "packages: ['app']\n");
        }
        if (parent) {
          install(folder, parent);
        }
        mockSpawnSync.mockImplementation((_command, args) => {
          if (installs && Array.isArray(args) && args[0] === 'install') {
            install(root, installs);
          }
          return { status: 0, stdout: '', stderr: '' };
        });
        const flags = ['--framework', 'react', '--starter', 'static', '--deploy', 'none'];

        await runInitCommand(
          root,
          parseInitArgs(installs || workspace ? flags : [...flags, '--no-install']),
        );

        const config = await readFile(join(root, 'vite.config.ts'), 'utf8');
        expect(config.includes('import { voidLint } from "void/oxlint-plugin";')).toBe(lintRules);
        expect(config.includes('extends: [cloudflare, voidLint]')).toBe(lintRules);
        const steps = summaryMessages('→').filter((step) => String(step).includes('lint rules'));
        const reason = installs ? `void@${installs} doesn't have them` : "init didn't install Void";
        expect(steps).toEqual(lintRules ? [] : [expect.stringContaining(reason)]);
        if (!lintRules) {
          expect(steps[0]).toContain(`void@${voidPackageJson.version} has them`);
          expect(steps[0]).toContain(
            'add `import { voidLint } from "void/oxlint-plugin";`, and `voidLint` to `extends` in `lint`',
          );
        }
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    },
  );

  it('says how to load the lint rules after a failed install', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-lint-rules-fails-'));
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'app', type: 'module', devDependencies: { void: '^1.0.0' } }),
      );
      mockSpawnSync.mockReturnValue({ status: 1, stdout: '', stderr: '' });
      const flags = ['--framework', 'react', '--starter', 'static', '--deploy', 'none'];

      await expect(runInitCommand(root, parseInitArgs(flags))).rejects.toThrow('exit code 1');

      expect(summaryMessages('→')).toEqual([
        expect.stringContaining("vite.config.ts doesn't load Void's lint rules"),
        expect.stringContaining('to finish setup'),
      ]);
    } finally {
      write.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the output of the install and of drizzle-kit off the terminal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-summary-quiet-'));
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      mockSpawnSync.mockImplementation((command, args, options) => {
        const generateCwd = drizzleGenerateCwd(command, args, options);
        if (generateCwd) {
          writeMockGeneratedMigration(generateCwd);
        }
        return { status: 0, stdout: 'added 181 packages\n', stderr: 'npm warn deprecated\n' };
      });

      await runInitCommand(root, parseInitArgs(STARTER_FLAGS));

      // Without a terminal there is no spinner. Each step logs one line when it starts.
      expect(mockLogStep.mock.calls).toEqual([
        ['Installing dependencies with vp'],
        ['Generating the initial database migration'],
      ]);
      expect(write).not.toHaveBeenCalled();
      expect(mockLogError).not.toHaveBeenCalled();
      expect(summaryMessages('✓')).toEqual([
        'Created a React Pages starter with D1 (SQLite)',
        INSTALLED,
        'Generated the initial database migration',
      ]);
    } finally {
      write.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    [
      'sqlite',
      'Created a React Pages starter with D1 (SQLite)',
      `Run \`vp install --no-frozen-lockfile\`, then \`${PROJECT_VOID_BIN} db generate\` to finish setup`,
    ],
    [
      'static',
      'Created a static React Pages starter',
      'Run `vp install --no-frozen-lockfile` to finish setup',
    ],
  ])(
    'prints the output of a failed install and what is left to run for the %s starter',
    async (starter, created, nextStep) => {
      const root = await mkdtemp(join(tmpdir(), 'void-init-summary-install-fails-'));
      // The user's shell is in the project, so the commands need no `cd`.
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
      const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      try {
        mockSpawnSync.mockImplementation((_command, args) =>
          Array.isArray(args) && args[0] === 'install'
            ? { status: 1, stdout: 'resolving packages\n', stderr: 'ERR registry unreachable' }
            : { status: 0, stdout: '', stderr: '' },
        );

        await expect(
          runInitCommand(
            root,
            parseInitArgs(['--framework', 'react', '--starter', starter, '--deploy', 'none']),
          ),
        ).rejects.toThrow('vp install failed with exit code 1');

        expect(mockLogError.mock.calls).toEqual([
          ['Failed to install dependencies with vp', { output: process.stdout }],
        ]);
        expect(write.mock.calls.map(([chunk]) => String(chunk)).join('')).toBe(
          'resolving packages\nERR registry unreachable\n',
        );
        expect(mockLogWarn.mock.calls).toEqual([['Setup did not finish. Done so far:']]);
        // The failed step, its output, then what init had done.
        expect(mockLogError.mock.invocationCallOrder[0]).toBeLessThan(
          write.mock.invocationCallOrder[0],
        );
        expect(write.mock.invocationCallOrder[0]).toBeLessThan(
          mockLogWarn.mock.invocationCallOrder[0],
        );
        expect(summaryMessages('✓')).toEqual([created]);
        expect(summaryMessages('→')).toEqual([nextStep]);
        expect(drizzleGenerateCalls()).toEqual([]);
        expect(mockOutro).not.toHaveBeenCalled();
      } finally {
        write.mockRestore();
        cwd.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('names the command that creates the migration when drizzle-kit fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-summary-migration-fails-'));
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      mockSpawnSync.mockImplementation((command, args, options) =>
        drizzleGenerateCwd(command, args, options)
          ? { status: 1, stdout: '', stderr: 'drizzle-kit: simulated crash\n' }
          : { status: 0, stdout: '', stderr: '' },
      );

      await expect(runInitCommand(root, parseInitArgs(STARTER_FLAGS))).rejects.toThrow(
        'Failed to generate the initial database migration.',
      );

      expect(write.mock.calls).toEqual([['drizzle-kit: simulated crash\n']]);
      expect(mockLogError).not.toHaveBeenCalled();
      expect(mockLogWarn.mock.calls).toEqual([['Setup did not finish. Done so far:']]);
      expect(summaryMessages('✓')).toEqual([
        'Created a React Pages starter with D1 (SQLite)',
        INSTALLED,
      ]);
      expect(summaryMessages('→')).toEqual([
        `Run \`${PROJECT_VOID_BIN} db generate\` to finish setup`,
      ]);
    } finally {
      write.mockRestore();
      cwd.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('stops the install and says how to finish it when init exits during it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-summary-install-exit-'));
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const exitListeners = process.listeners('exit');
    const interruptListeners = process.listeners('SIGINT');
    const exitCode = process.exitCode;
    let run: Promise<void> | undefined;
    try {
      mockSpawnSync.mockImplementation((_command, args) =>
        Array.isArray(args) && args[0] === 'install'
          ? { status: 0, hang: true }
          : { status: 0, stdout: '', stderr: '' },
      );
      run = runInitCommand(root, parseInitArgs(STARTER_FLAGS));
      await vi.waitFor(() => expect(hangingCommands).toHaveLength(1));

      // Ctrl+C at a spinner exits the process with 0, which runs the exit
      // listeners in order. Call the ones this run added.
      for (const listener of process.listeners('exit')) {
        if (!exitListeners.includes(listener)) {
          listener(0);
        }
      }

      // An interrupted install is not a success for the caller.
      expect(process.exitCode).toBe(130);

      // The stopped step comes first. Without a terminal it is a red ■ line,
      // as a cancelled spinner is in a terminal.
      expect(mockLogError.mock.calls).toEqual([
        ['Installing dependencies with vp', { output: process.stdout }],
      ]);
      expect(mockLogWarn.mock.calls).toEqual([['Setup did not finish. Done so far:']]);
      expect(mockLogError.mock.invocationCallOrder[0]).toBeLessThan(
        mockLogWarn.mock.invocationCallOrder[0],
      );
      // The installer runs in its own process group, which init stops as a whole.
      if (process.platform === 'win32') {
        expect(mockSpawnSync).toHaveBeenCalledWith(
          'taskkill',
          ['/PID', String(HANGING_COMMAND_PID), '/T', '/F'],
          expect.anything(),
        );
      } else {
        expect(mockSpawnSync).toHaveBeenCalledWith(
          'vp',
          ['install', '--no-frozen-lockfile'],
          expect.objectContaining({ detached: true }),
        );
        expect(kill.mock.calls).toEqual([[-HANGING_COMMAND_PID, 'SIGTERM']]);
      }
      // A signal to init does not reach that group, so init listens for it
      // while the installer runs.
      expect(process.listeners('SIGINT')).toHaveLength(interruptListeners.length + 1);
      expect(summaryMessages('✓')).toEqual(['Created a React Pages starter with D1 (SQLite)']);
      expect(summaryMessages('→')).toEqual([
        `Run \`vp install --no-frozen-lockfile\`, then \`${PROJECT_VOID_BIN} db generate\` to finish setup`,
      ]);

      // The run removes its listeners when the command ends.
      hangingCommands.pop()!();
      await run;
      expect(process.listeners('exit')).toEqual(exitListeners);
      expect(process.listeners('SIGINT')).toEqual(interruptListeners);
    } finally {
      // After a failed assertion too, so that no listener of this run remains.
      for (const finish of hangingCommands.splice(0)) {
        finish();
      }
      await run?.catch(() => {});
      process.exitCode = exitCode;
      kill.mockRestore();
      cwd.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('removes what drizzle-kit wrote when init exits during it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-summary-migration-exit-'));
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const exitListeners = process.listeners('exit');
    const exitCode = process.exitCode;
    const migrations = join(root, 'db', 'migrations');
    let run: Promise<void> | undefined;
    try {
      mockSpawnSync.mockImplementation((command, args, options) => {
        const generateCwd = drizzleGenerateCwd(command, args, options);
        if (!generateCwd) {
          return { status: 0, stdout: '', stderr: '' };
        }
        // drizzle-kit has written the journal entry, and not the SQL file yet.
        writeMockGeneratedMigration(generateCwd);
        rmSync(join(migrations, '0000_generated.sql'));
        return { status: null, hang: true };
      });
      run = runInitCommand(root, parseInitArgs(STARTER_FLAGS));
      await vi.waitFor(() => expect(hangingCommands).toHaveLength(1));
      expect(await pathExists(join(migrations, 'meta', '_journal.json'))).toBe(true);

      for (const listener of process.listeners('exit')) {
        if (!exitListeners.includes(listener)) {
          listener(0);
        }
      }

      // With the journal entry left behind, `void db generate` would find no
      // schema changes and never write the SQL file.
      expect(await pathExists(join(migrations, 'meta'))).toBe(false);
      expect(await listMigrationSqlFiles(root)).toEqual([]);
      if (process.platform !== 'win32') {
        expect(kill.mock.calls).toEqual([[-HANGING_COMMAND_PID, 'SIGTERM']]);
      }
      expect(mockLogError.mock.calls).toEqual([
        ['Generating the initial database migration', { output: process.stdout }],
      ]);
      expect(mockLogWarn.mock.calls).toEqual([['Setup did not finish. Done so far:']]);
      expect(summaryMessages('✓')).toEqual([
        'Created a React Pages starter with D1 (SQLite)',
        INSTALLED,
      ]);
      expect(summaryMessages('→')).toEqual([
        `Run \`${PROJECT_VOID_BIN} db generate\` to finish setup`,
      ]);

      // The stopped drizzle-kit ends without an exit code.
      hangingCommands.pop()!();
      await expect(run).rejects.toThrow('Failed to generate the initial database migration.');
    } finally {
      for (const finish of hangingCommands.splice(0)) {
        finish();
      }
      await run?.catch(() => {});
      process.exitCode = exitCode;
      kill.mockRestore();
      cwd.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['a vp on PATH', 0, 'vp install --no-frozen-lockfile'],
    // `vp install` would not run for this user. The starter pins a Vite+ version.
    [
      'no vp',
      1,
      expect.stringMatching(/^npx -p vite-plus@\d+\.\d+\.\d+ vp install --no-frozen-lockfile$/),
    ],
  ])(
    'names an install that the user can run with %s when a Vite+ install fails',
    async (_vp, probeStatus, manualCommand) => {
      const root = await mkdtemp(join(tmpdir(), 'void-init-summary-vite-plus-install-fails-'));
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
      const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      try {
        mockSpawnSync.mockImplementation((command, args) => {
          if (command === 'vp' && Array.isArray(args) && args[0] === '--version') {
            return { status: probeStatus };
          }
          return Array.isArray(args) && args.includes('install')
            ? { status: 1, stdout: '', stderr: '' }
            : { status: 0, stdout: '', stderr: '' };
        });

        await expect(
          runInitCommand(
            root,
            parseInitArgs(['--framework', 'react', '--starter', 'sqlite', '--deploy', 'none']),
          ),
        ).rejects.toThrow('vp install failed with exit code 1');

        const [nextStep, ...others] = summaryMessages('→');
        expect(others).toEqual([]);
        const command = /^Run `(.+)`, then `.+ db generate` to finish setup$/.exec(
          String(nextStep),
        )?.[1];
        expect(command).toEqual(manualCommand);
      } finally {
        write.mockRestore();
        cwd.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('points the Git command at a new subfolder by its path from the shell', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-summary-subfolder-'));
    // The user's shell stays in the parent directory.
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    try {
      await mkdir(join(root, 'existing-project'));
      mockSelect.mockResolvedValueOnce('subfolder');
      mockText.mockResolvedValueOnce('my-new-app');

      await runInitCommand(root, parseInitArgs(['--git', ...STARTER_FLAGS]));

      expect(summaryMessages('→')).toEqual([
        'Git (optional): git -C my-new-app add -A && git -C my-new-app commit -m "chore: initial commit"',
      ]);
      expect(String(mockOutro.mock.calls.at(-1)?.[0])).toContain(
        'Run `cd my-new-app && vp dev` to start developing.',
      );
    } finally {
      cwd.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('lists the files it created and changed in an existing project', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'void-init-summary-existing-')));
    try {
      await writeExistingViteApp(root);
      await writeFile(
        join(root, 'vite.config.ts'),
        'import { defineConfig } from "vite";\n\nexport default defineConfig({\n  plugins: [],\n});\n',
      );
      await writeFile(join(root, 'tsconfig.json'), '{ "compilerOptions": { "strict": true } }\n');
      await mkdir(join(root, '.claude'));
      mockSelect.mockResolvedValue('none');
      mockConfirm.mockResolvedValue(false);

      await runInitCommand(root);

      expect(summaryMessages('✓')).toEqual([
        [
          'Configured Void',
          '+ .gitignore',
          '+ void.config.ts',
          '~ package.json    added void and dev/build scripts',
          '~ vite.config.ts  added voidPlugin()',
          '~ tsconfig.json   extends .void/tsconfig.json, added void/env to types',
        ],
        'Linked Void skills for Claude Code',
        INSTALLED,
      ]);
      expect(summaryMessages('→')).toEqual([VITE_PLUS_HINT]);

      // The mocked install left nothing in node_modules.
      writeInstalledVoid(root);
      mockLogMessage.mockClear();
      await runInitCommand(root);

      // The skills are already linked, too.
      expect(summaryMessages('✓')).toEqual(['Void is already set up. No files changed.']);
      expect(summaryMessages('→')).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps an app's @cloudflare/workers-types", async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-workers-types-'));
    try {
      await writeExistingViteApp(root);
      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      pkg.devDependencies = { ...pkg.devDependencies, '@cloudflare/workers-types': '^5.0.0' };
      await writeFile(join(root, 'package.json'), JSON.stringify(pkg) + '\n');
      await writeFile(
        join(root, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { types: ['@cloudflare/workers-types'] } }) + '\n',
      );
      mockSelect.mockResolvedValue('none');
      mockConfirm.mockResolvedValue(false);

      await runInitCommand(root);

      const after = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(after.devDependencies['@cloudflare/workers-types']).toBe('^5.0.0');
      const tsconfig = JSON.parse(await readFile(join(root, 'tsconfig.json'), 'utf8'));
      expect(tsconfig.compilerOptions.types).toEqual(['@cloudflare/workers-types', 'void/env']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('lists a root Wrangler config that it creates as a new file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-summary-wrangler-'));
    try {
      // Targeted init writes no void.config.ts, so the Cloudflare config goes to the root.
      await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { astro: '*' } }));

      await runInitCommand(root, { tsconfig: true, github: false });

      expect(await pathExists(join(root, 'void.config.ts'))).toBe(false);
      expect(summaryMessages('✓')).toEqual([
        ['Configured Void', '+ tsconfig.json', '+ .gitignore', '+ wrangler.jsonc'],
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('lists the files that the config migration creates as new files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-summary-migration-'));
    try {
      await writeExistingViteApp(root);
      await writeFile(
        join(root, 'vite.config.ts'),
        'import { defineConfig } from "vite";\n\nexport default defineConfig({\n  plugins: [],\n});\n',
      );
      await writeFile(join(root, 'tsconfig.json'), '{ "compilerOptions": { "strict": true } }\n');
      await writeFile(join(root, 'wrangler.jsonc'), '{ "name": "app" }\n');
      mockSelect.mockResolvedValue('none');
      mockConfirm.mockResolvedValue(false);

      await runInitCommand(root);

      expect(await pathExists(join(root, 'wrangler.jsonc'))).toBe(false);
      // Later steps change void.config.ts and .gitignore again, and no other
      // step records void.lock.json.
      expect(summaryMessages('✓')).toEqual([
        [
          'Configured Void',
          '+ void.config.ts',
          '+ void.lock.json',
          '+ .gitignore',
          '~ package.json    added void and dev/build scripts',
          '~ vite.config.ts  added voidPlugin()',
          '~ tsconfig.json   extends .void/tsconfig.json, added void/env to types',
        ],
        // The list of files does not show that the migration deleted wrangler.jsonc.
        'Migrated project configuration to void.config.ts',
        INSTALLED,
      ]);
      expect(summaryMessages('→')).toEqual([
        'Commit void.config.ts and void.lock.json',
        VITE_PLUS_HINT,
      ]);
      expect(mockLogStep).not.toHaveBeenCalledWith(expect.stringContaining('Migrated'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('finishes a migration that left void.json beside void.config.ts without a terminal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-summary-migration-resume-'));
    try {
      await writeExistingViteApp(root);
      await writeFile(join(root, 'void.json'), '{ "routing": { "prerender": ["/"] } }\n');
      await writeFile(
        join(root, 'void.config.ts'),
        renderVoidConfig({ routing: { prerender: ['/'] } }),
      );
      Object.defineProperty(process.stdin, 'isTTY', { configurable: true, get: () => false });

      await runInitCommand(root, parseInitArgs(['--deploy', 'none', '--no-git']));

      expect(await pathExists(join(root, 'void.json'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('asks to commit only void.config.ts when the migration wrote no lock file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-summary-migration-json-'));
    try {
      await writeExistingViteApp(root);
      // Only a Cloudflare config gives the migration something to lock.
      await writeFile(join(root, 'void.json'), '{ "routing": { "prerender": ["/"] } }\n');

      await runInitCommand(root, { tsconfig: true, github: false });

      expect(await pathExists(join(root, 'void.json'))).toBe(false);
      expect(await pathExists(join(root, 'void.lock.json'))).toBe(false);
      expect(summaryMessages('✓')).toContain('Migrated project configuration to void.config.ts');
      expect(summaryMessages('→')).toContain('Commit void.config.ts');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('lists what two steps added to void.lock.json without repeating it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-summary-lock-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({
          name: 'app',
          dependencies: { astro: '*' },
          devDependencies: { void: '*' },
        }),
      );
      writeInstalledVoid(root);
      // Init does not rewrite authored TypeScript, so it pins the date in the
      // lock. The Astro step then finds the date there and adds only its flag.
      await writeFile(
        join(root, 'void.config.ts'),
        "import { defineConfig } from 'void/config';\nexport default defineConfig({ remote: process.env.REMOTE === '1' });\n",
      );
      await writeFile(
        join(root, 'void.lock.json'),
        JSON.stringify({ version: 1, source: {}, resolved: {}, text: '{}\n' }) + '\n',
      );
      mockSelect.mockResolvedValue('none');
      mockConfirm.mockResolvedValue(false);

      await runInitCommand(root);

      expect(summaryMessages('✓')[0]).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /^~ void\.lock\.json +pinned compatibility_date, added nodejs_als$/,
          ),
        ]),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('names every agent whose skills it linked', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-summary-agents-'));
    try {
      await writeExistingViteApp(root);
      // Codex and Cursor read the same skills folder.
      await mkdir(join(root, '.codex'));
      await mkdir(join(root, '.cursor'));

      await runInitCommand(root, { tsconfig: true, github: false });

      expect(summaryMessages('✓')).toContain('Linked Void skills for Codex and Cursor');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not call Void set up after a targeted run that changed no files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-summary-targeted-'));
    try {
      // --tsconfig adds neither the void dependency nor its Vite plugin.
      await writeExistingViteApp(root);

      await runInitCommand(root, { tsconfig: true, github: false });
      mockLogMessage.mockClear();
      await runInitCommand(root, { tsconfig: true, github: false });

      expect(summaryMessages('✓')).toEqual(['No files changed.']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Root can write to a read-only file.
  it.skipIf(process.getuid?.() === 0)('does not list a file that it failed to write', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-summary-readonly-'));
    const tsconfigPath = join(root, 'tsconfig.json');
    const original = '{ "compilerOptions": { "strict": true } }\n';
    try {
      await writeExistingViteApp(root);
      // The run stops here, before it changes any other file.
      await writeFile(tsconfigPath, original);
      await chmod(tsconfigPath, 0o444);

      await expect(runInitCommand(root, { tsconfig: true, github: false })).rejects.toThrow(
        /EACCES|EPERM/,
      );

      expect(await readFile(tsconfigPath, 'utf8')).toBe(original);
      expect(mockLogWarn).not.toHaveBeenCalled();
    } finally {
      await chmod(tsconfigPath, 0o644);
      await rm(root, { recursive: true, force: true });
    }
  });

  it('lists the files it already changed when a later question is cancelled', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-summary-cancel-'));
    // The real process.exit() runs the exit listener that init-report.test.ts covers.
    // This one throws, so init reports the same way as for a failed step.
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('Cancelled');
    });
    try {
      await writeExistingViteApp(root);
      await writeFile(
        join(root, 'vite.config.ts'),
        'import { defineConfig } from "vite";\n\nexport default defineConfig({\n  plugins: [],\n});\n',
      );
      await writeFile(join(root, 'tsconfig.json'), '{ "compilerOptions": { "strict": true } }\n');
      // Init configures an existing project before its first question, about the database.
      mockSelect.mockResolvedValue(Symbol.for('cancel'));

      await expect(runInitCommand(root)).rejects.toThrow('Cancelled');

      expect(exit).toHaveBeenCalledWith(0);
      expect(mockLogWarn.mock.calls).toEqual([
        [
          [
            'Setup did not finish. Files changed so far:',
            '+ .gitignore',
            '+ void.config.ts',
            '~ package.json    added void and dev/build scripts',
            '~ vite.config.ts  added voidPlugin()',
            '~ tsconfig.json   extends .void/tsconfig.json, added void/env to types',
          ].join('\n'),
        ],
      ]);
      expect(mockLogMessage).not.toHaveBeenCalled();
      expect(mockOutro).not.toHaveBeenCalled();
    } finally {
      exit.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('GitHub Actions deployment workflows', () => {
  it('requires a selected URL for a Void deployment workflow', () => {
    expect(() => getWorkflowYaml('/project', 'npm', 'my-app', 'void')).toThrow('void connect');
  });
  it('scaffolds the direct Cloudflare deployment path with a scoped API token', () => {
    const yaml = getWorkflowYaml('/project', 'npm', null, 'cloudflare');
    expect(yaml).toContain('name: Deploy to Cloudflare');
    expect(yaml).toContain('CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}');
    expect(yaml).toContain('DATABASE_URL: ${{ secrets.DATABASE_URL }}');
    expect(yaml).toContain(
      'CLOUDFLARE_WORKERS_SUBDOMAIN: ${{ vars.CLOUDFLARE_WORKERS_SUBDOMAIN }}',
    );
    expect(yaml).toContain('CF_ACCESS_CLIENT_ID: ${{ secrets.CF_ACCESS_CLIENT_ID }}');
    expect(yaml).toContain('CF_ACCESS_CLIENT_SECRET: ${{ secrets.CF_ACCESS_CLIENT_SECRET }}');
    expect(yaml).toContain('npx void deploy --platform cloudflare');
    expect(yaml).toContain('contents: read');
    expect(yaml).not.toContain('id-token: write');
    expect(yaml).not.toContain('VOID_TOKEN');
  });

  it('sets up a supported Node before bunx runs the CLI in Bun workflows', () => {
    // bunx runs the CLI with the `node` on PATH, which is the runner's default Node.
    const yaml = getWorkflowYaml('/project', 'bun', null, 'cloudflare');
    expect(yaml).toContain(
      '      - uses: oven-sh/setup-bun@v2\n' +
        '      - uses: actions/setup-node@v6\n' +
        '        with:\n' +
        '          node-version: lts/*\n' +
        '          check-latest: true\n' +
        '      - run: bun install --frozen-lockfile\n',
    );
    expect(yaml.indexOf('actions/setup-node@v6')).toBeLessThan(
      yaml.indexOf('bunx void deploy --platform cloudflare'),
    );

    const managed = getWorkflowYaml(
      '/project',
      'bun',
      'my-app',
      'void',
      'https://api.company.example',
    );
    expect(managed.indexOf('actions/setup-node@v6')).toBeGreaterThan(-1);
    expect(managed.indexOf('actions/setup-node@v6')).toBeLessThan(
      managed.indexOf('bunx void connect'),
    );
  });

  it.each(['24.22.1', '24'])(
    'uses .node-version %s for the Bun workflow Node without a stale cached release',
    async (pin) => {
      const root = await mkdtemp(join(tmpdir(), 'void-init-bun-node-'));
      try {
        await writeFile(join(root, '.node-version'), `${pin}\n`);
        const yaml = getWorkflowYaml(root, 'bun', null, 'cloudflare');
        expect(yaml).toContain(
          '      - uses: actions/setup-node@v6\n' +
            '        with:\n' +
            '          node-version-file: .node-version\n' +
            '          check-latest: true\n' +
            '      - run: bun install --frozen-lockfile\n',
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('asks setup-node for the latest LTS release instead of a cached one', () => {
    const yaml = getWorkflowYaml('/project', 'pnpm', null, 'cloudflare');
    expect(yaml).toContain(
      '        with:\n' +
        '          node-version: lts/*\n' +
        '          check-latest: true\n' +
        '          cache: pnpm\n',
    );
  });

  it.each([
    ['latest before pnpm has installed the project', undefined, 'latest'],
    ['the major that pnpm wrote as YAML', 'layoutVersion: 5\npackageManager: pnpm@10.28.0\n', '10'],
    [
      'the major that pnpm wrote as JSON',
      '{\n  "layoutVersion": 5,\n  "packageManager": "pnpm@12.26.0",\n  "pendingBuilds": []\n}\n',
      '12',
    ],
  ])('gives pnpm/action-setup %s', async (_name, modules, version) => {
    await withTempDir(async (root) => {
      // What init writes for a new Vite+ project: pnpm without a version.
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ devEngines: { packageManager: { name: 'pnpm', onFail: 'download' } } }),
      );
      if (modules) {
        await mkdir(join(root, 'node_modules'));
        await writeFile(join(root, 'node_modules', '.modules.yaml'), modules);
      }
      expect(getWorkflowYaml(root, 'pnpm', null, 'cloudflare')).toContain(
        `          PNPM_FALLBACK: '${version}'\n`,
      );
    });
  });

  it('uses a fallback only while the checked-out manifest has no pnpm version', async () => {
    const { execFileSync } =
      await vi.importActual<typeof import('node:child_process')>('node:child_process');
    await withTempDir(async (root) => {
      const manifest = join(root, 'package.json');
      await writeFile(manifest, '{"type":"module"}');
      const workflow = parseYaml(getWorkflowYaml(root, 'pnpm', null, 'cloudflare')) as {
        jobs: {
          deploy: {
            steps: Array<{
              id?: string;
              uses?: string;
              shell?: string;
              run?: string;
              env?: Record<string, string>;
              with?: { version?: string };
            }>;
          };
        };
      };
      const steps = workflow.jobs.deploy.steps;
      const select = steps.find((step) => step.id === 'pnpm');
      expect(select?.shell).toBe('node {0}');
      expect(steps.find((step) => step.uses === 'pnpm/action-setup@v6')?.with?.version).toBe(
        '${{ steps.pnpm.outputs.version }}',
      );
      const script = join(root, 'runner-script.cjs');
      const output = join(root, 'output');
      await writeFile(script, select!.run!);
      for (const [pkg, expected] of [
        [{ packageManager: 'pnpm@10.28.0' }, ''],
        [{ packageManager: 'pnpm@12.26.0+sha512.0123abcd' }, ''],
        [{ devEngines: { packageManager: { name: 'pnpm', version: '^12.0.0' } } }, ''],
        [
          { devEngines: { packageManager: [{ name: 'pnpm', version: '^12.0.0' }] } },
          'version=latest',
        ],
        [
          { devEngines: { packageManager: { name: 'pnpm', onFail: 'download' } } },
          'version=latest',
        ],
        [{}, 'version=latest'],
      ] as const) {
        await writeFile(manifest, JSON.stringify(pkg));
        await writeFile(output, '');
        execFileSync(process.execPath, [script], {
          cwd: root,
          env: { ...process.env, ...select!.env, GITHUB_OUTPUT: output },
        });
        expect((await readFile(output, 'utf8')).trim()).toBe(expected);
      }
    });
  });

  it('retains the GitHub OIDC workflow for managed deployments', () => {
    const yaml = getWorkflowYaml(
      '/project',
      'npm',
      'my-app',
      'void',
      'https://api.company.example',
    );
    expect(yaml).toContain('name: Deploy to Void');
    expect(yaml).toContain('id-token: write');
    expect(yaml).toContain(
      "VOID_API_URL: ${{ vars.VOID_API_URL || 'https://api.company.example' }}",
    );
    expect(yaml).toContain('npx void connect "$VOID_API_URL" --no-login');
    expect(yaml.indexOf('npx void connect')).toBeLessThan(yaml.indexOf('npx void deploy'));
    expect(yaml).toContain('npx void deploy --platform void --project "$VOID_PROJECT"');
  });
});

async function expectPnpmAllowBuilds(root: string): Promise<void> {
  const yaml = await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8');
  expect(yaml.match(/^allowBuilds:\n(?: {2}.*\n)*/m)?.[0]).toBe(
    'allowBuilds:\n  better-sqlite3: false\n  esbuild: true\n  sharp: true\n  workerd: true\n',
  );
  expect(yaml).not.toContain('onlyBuiltDependencies:');
}

vi.mock('../../src/cli/interactive-prompts.ts', () => import('@voidzero-dev/vite-plus-prompts'));
vi.mock('@voidzero-dev/vite-plus-prompts', () => ({
  settings: { accessible: false },
  intro: vi.fn(),
  outro: (...args: Parameters<typeof mockOutro>) => mockOutro(...args),
  note: (...args: Parameters<typeof mockNote>) => mockNote(...args),
  log: {
    success: vi.fn(),
    warn: (...args: Parameters<typeof mockLogWarn>) => mockLogWarn(...args),
    error: (...args: Parameters<typeof mockLogError>) => mockLogError(...args),
    info: (...args: Parameters<typeof mockLogInfo>) => mockLogInfo(...args),
    step: (...args: Parameters<typeof mockLogStep>) => mockLogStep(...args),
    message: (...args: Parameters<typeof mockLogMessage>) => mockLogMessage(...args),
  },
  confirm: (...args: Parameters<typeof mockConfirm>) => mockConfirm(...args),
  select: (...args: Parameters<typeof mockSelect>) => mockSelect(...args),
  text: (...args: Parameters<typeof mockText>) => mockText(...args),
  spinner: () => ({ start: vi.fn(), stop: vi.fn(), message: vi.fn() }),
  isCI: () => false,
  isCancel: (value: unknown) => value === Symbol.for('cancel'),
  cancel: vi.fn(),
}));

vi.mock('../../src/cli/cloudflare-session.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/cloudflare-session.ts')>()),
  runCloudflareAuthOperation: (root: string, operation: CloudflareOperation) =>
    mockCloudflareAuth(root, operation),
}));

vi.mock('../../src/cli/auth', () => ({
  getApiUrl: (...args: Parameters<typeof mockGetApiUrl>) => mockGetApiUrl(...args),
  getToken: (...args: Parameters<typeof mockGetToken>) => mockGetToken(...args),
  runPlatformLogin: (...args: Parameters<typeof mockRunLogin>) => mockRunLogin(...args),
  savePlatformToken: (...args: Parameters<typeof mockSaveToken>) => mockSaveToken(...args),
  getSiteDomain: () => 'void.app',
}));

vi.mock('../../src/cli/platform-cmd', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/platform-cmd.ts')>()),
  discoverPlatform: (...args: Parameters<typeof mockDiscoverPlatform>) =>
    mockDiscoverPlatform(...args),
}));

vi.mock('../../src/cli/client', () => ({
  PlatformApiError: class PlatformApiError extends Error {
    readonly status = 500;
    readonly code = undefined;
    readonly body = undefined;
  },
  PlatformClient: class {
    readonly apiUrl: string;

    constructor(_token: string, options?: string | { apiUrl?: string }) {
      this.apiUrl =
        (typeof options === 'string' ? options : options?.apiUrl) ??
        mockGetApiUrl() ??
        'https://api.example.com';
    }

    listProjects(...args: Parameters<typeof mockListProjects>) {
      return mockListProjects(...args);
    }

    createProject(...args: Parameters<typeof mockCreateProject>) {
      return mockCreateProject(...args);
    }
  },
}));

vi.mock('node:child_process', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  return {
    spawnSync: (...args: Parameters<typeof mockSpawnSync>) => mockSpawnSync(...args),
    // Init runs installs and drizzle-kit with `spawn`, behind a spinner. Answer
    // them from the same mock, so a test sets one result for both kinds of call.
    spawn: (...args: Parameters<typeof mockSpawnSync>) => {
      const result = mockSpawnSync(...args);
      const child = Object.assign(new EventEmitter(), {
        // No process has this id, so a signal to it reaches nothing.
        pid: result?.hang ? HANGING_COMMAND_PID : undefined,
      });
      const { stdio } = args[2] as { stdio?: ['ignore', number, number] | Array<'pipe'> };
      // Cloudflare operations read their output from pipes; other commands write to a file.
      const piped = stdio?.[1] === 'pipe';
      const pipes = {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      };
      if (piped) {
        Object.assign(child, pipes);
      } else {
        if (result?.stdout) {
          writeSync(stdio![1] as number, result.stdout);
        }
        if (result?.stderr) {
          writeSync(stdio![2] as number, result.stderr);
        }
      }
      const finish = (): void => {
        if (result?.error) {
          child.emit('error', result.error);
        } else if (piped) {
          pipes.stdout.end(result?.stdout);
          pipes.stderr.end(result?.stderr);
          setImmediate(() => child.emit('close', result?.status ?? null, null));
        } else {
          child.emit('exit', result?.status ?? null);
        }
      };
      if (result?.hang) {
        // The command keeps running until the test ends it.
        hangingCommands.push(finish);
      } else {
        queueMicrotask(finish);
      }
      return child;
    },
  };
});

async function withTempDir(run: (root: string) => Promise<void> | void): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'void-init-'));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function withTempDirAsync(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'void-init-'));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function writeMockGeneratedMigration(root: string): void {
  const schema = readFileSync(join(root, 'db', 'schema.ts'), 'utf8');
  const isPostgres = schema.includes('from "void/schema-pg"');
  const migrationsDir = join(root, 'db', 'migrations');
  const metaDir = join(migrationsDir, 'meta');
  mkdirSync(metaDir, { recursive: true });

  writeFileSync(
    join(migrationsDir, '0000_generated.sql'),
    isPostgres
      ? `CREATE TABLE "messages" (
  "id" serial PRIMARY KEY NOT NULL,
  "text" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
`
      : `CREATE TABLE \`messages\` (
  \`id\` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  \`text\` text NOT NULL,
  \`created_at\` text DEFAULT (datetime('now')) NOT NULL
);
`,
  );
  writeFileSync(
    join(metaDir, '_journal.json'),
    JSON.stringify(
      {
        version: '7',
        dialect: isPostgres ? 'postgresql' : 'sqlite',
        entries: [{ idx: 0, version: '6', when: 0, tag: '0000_generated', breakpoints: true }],
      },
      null,
      2,
    ) + '\n',
  );
  writeFileSync(
    join(metaDir, '0000_snapshot.json'),
    JSON.stringify({ version: '6', dialect: isPostgres ? 'postgresql' : 'sqlite' }, null, 2) + '\n',
  );
}

async function listMigrationSqlFiles(root: string): Promise<Array<string>> {
  const migrationsDir = join(root, 'db', 'migrations');
  if (!(await pathExists(migrationsDir))) {
    return [];
  }
  return (await readdir(migrationsDir)).filter((entry) => entry.endsWith('.sql')).sort();
}

/** The cwd of a mocked `drizzle-kit generate` spawn, or undefined for any other spawn. */
function drizzleGenerateCwd(command: unknown, args: unknown, options: unknown): string | undefined {
  if (command !== process.execPath || !Array.isArray(args) || args[1] !== 'generate') {
    return undefined;
  }
  const cwd = (options as { cwd?: unknown } | null | undefined)?.cwd;
  return typeof cwd === 'string' ? cwd : undefined;
}

/** Every spawn succeeds; drizzle-kit writes a migration and `yarn install` runs `onYarnInstall`. */
function mockSpawnSuccess(onYarnInstall?: (cwd: string) => void): void {
  mockSpawnSync.mockImplementation((command, args, options) => {
    const cwd = (options as { cwd?: unknown } | null | undefined)?.cwd;
    if (
      onYarnInstall &&
      command === 'yarn' &&
      Array.isArray(args) &&
      args[0] === 'install' &&
      typeof cwd === 'string'
    ) {
      onYarnInstall(cwd);
    }
    const generateCwd = drizzleGenerateCwd(command, args, options);
    if (generateCwd) {
      writeMockGeneratedMigration(generateCwd);
    }
    return { status: 0, stdout: '', stderr: '' };
  });
}

function installCalls() {
  return mockSpawnSync.mock.calls.filter(
    (call) => Array.isArray(call[1]) && call[1][0] === 'install',
  );
}

function drizzleGenerateCalls() {
  return mockSpawnSync.mock.calls.filter(
    (call) => Array.isArray(call[1]) && call[1][1] === 'generate',
  );
}

function workspaceNotes() {
  return mockNote.mock.calls.filter((call) => call[1] === 'Workspace subpackage');
}

/** The closing summary lines init printed with `symbol`: ✓ for finished work, → for next steps. */
function summaryMessages(symbol: '✓' | '→'): Array<string | Array<string>> {
  return mockLogMessage.mock.calls
    .filter(([, options]) => stripVTControlCharacters(String(options?.symbol)) === symbol)
    .map(([message]) => message);
}

/** The summary line for an install. The mocked installer finishes at once. */
const INSTALLED = expect.stringMatching(/^Installed dependencies in (\d+ms|\d\.\ds|\d+s)$/);
const PROJECT_VOID_BIN =
  process.platform === 'win32'
    ? String.raw`.\node_modules\.bin\void.cmd`
    : './node_modules/.bin/void';

function writeInstalledVoid(dir: string): void {
  mkdirSync(join(dir, 'node_modules', 'void'), { recursive: true });
  writeFileSync(
    join(dir, 'node_modules', 'void', 'package.json'),
    JSON.stringify({ name: 'void', version: '0.0.0' }, null, 2) + '\n',
  );
}

/** An existing Vite app, so init offers the demo instead of the Pages starter. */
async function writeExistingViteApp(
  root: string,
  options: { void?: string; packageManager?: string } = {},
): Promise<void> {
  await mkdir(root, { recursive: true });
  const devDependencies: Record<string, string> = { vite: '^8.0.0' };
  if (options.void !== undefined) {
    devDependencies.void = options.void;
  }
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify(
      {
        name: 'app',
        private: true,
        type: 'module',
        packageManager: options.packageManager,
        devDependencies,
      },
      null,
      2,
    ) + '\n',
  );
}

/** Full init flow with no database, the demo accepted and GitHub Actions declined. */
async function runInitWithDemo(root: string): Promise<void> {
  mockSelect.mockResolvedValueOnce('none');
  mockConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await runInitCommand(root);
}

async function expectVoidDeclared(root: string): Promise<void> {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const voidSpec =
    pkg.devDependencies?.void ?? pkg.dependencies?.void ?? pkg.peerDependencies?.void;
  expect(typeof voidSpec).toBe('string');
  expect(voidSpec.length).toBeGreaterThan(0);
}

const STANDARD_ASTRO_CONFIG =
  "import { defineConfig } from 'astro/config';\n\nexport default defineConfig({});\n";
const ASTRO_ADAPTER = astroCloudflare.name;
/** The oldest Astro that the bundled adapter release runs on. */
const SUPPORTED_ASTRO = /\d+\.\d+\.\d+/.exec(astroCloudflare.peerDependencies.astro)?.[0] ?? '';

/** The config of a new Nuxt app. */
const STANDARD_NUXT_CONFIG = `// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  compatibilityDate: '2025-07-15',
  devtools: { enabled: true }
})
`;
/** The oldest Nuxt that init sets up. */
const SUPPORTED_NUXT = '4.0.0';
/** The config of the manual Nuxt step, for an app with its schema in the default place. */
const NUXT_CONFIG = nuxtConfig('db/schema');

/** The config of a new Analog app. */
const STANDARD_ANALOG_CONFIG = `/// <reference types="vitest" />

import { defineConfig } from 'vite';
import analog from '@analogjs/platform';

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => ({
  resolve: {
    mainFields: ['module'],
  },
  plugins: [
    analog(),
  ],
}));
`;
const ANALOG_PLATFORM = '@analogjs/platform';
/** The oldest Analog that init sets up. */
const SUPPORTED_ANALOG = '2.4.0';
/** The oldest Vite that Void runs on. */
const SUPPORTED_VITE = voidPackageJson.peerDependencies.vite.slice(1);
/** The packages that init adds to an Analog app. */
const ANALOG_DEPENDENCIES = {
  'nitro-cloudflare-dev': '^0.2.2',
  wrangler: `^${wrangler.version}`,
};

/**
 * A framework with the oldest release that init sets up, and the config file of a new app. Its
 * package and the CLI of its build script have its name, unless it names others.
 */
type AppFramework = {
  name: string;
  package?: string;
  cli?: string;
  version: string;
  file: string;
  config: string;
};
const ANALOG: AppFramework = {
  name: 'analog',
  package: ANALOG_PLATFORM,
  cli: 'vite',
  version: SUPPORTED_ANALOG,
  file: 'vite.config.ts',
  config: STANDARD_ANALOG_CONFIG,
};
const ASTRO: AppFramework = {
  name: 'astro',
  version: SUPPORTED_ASTRO,
  file: 'astro.config.mjs',
  config: STANDARD_ASTRO_CONFIG,
};
const NUXT: AppFramework = {
  name: 'nuxt',
  version: SUPPORTED_NUXT,
  file: 'nuxt.config.ts',
  config: STANDARD_NUXT_CONFIG,
};

type FrameworkApp = {
  /** The packages in `node_modules`, as an install leaves them. */
  installed?: Record<string, string>;
  /** The range of the framework that package.json asks for. */
  range?: string;
  devDependencies?: Record<string, string>;
  build?: string;
  /** The scripts next to `build`. */
  scripts?: Record<string, string>;
  /** The content of the config file, or an empty string for an app without one. */
  config?: string;
  /** A further file of the app, which is empty. */
  file?: string;
};

async function writeFrameworkApp(
  root: string,
  framework: AppFramework,
  app: FrameworkApp,
): Promise<void> {
  const dependency = framework.package ?? framework.name;
  const manifest = {
    name: `${framework.name}-app`,
    private: true,
    scripts: { build: app.build ?? `${framework.cli ?? framework.name} build`, ...app.scripts },
    dependencies: { [dependency]: app.range ?? `^${framework.version}` },
    devDependencies: app.devDependencies,
  };
  await writeFile(join(root, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  await Promise.all(
    Object.entries(app.installed ?? { [dependency]: framework.version }).map(
      async ([name, version]) => {
        await mkdir(join(root, 'node_modules', name), { recursive: true });
        await writeFile(
          join(root, 'node_modules', name, 'package.json'),
          JSON.stringify({ version }),
        );
      },
    ),
  );
  if (app.config !== '') {
    await writeFile(join(root, framework.file), app.config ?? framework.config);
  }
  if (app.file) {
    await writeFile(join(root, app.file), '');
  }
}

async function writeExistingAstroProject(root: string): Promise<void> {
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify(
      { name: 'existing-astro-app', private: true, dependencies: { astro: '^5.0.0' } },
      null,
      2,
    ) + '\n',
  );
}

function selectCloudflareDuringInit(accountId?: string): void {
  mockSelect.mockImplementation((options: { message?: string }) => {
    switch (options.message) {
      case 'Choose a database setup for this project:':
        return 'none';
      case 'Where should this project deploy?':
        return 'cloudflare';
      case 'Choose a Cloudflare account:':
        return accountId;
      default:
        return undefined;
    }
  });
}

/** A signed-in Cloudflare session that can reach `accounts`. */
function cloudflareSession(
  accounts: Array<{ id: string; name: string }>,
): Promise<CloudflareCommandResult> {
  return Promise.resolve({
    status: 0,
    stdout: '',
    stderr: '',
    data: { loggedIn: true, accounts, profile: 'default' },
  });
}

const CLOUDFLARE_SIGNED_OUT: CloudflareCommandResult = {
  status: 1,
  stdout: '',
  stderr: 'Cloudflare authentication is required.',
  data: { loggedIn: false },
};
const CLOUDFLARE_DONE: CloudflareCommandResult = { status: 0, stdout: '', stderr: '' };

// Prompts are mocked, so give init a terminal to prompt in. CI stays set, as
// in CI runs, so Git and AGENTS.md setup keep skipping their prompts.
const stdinTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
let previousCI: string | undefined;

function restoreInteractiveTerminal(): void {
  if (previousCI === undefined) {
    delete process.env.CI;
  } else {
    process.env.CI = previousCI;
  }
  if (stdinTtyDescriptor) {
    Object.defineProperty(process.stdin, 'isTTY', stdinTtyDescriptor);
  } else {
    Reflect.deleteProperty(process.stdin, 'isTTY');
  }
}

afterEach(async () => {
  vi.unstubAllEnvs();
  restoreInteractiveTerminal();
  delete process.env.VOID_PLATFORM_REGISTRY_DIR;
  await rm(platformRegistryDirectory, { recursive: true, force: true });
  mockSpawnSync.mockReset();
  mockCloudflareAuth.mockReset();
  mockSelect.mockReset();
  mockConfirm.mockReset();
  mockText.mockReset();
  mockNote.mockReset();
  mockOutro.mockReset();
  mockLogWarn.mockReset();
  mockLogError.mockReset();
  mockLogInfo.mockReset();
  mockLogStep.mockReset();
  mockLogMessage.mockReset();
  mockGetToken.mockReset();
  mockGetApiUrl.mockReset();
  mockRunLogin.mockReset();
  mockSaveToken.mockReset();
  mockListProjects.mockReset();
  mockCreateProject.mockReset();
  mockDiscoverPlatform.mockReset();
});

beforeEach(async () => {
  vi.stubEnv('VOID_PACKAGE_MANAGER', '');
  previousCI = process.env.CI;
  process.env.CI = 'true';
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, get: () => true });
  platformRegistryDirectory = await mkdtemp(join(tmpdir(), 'void-init-platform-registry-'));
  process.env.VOID_PLATFORM_REGISTRY_DIR = platformRegistryDirectory;
  savePlatformConnection({
    accountId: null,
    apiUrl: 'https://api.void.cloud',
    applicationDomain: 'void.app',
    displayName: 'Void Cloud',
    installationId: null,
    kind: 'connected',
    proxyUrl: 'https://proxy.void.cloud',
  });
  mockSelect.mockImplementation((options: { message?: string }) =>
    options.message === 'Where should this project deploy?' ? 'void' : undefined,
  );
  mockSpawnSuccess();
  mockGetToken.mockReturnValue(null);
  mockGetApiUrl.mockReturnValue('https://api.void.cloud');
  mockRunLogin.mockResolvedValue('token_123');
  mockListProjects.mockResolvedValue([]);
  mockCreateProject.mockResolvedValue({ id: 'proj_123', slug: 'my-app' });
  mockDiscoverPlatform.mockResolvedValue({
    apiUrl: 'https://api.void.cloud',
    applicationDomain: 'void.app',
    authenticationProviders: ['github', 'google'],
    capabilities: {
      ai: true,
      customDomains: true,
      email: true,
      githubActions: true,
      githubOAuth: true,
      googleOAuth: true,
      managedBuilds: true,
      sandbox: true,
      securityAudits: true,
    },
    displayName: 'Void Cloud',
    installationId: null,
    platformVersion: '0.10.14',
    proxyUrl: 'https://proxy.void.cloud',
    schemaVersion: 1,
    usageProtocolVersion: 0,
  });
});

describe('Void platform deployment setup', () => {
  it('connects a genuinely new user before attempting platform login', async () => {
    await rm(platformRegistryDirectory, { force: true, recursive: true });
    mockGetApiUrl.mockImplementation(() => {
      throw new Error('No Void platform connected');
    });
    mockText.mockResolvedValue('https://platform.example.test');
    mockDiscoverPlatform.mockResolvedValueOnce({
      apiUrl: 'https://platform.example.test',
      applicationDomain: 'apps.example.test',
      authenticationProviders: ['github'],
      capabilities: {
        ai: true,
        customDomains: true,
        email: false,
        githubActions: false,
        githubOAuth: true,
        googleOAuth: false,
        managedBuilds: false,
        sandbox: false,
        securityAudits: false,
      },
      displayName: 'Company Void',
      installationId: 'company-a1b2c3d4',
      platformVersion: '0.10.14',
      proxyUrl: 'https://proxy.example.test',
      schemaVersion: 1,
      usageProtocolVersion: 0,
    });

    await ensureVoidPlatformConnection('/project');

    expect(mockDiscoverPlatform).toHaveBeenCalledWith('https://platform.example.test');
    const { getActivePlatformConnection } = await import('../../src/cli/platform-registry.ts');
    expect(getActivePlatformConnection()).toMatchObject({
      apiUrl: 'https://platform.example.test',
      applicationDomain: 'apps.example.test',
      proxyUrl: 'https://proxy.example.test',
    });
  });

  it('refuses to scaffold unsupported platform GitHub Actions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-no-github-actions-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'existing-app', private: true }, null, 2) + '\n',
      );
      mockDiscoverPlatform.mockResolvedValueOnce({
        apiUrl: 'https://platform.example.test',
        applicationDomain: 'apps.example.test',
        authenticationProviders: ['github'],
        capabilities: {
          ai: true,
          customDomains: true,
          email: false,
          githubActions: false,
          githubOAuth: true,
          googleOAuth: false,
          managedBuilds: false,
          sandbox: false,
          securityAudits: false,
        },
        displayName: 'Company Void',
        installationId: 'company-a1b2c3d4',
        platformVersion: '0.10.14',
        proxyUrl: 'https://proxy.example.test',
        schemaVersion: 1,
        usageProtocolVersion: 0,
      });

      await expect(runInitCommand(root, { github: true, tsconfig: false })).rejects.toThrow(
        'Company Void does not support GitHub Actions deployments',
      );
      expect(await pathExists(join(root, '.github', 'workflows', 'void-deploy.yml'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('extractPnpmWorkspacePackages', () => {
  it('parses block-style packages list with mixed quoting', () => {
    const yaml = ['packages:', "  - 'packages/*'", '  - "apps/*"', '  - docs', ''].join('\n');
    expect(extractPnpmWorkspacePackages(yaml)).toEqual(['packages/*', 'apps/*', 'docs']);
  });

  it('parses inline flow-style list with a single quoted element', () => {
    expect(extractPnpmWorkspacePackages("packages: ['packages/*']\n")).toEqual(['packages/*']);
  });

  it('parses inline flow-style list with multiple quoted elements', () => {
    expect(extractPnpmWorkspacePackages("packages: ['packages/*', 'apps/*']\n")).toEqual([
      'packages/*',
      'apps/*',
    ]);
  });

  it('parses inline flow-style list with unquoted elements', () => {
    expect(extractPnpmWorkspacePackages('packages: [packages/*]\n')).toEqual(['packages/*']);
  });

  it('parses inline flow-style list with surrounding whitespace', () => {
    expect(extractPnpmWorkspacePackages("packages: [ 'packages/*' ,  'apps/*' ]\n")).toEqual([
      'packages/*',
      'apps/*',
    ]);
  });

  it('parses inline flow-style list mixing quoted and unquoted elements', () => {
    expect(extractPnpmWorkspacePackages('packages: ["packages/*", apps/*]\n')).toEqual([
      'packages/*',
      'apps/*',
    ]);
  });

  it('returns [] when packages key is absent', () => {
    expect(extractPnpmWorkspacePackages('catalog:\n  vite: ^8.0.0\n')).toEqual([]);
  });

  it('preserves `#` inside a double-quoted workspace pattern', () => {
    const yaml = ['packages:', '  - "path #hash/*"', ''].join('\n');
    expect(extractPnpmWorkspacePackages(yaml)).toEqual(['path #hash/*']);
  });

  it('preserves `#` inside a single-quoted workspace pattern', () => {
    const yaml = ['packages:', "  - 'apps/#one/*'", ''].join('\n');
    expect(extractPnpmWorkspacePackages(yaml)).toEqual(['apps/#one/*']);
  });

  it('strips a trailing comment from a quoted pattern without touching the value', () => {
    const yaml = ['packages:', '  - "apps/*" # top-level apps', '  - docs', ''].join('\n');
    expect(extractPnpmWorkspacePackages(yaml)).toEqual(['apps/*', 'docs']);
  });

  it('preserves `#` inside a quoted flow-style pattern', () => {
    expect(extractPnpmWorkspacePackages('packages: ["a/#b/*", "c/*"]\n')).toEqual([
      'a/#b/*',
      'c/*',
    ]);
  });
});

describe('isVoidResolvableFrom', () => {
  function probeCalls(kind: 'cjs' | 'esm'): number {
    const argv =
      kind === 'cjs'
        ? ['-e', "require.resolve('void')"]
        : ['--input-type=module', '-e', "import.meta.resolve('void')"];
    return mockSpawnSync.mock.calls.filter((call) => {
      const args: unknown = call[1];
      return Array.isArray(args) && argv.every((arg, index) => args[index] === arg);
    }).length;
  }

  it('returns true when a PnP runtime sits at an ancestor directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-pnp-'));
    try {
      const subApp = join(root, 'packages', 'app');
      await mkdir(subApp, { recursive: true });
      await writeFile(join(root, '.pnp.cjs'), '// pnp stub\n');
      await mkdir(join(root, '.yarn'), { recursive: true });
      await writeFile(join(root, '.yarn', 'install-state.gz'), '');
      expect(isVoidResolvableFrom(subApp)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Before `yarn install`, a committed `.pnp.cjs` points at archives that are not fetched yet.
  it('returns false when .pnp.cjs exists but .yarn/install-state.gz is missing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-pnp-fresh-'));
    try {
      await writeFile(join(root, '.pnp.cjs'), '// pnp stub\n');
      expect(isVoidResolvableFrom(root)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Zero-install repos commit `.yarn/cache` and often have no install-state.gz.
  it('returns true when .pnp.cjs exists with a populated .yarn/cache (zero-install)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-pnp-zero-'));
    try {
      await writeFile(join(root, '.pnp.cjs'), '// pnp stub\n');
      await mkdir(join(root, '.yarn', 'cache'), { recursive: true });
      await writeFile(join(root, '.yarn', 'cache', 'pkg-npm-1.0.0-abcd.zip'), '');
      expect(isVoidResolvableFrom(root)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns false when .pnp.cjs exists but .yarn/cache is empty and install-state.gz is missing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-pnp-empty-cache-'));
    try {
      await writeFile(join(root, '.pnp.cjs'), '// pnp stub\n');
      await mkdir(join(root, '.yarn', 'cache'), { recursive: true });
      expect(isVoidResolvableFrom(root)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns false when .yarn/install-state.gz is at a DIFFERENT ancestor than .pnp.cjs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-pnp-mismatch-'));
    try {
      const subApp = join(root, 'app');
      await mkdir(subApp, { recursive: true });
      await writeFile(join(subApp, '.pnp.cjs'), '// pnp stub\n');
      await mkdir(join(root, '.yarn'), { recursive: true });
      await writeFile(join(root, '.yarn', 'install-state.gz'), '');
      expect(isVoidResolvableFrom(subApp)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns false for a bare directory with no node_modules and no PnP runtime', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-bare-'));
    try {
      expect(isVoidResolvableFrom(root)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns true when `node_modules/void/package.json` exists at `start` (unchanged legacy shape)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-nm-'));
    try {
      writeInstalledVoid(root);
      expect(isVoidResolvableFrom(root)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns true when `node_modules/void/package.json` exists at an ancestor (hoisted monorepo shape)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-hoist-'));
    try {
      writeInstalledVoid(root);
      const subApp = join(root, 'packages', 'app');
      await mkdir(subApp, { recursive: true });
      expect(isVoidResolvableFrom(subApp)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Installed PnP data can be stale (for example after `void` was removed on another branch).
  it('returns false when the PnP probe for `require.resolve("void")` fails (stale .pnp.cjs)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-pnp-stale-'));
    try {
      await writeFile(join(root, '.pnp.cjs'), '// pnp stub\n');
      await mkdir(join(root, '.yarn'), { recursive: true });
      await writeFile(join(root, '.yarn', 'install-state.gz'), '');
      mockSpawnSync.mockReturnValueOnce({ status: 1, stdout: '', stderr: '' });

      expect(isVoidResolvableFrom(root)).toBe(false);
      expect(probeCalls('cjs')).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns true when the PnP probe for `require.resolve("void")` succeeds', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-pnp-ok-'));
    try {
      await writeFile(join(root, '.pnp.cjs'), '// pnp stub\n');
      await mkdir(join(root, '.yarn'), { recursive: true });
      await writeFile(join(root, '.yarn', 'install-state.gz'), '');
      mockSpawnSync.mockReturnValueOnce({ status: 0, stdout: '', stderr: '' });

      expect(isVoidResolvableFrom(root)).toBe(true);
      expect(probeCalls('cjs')).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // A loader-only runtime gets no `--require`, so a CJS probe cannot see it.
  it('uses an ESM probe when only `.pnp.loader.mjs` is present (loader-only PnP)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-pnp-loader-only-'));
    try {
      await writeFile(join(root, '.pnp.loader.mjs'), '// pnp loader\n');
      await mkdir(join(root, '.yarn'), { recursive: true });
      await writeFile(join(root, '.yarn', 'install-state.gz'), '');
      mockSpawnSync.mockReturnValueOnce({ status: 0, stdout: '', stderr: '' });

      expect(isVoidResolvableFrom(root)).toBe(true);
      expect(probeCalls('esm')).toBe(1);
      expect(probeCalls('cjs')).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns false when the loader-only ESM probe fails (stale `.pnp.loader.mjs`)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-pnp-loader-stale-'));
    try {
      await writeFile(join(root, '.pnp.loader.mjs'), '// pnp loader\n');
      await mkdir(join(root, '.yarn'), { recursive: true });
      await writeFile(join(root, '.yarn', 'install-state.gz'), '');
      mockSpawnSync.mockReturnValueOnce({ status: 1, stdout: '', stderr: '' });

      expect(isVoidResolvableFrom(root)).toBe(false);
      expect(probeCalls('esm')).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('still uses the CJS probe when both `.pnp.cjs` and `.pnp.loader.mjs` are present', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-pnp-both-'));
    try {
      await writeFile(join(root, '.pnp.cjs'), '// pnp stub\n');
      await writeFile(join(root, '.pnp.loader.mjs'), '// pnp loader\n');
      await mkdir(join(root, '.yarn'), { recursive: true });
      await writeFile(join(root, '.yarn', 'install-state.gz'), '');
      mockSpawnSync.mockReturnValueOnce({ status: 0, stdout: '', stderr: '' });

      expect(isVoidResolvableFrom(root)).toBe(true);
      expect(probeCalls('cjs')).toBe(1);
      expect(probeCalls('esm')).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not spawn the PnP probe when node_modules/void exists at start (even with PnP markers)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-pnp-nm-'));
    try {
      writeInstalledVoid(root);
      await writeFile(join(root, '.pnp.cjs'), '// pnp stub\n');
      await mkdir(join(root, '.yarn'), { recursive: true });
      await writeFile(join(root, '.yarn', 'install-state.gz'), '');

      const probesBefore = probeCalls('cjs');
      expect(isVoidResolvableFrom(root)).toBe(true);
      expect(probeCalls('cjs')).toBe(probesBefore);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // A nested project with its own lockfile must not inherit an outer PnP graph.
  it('does not walk past a leaf-managed lockfile into an ancestor Yarn PnP monorepo', async () => {
    const outer = await mkdtemp(join(tmpdir(), 'void-init-pnp-leaf-lock-'));
    try {
      await writeFile(join(outer, '.pnp.cjs'), '// pnp stub\n');
      await mkdir(join(outer, '.yarn'), { recursive: true });
      await writeFile(join(outer, '.yarn', 'install-state.gz'), '');
      const leaf = join(outer, 'scratch', 'my-app');
      await mkdir(leaf, { recursive: true });
      await writeFile(join(leaf, 'package.json'), '{"name":"my-app"}\n');
      await writeFile(join(leaf, 'package-lock.json'), '{}\n');

      const probesBefore = mockSpawnSync.mock.calls.length;
      expect(isVoidResolvableFrom(leaf)).toBe(false);
      expect(mockSpawnSync.mock.calls.length).toBe(probesBefore);
    } finally {
      await rm(outer, { recursive: true, force: true });
    }
  });

  // Yarn workspace members may carry their own Corepack pin and still use the root `.pnp.cjs`.
  it('still walks to an ancestor `.pnp.cjs` when a subpackage has only a `packageManager` pin (no lockfile)', async () => {
    const outer = await mkdtemp(join(tmpdir(), 'void-init-pnp-pkgmgr-ws-'));
    try {
      await writeFile(join(outer, '.pnp.cjs'), '// pnp stub\n');
      await mkdir(join(outer, '.yarn'), { recursive: true });
      await writeFile(join(outer, '.yarn', 'install-state.gz'), '');
      const sub = join(outer, 'packages', 'app');
      await mkdir(sub, { recursive: true });
      await writeFile(
        join(sub, 'package.json'),
        JSON.stringify({ name: 'app', packageManager: 'yarn@4.5.3' }, null, 2) + '\n',
      );
      mockSpawnSync.mockReturnValueOnce({ status: 0, stdout: '', stderr: '' });

      expect(isVoidResolvableFrom(sub)).toBe(true);
      expect(probeCalls('cjs')).toBe(1);
    } finally {
      await rm(outer, { recursive: true, force: true });
    }
  });
});

// An outer `.pnp.cjs` in NODE_OPTIONS would resolve a leaf project's deps through the wrong graph.
describe('buildDrizzleKitSpawnEnv leaf-managed gate', () => {
  it('does not inject NODE_OPTIONS for a leaf project with a local lockfile inside a Yarn PnP monorepo', async () => {
    const outer = await mkdtemp(join(tmpdir(), 'void-init-env-leaf-lock-'));
    const savedNodeOptions = process.env.NODE_OPTIONS;
    delete process.env.NODE_OPTIONS;
    try {
      await writeFile(join(outer, '.pnp.cjs'), '// pnp stub\n');
      await mkdir(join(outer, '.yarn'), { recursive: true });
      await writeFile(join(outer, '.yarn', 'install-state.gz'), '');
      const leaf = join(outer, 'scratch', 'my-app');
      await mkdir(leaf, { recursive: true });
      await writeFile(join(leaf, 'package.json'), '{"name":"my-app"}\n');
      await writeFile(join(leaf, 'package-lock.json'), '{}\n');

      const env = buildDrizzleKitSpawnEnv(leaf);
      expect(env.NODE_OPTIONS).toBeUndefined();
    } finally {
      if (savedNodeOptions === undefined) {
        delete process.env.NODE_OPTIONS;
      } else {
        process.env.NODE_OPTIONS = savedNodeOptions;
      }
      await rm(outer, { recursive: true, force: true });
    }
  });

  it('still injects NODE_OPTIONS for a workspace subpackage that only has a `packageManager` pin', async () => {
    const outer = await mkdtemp(join(tmpdir(), 'void-init-env-pkgmgr-ws-'));
    const savedNodeOptions = process.env.NODE_OPTIONS;
    delete process.env.NODE_OPTIONS;
    try {
      await writeFile(join(outer, '.pnp.cjs'), '// pnp stub\n');
      await mkdir(join(outer, '.yarn'), { recursive: true });
      await writeFile(join(outer, '.yarn', 'install-state.gz'), '');
      const sub = join(outer, 'packages', 'app');
      await mkdir(sub, { recursive: true });
      await writeFile(
        join(sub, 'package.json'),
        JSON.stringify({ name: 'app', packageManager: 'yarn@4.5.3' }, null, 2) + '\n',
      );

      const env = buildDrizzleKitSpawnEnv(sub);
      expect(env.NODE_OPTIONS).toBeDefined();
      expect(env.NODE_OPTIONS).toContain(JSON.stringify(toSlash(join(outer, '.pnp.cjs'))));
    } finally {
      if (savedNodeOptions === undefined) {
        delete process.env.NODE_OPTIONS;
      } else {
        process.env.NODE_OPTIONS = savedNodeOptions;
      }
      await rm(outer, { recursive: true, force: true });
    }
  });

  it('still injects NODE_OPTIONS when local PnP files exist alongside a lockfile (local PnP precedence)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-env-local-pnp-'));
    const savedNodeOptions = process.env.NODE_OPTIONS;
    delete process.env.NODE_OPTIONS;
    try {
      await writeFile(join(root, '.pnp.cjs'), '// pnp stub\n');
      await writeFile(join(root, 'yarn.lock'), '# yarn lockfile v1\n');
      await mkdir(join(root, '.yarn'), { recursive: true });
      await writeFile(join(root, '.yarn', 'install-state.gz'), '');

      const env = buildDrizzleKitSpawnEnv(root);
      expect(env.NODE_OPTIONS).toBeDefined();
      expect(env.NODE_OPTIONS).toContain('--require');
      expect(env.NODE_OPTIONS).toContain(JSON.stringify(toSlash(join(root, '.pnp.cjs'))));
    } finally {
      if (savedNodeOptions === undefined) {
        delete process.env.NODE_OPTIONS;
      } else {
        process.env.NODE_OPTIONS = savedNodeOptions;
      }
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('isScaffoldableEmptyProject', () => {
  it('returns true for an empty directory', async () => {
    await withTempDir((root) => {
      expect(isScaffoldableEmptyProject(root)).toBe(true);
    });
  });

  it('returns true for npm install -D void shape', async () => {
    await withTempDir(async (root) => {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            name: 'my-app',
            devDependencies: {
              void: '^0.0.1',
            },
          },
          null,
          2,
        ) + '\n',
      );
      await writeFile(join(root, 'package-lock.json'), '{}\n');

      expect(isScaffoldableEmptyProject(root)).toBe(true);
    });
  });

  it('returns true for pnpm add -D void shape with generated pnpm-workspace.yaml', async () => {
    await withTempDir(async (root) => {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            devDependencies: {
              void: '^0.8.9',
            },
          },
          null,
          2,
        ) + '\n',
      );
      await writeFile(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
      await writeFile(
        join(root, 'pnpm-workspace.yaml'),
        [
          'allowBuilds:',
          '  better-sqlite3: set this to true or false',
          '  esbuild: set this to true or false',
          '  sharp: set this to true or false',
          '  workerd: set this to true or false',
          'minimumReleaseAgeExclude:',
          '  - void@0.8.9',
          '',
        ].join('\n'),
      );
      await mkdir(join(root, 'node_modules', 'void'), { recursive: true });
      await writeFile(join(root, 'node_modules', 'void', 'package.json'), '{"name":"void"}\n');

      expect(isScaffoldableEmptyProject(root)).toBe(true);
    });
  });

  it('returns true when only void and a single Pages adapter are installed', async () => {
    await withTempDir(async (root) => {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            name: 'my-app',
            devDependencies: {
              void: '^0.2.3',
              '@void/react': '^0.2.3',
            },
          },
          null,
          2,
        ) + '\n',
      );
      await writeFile(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");

      expect(isScaffoldableEmptyProject(root)).toBe(true);
    });
  });

  it('returns false when pnpm-workspace.yaml declares workspace packages', async () => {
    await withTempDir(async (root) => {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            devDependencies: {
              void: '^0.8.9',
            },
          },
          null,
          2,
        ) + '\n',
      );
      await writeFile(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
      await writeFile(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");

      expect(isScaffoldableEmptyProject(root)).toBe(false);
    });
  });

  it('returns true for a deleted starter that only has manifest and generated state left', async () => {
    await withTempDir(async (root) => {
      await mkdir(join(root, '.void'), { recursive: true });
      await mkdir(join(root, '.wrangler'), { recursive: true });
      await writeFile(join(root, 'tsconfig.json'), JSON.stringify({}) + '\n');
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            name: 'deleted-starter',
            private: true,
            type: 'module',
            scripts: {
              dev: 'vp dev',
              build: 'vp build',
              preview: 'vp preview',
              check: 'vp check',
              lint: 'vp lint',
              format: 'vp fmt',
              postinstall: 'void prepare',
            },
            dependencies: {
              hono: '^4.11.9',
              svelte: '^5.53.9',
            },
            devDependencies: {
              void: '^0.2.3',
              '@void/svelte': '^0.2.3',
              vite: '^8.0.10',
              'vite-plus': '^0.1.21',
              '@cloudflare/oxlint-config': '^0.2.0',
              typescript: '^7.0.2',
            },
          },
          null,
          2,
        ) + '\n',
      );

      expect(isScaffoldableEmptyProject(root)).toBe(true);
    });
  });

  it('replaces plain Vite starter scripts with Vite+ commands', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            name: 'stale-vite-starter',
            scripts: {
              dev: 'vite',
              build: 'vite build',
              preview: 'vite preview',
            },
          },
          null,
          2,
        ) + '\n',
      );
      mockSelect.mockResolvedValueOnce('svelte').mockResolvedValueOnce('static');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(pkg.scripts).toMatchObject({
        dev: 'vp dev',
        build: 'vp build',
        preview: 'vp preview',
        check: 'vp check',
        lint: 'vp lint',
        format: 'vp fmt',
      });
      expect(pkg.devDependencies['vite-plus']).toBe(
        SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES['vite-plus'],
      );
      expect(pkg.devDependencies['@cloudflare/oxlint-config']).toBe('^0.3.0');
      expect(await readFile(join(root, 'svelte.config.mjs'), 'utf8')).toBe('export default {};\n');
      const viteConfig = await readFile(join(root, 'vite.config.ts'), 'utf8');
      expect(viteConfig).toContain('from "vite-plus"');
      expect(viteConfig).toContain('from "@cloudflare/oxlint-config/vite-plus"');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('re-scaffolds a Svelte workspace starter when its generated config remains', async () => {
    await withTempDirAsync(async (workspace) => {
      await writeFile(join(workspace, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
      const root = join(workspace, 'apps', 'site');
      await mkdir(root, { recursive: true });
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'site', type: 'commonjs' }),
      );
      const args = parseInitArgs([
        '--framework',
        'svelte',
        '--starter',
        'static',
        '--deploy',
        'none',
      ]);
      await runInitCommand(root, args);

      await Promise.all(
        ['pages', 'public', 'vite.config.mts', 'void.config.ts', '.void-wrangler.jsonc'].map(
          async (entry) => {
            await rm(join(root, entry), { recursive: true, force: true });
          },
        ),
      );
      expect(isScaffoldableEmptyProject(root)).toBe(true);
      await runInitCommand(root, args);

      expect(await pathExists(join(root, 'pages', 'index.svelte'))).toBe(true);
      expect(await readFile(join(root, 'vite.config.mts'), 'utf8')).toContain(
        '@void/svelte/plugin',
      );
    });
  });

  it('returns false when the Svelte config has user content', async () => {
    await withTempDir(async (root) => {
      await writeFile(
        join(root, 'svelte.config.mjs'),
        'export default { compilerOptions: { dev: true } };\n',
      );

      expect(isScaffoldableEmptyProject(root)).toBe(false);
    });
  });

  it('returns false when app files already exist', async () => {
    await withTempDir(async (root) => {
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(join(root, 'src', 'main.ts'), "console.log('x');\n");
      expect(isScaffoldableEmptyProject(root)).toBe(false);
    });
  });

  it('returns false when package has non-starter dependencies', async () => {
    await withTempDir(async (root) => {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            name: 'my-app',
            devDependencies: {
              void: '^0.0.1',
              express: '^4.18.0',
            },
          },
          null,
          2,
        ) + '\n',
      );

      expect(isScaffoldableEmptyProject(root)).toBe(false);
    });
  });

  it('scaffolds a React Pages starter with D1 in an empty directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      mockSelect.mockResolvedValueOnce('react').mockResolvedValueOnce('sqlite');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(pkg.dependencies.react).toBeDefined();
      expect(pkg.dependencies['react-dom']).toBeDefined();
      expect(pkg.dependencies.hono).toBeDefined();
      expect(pkg.devDependencies.vite).toBe(SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES.vite);
      expect(pkg.devDependencies['vite-plus']).toBe(
        SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES['vite-plus'],
      );
      expect(pkg.devDependencies.void).toBeDefined();
      expect(pkg.devDependencies.typescript).toBeDefined();
      expect(pkg.devDependencies['@void/react']).toBeDefined();
      expect(pkg.devDependencies['@types/react']).toBeDefined();
      expect(pkg.devDependencies['@types/react-dom']).toBeDefined();
      expect(pkg.devDependencies['oxc-transform-react']).toBeDefined();
      expect(pkg.devDependencies['@cloudflare/oxlint-config']).toBe('^0.3.0');
      expect(pkg.scripts.dev).toBe('vp dev');
      expect(pkg.scripts.build).toBe('vp build');
      expect(pkg.scripts.preview).toBe('vp preview');
      expect(pkg.scripts.check).toBe('vp check');
      expect(pkg.scripts.lint).toBe('vp lint');
      expect(pkg.scripts.format).toBe('vp fmt');
      expect(pkg.scripts.postinstall).toBe('void prepare');

      const reactViteConfig = await readFile(join(root, 'vite.config.ts'), 'utf8');
      expect(reactViteConfig).toContain('from "vite-plus"');
      expect(reactViteConfig).toContain('from "@cloudflare/oxlint-config/vite-plus"');
      expect(reactViteConfig).toContain('extends: [cloudflare, voidLint]');
      expect(reactViteConfig).toContain('env: cloudflare.env');
      expect(reactViteConfig).toContain('...cloudflare.ignorePatterns');
      expect(reactViteConfig).toContain('"**/.void/**"');
      expect(reactViteConfig).toContain('from "@void/react/plugin"');
      expect(reactViteConfig).toContain('voidReact({ react: { compiler: true } })');
      const page = await readFile(join(root, 'pages', 'index.tsx'), 'utf8');
      expect(page).toContain('Welcome to Void');
      expect(page).toContain('The list below is loaded from your database in');
      expect(page).toContain('href="/api/hello"');
      expect(page).toContain('void db seed');
      expect(page).not.toContain('no database or server code yet');
      expect(page).not.toContain('Void +');
      expect(page).toContain('src="/react.svg"');
      expect(page).toContain('import "./style.css"');
      expect(page).toContain('messages.map');
      expect(page).toContain('useForm');
      expect(page).toContain('<Form form={form}');
      expect(page).toContain('No messages yet.');
      expect(await readFile(join(root, 'pages', 'style.css'), 'utf8')).toContain(
        'prefers-color-scheme: dark',
      );
      expect(await readFile(join(root, 'pages', 'vite-env.d.ts'), 'utf8')).toContain(
        'reference types="vite/client"',
      );
      expect(await readFile(join(root, 'public', 'void.svg'), 'utf8')).toContain('<svg');
      expect(await readFile(join(root, 'public', 'react.svg'), 'utf8')).toContain('<svg');
      expect(await readFile(join(root, 'public', 'stack.svg'), 'utf8')).toContain('<svg');
      expect(page).toContain('src="/stack.svg"');
      expect(await readFile(join(root, 'public', 'icons.svg'), 'utf8')).toContain(
        'id="documentation-icon"',
      );
      expect(await readFile(join(root, 'pages', 'index.server.ts'), 'utf8')).toContain(
        'import { messages } from "@schema";',
      );
      expect(await readFile(join(root, 'routes', 'api', 'hello.ts'), 'utf8')).toContain(
        'export const GET = defineHandler',
      );
      expect(await readFile(join(root, 'db', 'schema.ts'), 'utf8')).toContain(
        'from "void/schema-d1"',
      );
      expect(await readFile(join(root, 'db', 'seed.ts'), 'utf8')).toContain('defineSeed');
      expect(await listMigrationSqlFiles(root)).toEqual(['0000_generated.sql']);
      expect(
        await readFile(join(root, 'db', 'migrations', '0000_generated.sql'), 'utf8'),
      ).toContain('CREATE TABLE');
      expect(
        await readFile(join(root, 'db', 'migrations', 'meta', '_journal.json'), 'utf8'),
      ).toContain('"entries"');

      await expect(readFile(join(root, 'routes', 'api', 'hello.get.ts'), 'utf8')).rejects.toThrow(
        /ENOENT/,
      );
      await expect(readFile(join(root, 'index.html'), 'utf8')).rejects.toThrow(/ENOENT/);
      await expect(readFile(join(root, 'src', 'main.ts'), 'utf8')).rejects.toThrow(/ENOENT/);
      expect(readConfig(root)).toEqual({
        routing: { typedRoutes: true },
        worker: {
          compatibility_date: LATEST_KNOWN_COMPAT_DATE,
        },
      });
      await expect(
        readFile(join(root, 'db', 'migrations', '0000_initial.sql'), 'utf8'),
      ).rejects.toThrow(/ENOENT/);

      const tsconfig = JSON.parse(await readFile(join(root, 'tsconfig.json'), 'utf8'));
      expect(tsconfig.compilerOptions.jsx).toBe('react-jsx');
      expect(tsconfig.include).toContain('pages');
      expect(tsconfig.include).toContain('workflows');
      expect(tsconfig.include).toContain('db');

      expect(mockLogInfo).toHaveBeenCalledWith('Empty project detected. Creating a Pages starter.');
      // The starter has its own pages.
      expect(mockLogInfo).not.toHaveBeenCalledWith(expect.stringContaining('skipping demo'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('scaffolds a Vue Pages starter with PostgreSQL config', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      mockSelect.mockResolvedValueOnce('vue').mockResolvedValueOnce('postgresql');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(pkg.dependencies.vue).toBeDefined();
      expect(pkg.devDependencies['@void/vue']).toBeDefined();
      expect(pkg.devDependencies.typescript).toBe('^6.0.3');
      expect(pkg.devDependencies.void).toBeDefined();

      expect(readConfig(root)).toEqual({
        routing: { typedRoutes: true },
        database: 'pg',
        worker: {
          compatibility_date: LATEST_KNOWN_COMPAT_DATE,
        },
      });

      const vueViteConfig = await readFile(join(root, 'vite.config.ts'), 'utf8');
      expect(vueViteConfig).toContain('from "@void/vue/plugin"');
      expect(vueViteConfig).toContain('voidVue()');
      const page = await readFile(join(root, 'pages', 'index.vue'), 'utf8');
      expect(page).toContain('Welcome to Void');
      expect(page).not.toContain('Void +');
      expect(page).toContain('src="/vue.svg"');
      expect(page).toContain('v-for="message in messages"');
      expect(page).toContain('<Form :form="form"');
      expect(await readFile(join(root, 'db', 'schema.ts'), 'utf8')).toContain(
        'from "void/schema-pg"',
      );
      expect(await readFile(join(root, 'db', 'seed.ts'), 'utf8')).toContain('defineSeed');
      expect(await listMigrationSqlFiles(root)).toEqual(['0000_generated.sql']);
      expect(
        await readFile(join(root, 'db', 'migrations', '0000_generated.sql'), 'utf8'),
      ).toContain('CREATE TABLE "messages"');
      expect(summaryMessages('✓')).toEqual([
        'Created a Vue Pages starter with PostgreSQL',
        INSTALLED,
        'Generated the initial database migration',
      ]);
      expect(summaryMessages('→')).toEqual([
        'Add DATABASE_URL to .env before running `vp dev` (Void uses it for local PostgreSQL development)',
      ]);

      const frameworkPrompt = mockSelect.mock.calls[0]?.[0];
      expect(frameworkPrompt.message).toBe('Choose a Pages framework to scaffold:');
      expect(frameworkPrompt.options).toEqual([
        {
          value: 'react',
          label: 'React',
          hint: 'TSX Pages starter with the React adapter.',
        },
        {
          value: 'vue',
          label: 'Vue',
          hint: 'Vue SFC Pages starter with the Vue adapter.',
        },
        {
          value: 'svelte',
          label: 'Svelte',
          hint: 'Svelte 5 Pages starter with the Svelte adapter.',
        },
        {
          value: 'solid',
          label: 'Solid',
          hint: 'Fine-grained TSX Pages starter with the Solid adapter.',
        },
      ]);

      const starterPrompt = mockSelect.mock.calls[1]?.[0];
      expect(starterPrompt.message).toBe('Choose a Pages starter:');
      expect(starterPrompt.options).toEqual([
        {
          value: 'sqlite',
          label: 'D1 (SQLite)',
          hint: 'Recommended starter. Scaffolds a DB-backed page, schema, generated migration, seed file, and API route.',
        },
        {
          value: 'postgresql',
          label: 'PostgreSQL',
          hint: 'Scaffolds the same starter with PostgreSQL, a generated migration, a seed file, and writes database: "pg" to void.config.ts.',
        },
        {
          value: 'mysql',
          label: 'MySQL',
          hint: 'Scaffolds the same starter with MySQL, a generated migration, a seed file, and writes MySQL settings to void.config.ts.',
        },
        {
          value: 'static',
          label: 'Static Pages',
          hint: 'No database or server starter files yet. Good for content sites; add Void features later.',
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('opts a newly scaffolded MySQL starter into DATETIME auth columns without enabling auth', async () => {
    await withTempDirAsync(async (root) => {
      await runInitCommand(
        root,
        parseInitArgs([
          '--framework',
          'react',
          '--starter',
          'mysql',
          '--deploy',
          'none',
          '--no-git',
          '--no-install',
        ]),
      );
      const config = readConfig(root);
      expect(config.database).toEqual({ dialect: 'mysql', authDateType: 'datetime' });
      expect(config.auth).toBeUndefined();
    });
  });

  it('scaffolds a static Pages starter without database files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      mockSelect.mockResolvedValueOnce('react').mockResolvedValueOnce('static');
      mockConfirm.mockResolvedValueOnce(false);

      await runInitCommand(root);

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(pkg.dependencies.react).toBeDefined();
      expect(pkg.dependencies['react-dom']).toBeDefined();
      expect(pkg.dependencies.hono).toBeDefined();
      expect(pkg.devDependencies.void).toBeDefined();
      expect(pkg.devDependencies['@void/react']).toBeDefined();
      expect(pkg.devDependencies['vite-plus']).toBe(
        SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES['vite-plus'],
      );
      expect(pkg.devDependencies.vite).toBe(SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES.vite);
      expect(pkg.packageManager).toBeUndefined();
      expect(pkg.engines).toEqual({ node: NODE_ENGINES });
      expect(pkg.devEngines).toEqual({ packageManager: { name: 'pnpm', onFail: 'download' } });
      await expectPnpmAllowBuilds(root);
      expect(detectProjectState(root).packageManager).toBe('pnpm');
      expect(installCalls()[0][0]).toBe('vp');
      expect(pkg.scripts.dev).toBe('vp dev');

      const page = await readFile(join(root, 'pages', 'index.tsx'), 'utf8');
      expect(page).toContain('Welcome to Void');
      expect(page).toContain(
        'This starter is running in Pages mode with no database or server code yet.',
      );
      expect(page).toContain('you want to grow into full-stack features.');
      expect(page).not.toContain('href="/api/hello"');
      expect(page).not.toContain('useForm');
      expect(page).not.toContain('<Form');

      await expect(readFile(join(root, 'pages', 'index.server.ts'), 'utf8')).rejects.toThrow();
      await expect(readFile(join(root, 'routes', 'api', 'hello.ts'), 'utf8')).rejects.toThrow();
      await expect(readFile(join(root, 'db', 'schema.ts'), 'utf8')).rejects.toThrow();
      await expect(readFile(join(root, 'db', 'seed.ts'), 'utf8')).rejects.toThrow();
      await expect(
        readFile(join(root, 'db', 'migrations', '0000_generated.sql'), 'utf8'),
      ).rejects.toThrow();
      expect(readConfig(root)).toEqual({
        routing: { typedRoutes: true },
        worker: {
          compatibility_date: LATEST_KNOWN_COMPAT_DATE,
        },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['object with an explicit failure policy', { name: 'npm', version: '11.20.0', onFail: 'warn' }],
    ['object with the default failure policy', { name: 'npm', version: '11.20.0' }],
    [
      'array',
      [
        { name: 'npm', version: '11.20.0', onFail: 'warn' },
        { name: 'npm', version: '12.2.3', onFail: 'error' },
      ],
    ],
  ] as const)('preserves the existing devEngines package manager $0', async (_, packageManager) => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-pinned-npm-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ private: true, devEngines: { packageManager } }),
      );
      await runInitCommand(
        root,
        parseInitArgs(['--framework', 'react', '--starter', 'static', '--deploy', 'none']),
      );

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(pkg.devEngines.packageManager).toEqual(packageManager);
      expect(installCalls()[0][0]).toBe('vp');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('writes the Node.js range next to a selection of another runtime', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-node-version-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ devEngines: { runtime: [{ name: 'bun', version: '^1.4.0' }] } }),
      );
      await runInitCommand(
        root,
        parseInitArgs(['--framework', 'react', '--starter', 'static', '--deploy', 'none']),
      );

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(pkg.engines).toEqual({ node: NODE_ENGINES });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Vite+ uses the nearest folder that selects a version, so a new range in the app would replace it.
  it.each([
    ['app/package.json', JSON.stringify({ engines: { node: '>=26.12.0' } }), { node: '>=26.12.0' }],
    ['app/.node-version', '24.22.1\n', undefined],
    ['app/.nvmrc', '24.22.1\n', undefined],
    ['.node-version', '24.22.1\n', undefined],
    [
      'package.json',
      JSON.stringify({ devEngines: { runtime: { name: 'node', version: '24.22.1' } } }),
      undefined,
    ],
    [
      'package.json',
      JSON.stringify({ devEngines: { runtime: [{ name: 'node', version: '24.22.1' }] } }),
      undefined,
    ],
  ])('keeps the Node.js version that %s selects', async (file, content, engines) => {
    const repository = await mkdtemp(join(tmpdir(), 'void-init-node-version-'));
    const root = join(repository, 'app');
    try {
      await mkdir(root);
      await writeFile(join(repository, file), content);
      await runInitCommand(
        root,
        parseInitArgs(['--framework', 'react', '--starter', 'static', '--deploy', 'none']),
      );

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(pkg.engines).toEqual(engines);
      expect(pkg.devEngines.packageManager).toBeDefined();
    } finally {
      await rm(repository, { recursive: true, force: true });
    }
  });

  it.each(['npm@11.20.0', 'pnpm@10.34.4', 'yarn@4.5.3', 'bun@1.1.42'])(
    'preserves %s when scaffolding with Vite+',
    async (packageManager) => {
      const root = await mkdtemp(join(tmpdir(), 'void-init-'));
      try {
        await writeFile(
          join(root, 'package.json'),
          JSON.stringify({ private: true, packageManager }),
        );
        mockSelect.mockResolvedValueOnce('react').mockResolvedValueOnce('static');
        mockConfirm.mockResolvedValueOnce(false);

        await runInitCommand(root);

        expect(JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).packageManager).toBe(
          packageManager,
        );
        expect(detectProjectState(root).packageManager).toBe(packageManager.split('@')[0]);
        expect(await pathExists(join(root, 'pnpm-workspace.yaml'))).toBe(
          packageManager.startsWith('pnpm@'),
        );
        expect(installCalls()[0][0]).toBe('vp');
        const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
        expect(pkg.devDependencies.vite).toBe(SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES.vite);
        expect(pkg.devEngines.packageManager).toEqual({
          name: packageManager.split('@')[0],
          onFail: 'download',
        });
        if (packageManager.startsWith('npm@')) {
          expect(pkg.overrides.vite).toBe('$vite');
        } else if (packageManager.startsWith('bun@')) {
          expect(pkg.overrides.vite).toBe(SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES.vite);
        } else if (packageManager.startsWith('yarn@')) {
          expect(pkg.resolutions.vite).toBe(SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES.vite);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(['npm', 'pnpm', 'yarn', 'bun'])(
    'preserves an existing Vite+ pairing and overrides with %s',
    async (manager) => {
      const root = await mkdtemp(join(tmpdir(), 'void-init-existing-vp-'));
      const core = 'npm:@voidzero-dev/vite-plus-core@8.4.1000';
      const policy = { vite: core, vitest: '5.2.0', unrelated: '^2.0.0' };
      try {
        await writeFile(
          join(root, 'package.json'),
          JSON.stringify({
            packageManager: manager + '@1.0.0',
            devDependencies: { 'vite-plus': '1.8.0', vite: core, '@void/react': '^1.10.0' },
            ...(manager === 'yarn' ? { resolutions: policy } : { overrides: policy }),
          }),
        );
        if (manager === 'pnpm') {
          await writeFile(
            join(root, 'pnpm-workspace.yaml'),
            '# User toolchain\noverrides: { "vite@*": "' + core + '", "vitest@*": "5.2.0" }\n',
          );
        }
        mockSelect.mockResolvedValueOnce('static');
        mockConfirm.mockResolvedValueOnce(false);
        await runInitCommand(root);
        expect(await pathExists(join(root, 'pages/index.tsx'))).toBe(true);
        const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
        expect(pkg.devDependencies).toMatchObject({ 'vite-plus': '1.8.0', vite: core });
        expect(manager === 'yarn' ? pkg.resolutions : pkg.overrides).toEqual(policy);
        if (manager === 'pnpm') {
          expect(await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8')).toContain(
            '"vite@*": "' + core + '"',
          );
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('preserves catalog references when scaffolding with an existing Vite+ toolchain', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-catalog-vp-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({
          packageManager: 'pnpm@12.4.1',
          devDependencies: {
            '@void/react': '^1.10.0',
            'vite-plus': 'catalog:tools',
            vite: 'catalog:',
          },
        }),
      );
      await writeFile(
        join(root, 'pnpm-workspace.yaml'),
        '# Selected toolchain\ncatalog: { vite: "npm:@voidzero-dev/vite-plus-core@1.6.0" }\n' +
          'catalogs: { tools: { vite-plus: "1.6.0" } }\noverrides: { "vite@*": "catalog:" }\n',
      );
      mockSelect.mockResolvedValueOnce('static');
      mockConfirm.mockResolvedValueOnce(false);
      await runInitCommand(root);
      expect(await pathExists(join(root, 'pages/index.tsx'))).toBe(true);
      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(pkg.devDependencies).toMatchObject({ 'vite-plus': 'catalog:tools', vite: 'catalog:' });
      expect(await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8')).toContain(
        '"vite@*": "catalog:"',
      );
      expect(await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8')).toContain(
        'vite-plus: "1.6.0"',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['package-lock.json', 'yarn.lock', 'bun.lock'])(
    'preserves %s without switching a Vite+ starter to pnpm',
    async (lockfile) => {
      const root = await mkdtemp(join(tmpdir(), 'void-init-'));
      try {
        await writeFile(join(root, lockfile), '');
        mockSelect.mockResolvedValueOnce('react').mockResolvedValueOnce('static');
        mockConfirm.mockResolvedValueOnce(false);

        await runInitCommand(root);

        expect(
          JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).packageManager,
        ).toBeUndefined();
        expect(await pathExists(join(root, 'pnpm-workspace.yaml'))).toBe(false);
        expect(installCalls()[0][0]).toBe('vp');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('scaffolds with Vite+ after pnpm add -D void creates pnpm-workspace.yaml', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            devDependencies: {
              void: '^0.8.9',
            },
          },
          null,
          2,
        ) + '\n',
      );
      await writeFile(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
      await writeFile(
        join(root, 'pnpm-workspace.yaml'),
        [
          'allowBuilds:',
          '  better-sqlite3: set this to true or false',
          '  esbuild: set this to true or false',
          '  sharp: set this to true or false',
          '  workerd: set this to true or false',
          'minimumReleaseAgeExclude:',
          '  - void@0.8.9',
          '',
        ].join('\n'),
      );
      await mkdir(join(root, 'node_modules', 'void'), { recursive: true });
      await writeFile(join(root, 'node_modules', 'void', 'package.json'), '{"name":"void"}\n');

      mockSelect.mockResolvedValueOnce('react').mockResolvedValueOnce('static');
      mockConfirm.mockResolvedValueOnce(false);

      await runInitCommand(root);

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(pkg.scripts.dev).toBe('vp dev');
      expect(pkg.devDependencies['vite-plus']).toBe(
        SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES['vite-plus'],
      );
      expect(pkg.devDependencies.void).toBe('^0.8.9');
      expect(await readFile(join(root, 'vite.config.ts'), 'utf8')).toContain(
        'voidReact({ react: { compiler: true } })',
      );
      await expectPnpmAllowBuilds(root);

      expect(mockSelect.mock.calls[0]?.[0].message).toBe('Choose a Pages framework to scaffold:');
      expect(mockSelect.mock.calls[1]?.[0].message).toBe('Choose a Pages starter:');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('offers to scaffold in a subfolder from a non-project parent directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    // The user's shell stays in the parent directory.
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    try {
      await mkdir(join(root, 'existing-project'));
      mockSelect
        .mockResolvedValueOnce('subfolder')
        .mockResolvedValueOnce('react')
        .mockResolvedValueOnce('static');
      mockText.mockResolvedValueOnce('my-new-app');
      mockConfirm.mockResolvedValueOnce(false);

      await runInitCommand(root);

      expect(await pathExists(join(root, 'package.json'))).toBe(false);
      expect(await pathExists(join(root, 'vite.config.ts'))).toBe(false);
      // Init created the folder, so it does not report detecting an empty project.
      expect(mockLogInfo).toHaveBeenCalledWith('Creating a Pages starter in ./my-new-app.');
      expect(mockLogInfo).not.toHaveBeenCalledWith(expect.stringContaining('detected'));
      expect(summaryMessages('✓')).toEqual([
        'Created a static React Pages starter in ./my-new-app',
        INSTALLED,
      ]);

      const appRoot = join(root, 'my-new-app');
      const pkg = JSON.parse(await readFile(join(appRoot, 'package.json'), 'utf8'));
      expect(pkg.devDependencies['vite-plus']).toBe(
        SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES['vite-plus'],
      );
      expect(pkg.scripts.dev).toBe('vp dev');
      expect(await readFile(join(appRoot, 'pages', 'index.tsx'), 'utf8')).toContain(
        'Welcome to Void',
      );

      const locationPrompt = mockSelect.mock.calls[0]?.[0];
      expect(locationPrompt.message).toBe(
        'This folder is not empty. Where should Void initialize?',
      );
      expect(locationPrompt.initialValue).toBe('subfolder');
      expect(mockText).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'New project folder name:',
          placeholder: 'my-void-app',
          defaultValue: 'my-void-app',
        }),
      );
      const folderPrompt = mockText.mock.calls[0][0];
      expect(folderPrompt).not.toHaveProperty('initialValue');
      const validate = folderPrompt.validate;
      if (!validate) {
        throw new Error('Expected a project folder validator');
      }
      expect(validate('')).toBeUndefined();
      expect(validate(' ')).toBe('Enter a folder name.');
      await mkdir(join(root, 'my-void-app'));
      expect(validate('')).toBe('That folder already exists.');
      expect(validate('another-app')).toBeUndefined();
      expect(mockSpawnSync).toHaveBeenCalledWith(
        'vp',
        ['install', '--no-frozen-lockfile'],
        expect.objectContaining({
          cwd: toSlash(appRoot),
          stdio: ['ignore', expect.any(Number), expect.any(Number)],
          shell: process.platform === 'win32',
        }),
      );
      expect(String(mockOutro.mock.calls.at(-1)?.[0])).toContain(
        'Run `cd my-new-app && vp dev` to start developing.',
      );
    } finally {
      cwd.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('can continue configuring a non-project parent directory when requested', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await mkdir(join(root, 'existing-project'));
      mockSelect.mockResolvedValueOnce('current').mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(pkg.type).toBe('module');
      expect(pkg.devDependencies.void).toBeDefined();
      expect(pkg.scripts.dev).toBe('vite');
      expect(await pathExists(join(root, 'vite.config.ts'))).toBe(true);
      expect(mockText).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('configures an existing package without forcing it to ESM', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await mkdir(join(root, 'src'));
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'existing-app', private: true }, null, 2) + '\n',
      );
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(pkg.type).toBeUndefined();
      expect(pkg.scripts.dev).toBe('vite');
      expect(pkg.scripts.build).toBe('vite build');
      expect(pkg.devDependencies.void).toBeDefined();
      expect(pkg.devDependencies.vite).toBe(voidPackageJson.peerDependencies.vite);

      expect(await pathExists(join(root, 'vite.config.ts'))).toBe(false);
      const viteConfig = await readFile(join(root, 'vite.config.mts'), 'utf8');
      expect(viteConfig).toContain('import { voidPlugin } from "void";');
      expect(viteConfig).toContain('plugins: [voidPlugin()]');
      expect(mockConfirm).toHaveBeenCalledWith({
        message: 'Create .github/workflows/void-deploy.yml to deploy on pushes to main?',
      });
      expect(mockSpawnSync).toHaveBeenCalledWith(
        'npm',
        ['install'],
        expect.objectContaining({
          cwd: root,
          stdio: ['ignore', expect.any(Number), expect.any(Number)],
          shell: process.platform === 'win32',
        }),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('scaffolds an OIDC deploy workflow with a VOID_PROJECT placeholder when no project is linked', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'existing-app', private: true }, null, 2) + '\n',
      );

      await runInitCommand(root, { github: true, tsconfig: false });

      const yaml = await readFile(join(root, '.github', 'workflows', 'void-deploy.yml'), 'utf8');
      expect(yaml).not.toContain('secrets.VOID_TOKEN');
      expect(yaml).toContain('id-token: write');
      expect(yaml).toContain('contents: read');
      expect(yaml).toContain('VOID_PROJECT: ${{ vars.VOID_PROJECT }}');
      expect(yaml).toContain("VOID_API_URL: ${{ vars.VOID_API_URL || 'https://api.void.cloud' }}");
      expect(yaml).toContain('npx void deploy --platform void --project "$VOID_PROJECT"');
      expect(yaml.match(/deploy --platform void --project "\$VOID_PROJECT"/g)).toHaveLength(1);
      expect(yaml).toContain('concurrency:');
      expect(yaml).toContain('group: void-deploy-${{ github.repository }}-${{ github.ref }}');
      expect(yaml).toContain('cancel-in-progress: true');
      expect(mockNote).toHaveBeenCalledWith(
        expect.stringContaining('Set a VOID_PROJECT repository variable'),
        'GitHub Actions OIDC deploy',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('bakes the linked project slug into the OIDC deploy workflow', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'existing-app', private: true }, null, 2) + '\n',
      );
      await mkdir(join(root, '.void'), { recursive: true });
      await writeFile(
        join(root, '.void', 'project.json'),
        JSON.stringify({ projectId: 'prj_123', slug: 'my-app' }, null, 2) + '\n',
      );

      await runInitCommand(root, { github: true, tsconfig: false });

      const yaml = await readFile(join(root, '.github', 'workflows', 'void-deploy.yml'), 'utf8');
      expect(yaml).toContain('VOID_PROJECT: my-app');
      expect(yaml).not.toContain('vars.VOID_PROJECT');
      expect(yaml).toContain('concurrency:');
      expect(yaml).toContain('group: void-deploy-${{ github.repository }}-${{ github.ref }}');
      expect(yaml).toContain('cancel-in-progress: true');
      expect(mockNote).toHaveBeenCalledWith(
        expect.stringContaining('"my-app"'),
        'GitHub Actions OIDC deploy',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('bakes the slug into void-deploy.yml when a project is linked during the same interactive init', async () => {
    // The workflow is written before the project link, so the slug is patched in afterwards.
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            name: 'existing-astro-app',
            private: true,
            dependencies: { astro: '^5.0.0' },
          },
          null,
          2,
        ) + '\n',
      );
      mockGetToken.mockReturnValue('existing_token');
      mockListProjects.mockResolvedValueOnce([
        {
          id: 'proj_789',
          user_id: 'user_1',
          slug: 'linked-app',
          type: 'worker',
          created_at: '2026-03-27T00:00:00.000Z',
          custom_domain: null,
        },
      ]);
      // Selects: database, deployment platform, project.
      mockSelect
        .mockResolvedValueOnce('none')
        .mockResolvedValueOnce('void')
        .mockResolvedValueOnce('proj_789');
      mockConfirm
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true);

      await runInitCommand(root);

      expect(JSON.parse(await readFile(join(root, '.void', 'project.json'), 'utf8'))).toEqual({
        applicationDomain: 'void.app',
        platform: 'void',
        platformUrl: 'https://api.void.cloud',
        proxyUrl: 'https://proxy.void.cloud',
        projectId: 'proj_789',
        slug: 'linked-app',
      });
      const yaml = await readFile(join(root, '.github', 'workflows', 'void-deploy.yml'), 'utf8');
      expect(yaml).toContain('VOID_PROJECT: linked-app');
      expect(yaml).not.toContain('vars.VOID_PROJECT');
      expect(yaml).not.toContain('Set a VOID_PROJECT repository variable');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('writes void-deploy.yml and never touches an existing deploy.yml (no migration)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'existing-app', private: true }, null, 2) + '\n',
      );
      await mkdir(join(root, '.github', 'workflows'), { recursive: true });
      const existingPath = join(root, '.github', 'workflows', 'deploy.yml');
      const existing = `name: CI
on:
  push:
    branches: [main]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci && npm test
`;
      await writeFile(existingPath, existing);

      await runInitCommand(root, { github: true, tsconfig: false });

      expect(await pathExists(existingPath)).toBe(true);
      expect(await readFile(existingPath, 'utf8')).toBe(existing);
      const workflows = (await readdir(join(root, '.github', 'workflows'))).sort();
      expect(workflows).toEqual(['deploy.yml', 'void-deploy.yml']);
      const oidc = await readFile(join(root, '.github', 'workflows', 'void-deploy.yml'), 'utf8');
      expect(oidc).toContain('name: Deploy to Void');
      expect(oidc).toContain('npx void deploy --platform void --project "$VOID_PROJECT"');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('configures an existing class-C framework without plain Vite package setup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            name: 'existing-astro-app',
            private: true,
            dependencies: {
              astro: '^5.0.0',
            },
          },
          null,
          2,
        ) + '\n',
      );
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(pkg.scripts).toBeUndefined();
      expect(pkg.devDependencies.void).toBeDefined();
      expect(pkg.devDependencies.vite).toBeUndefined();
      expect(await pathExists(join(root, 'vite.config.ts'))).toBe(false);
      expect(mockNote).toHaveBeenCalledWith(
        expect.stringContaining('add the adapter and `voidPlugin()`'),
        'Manual Astro config step',
      );
      expect(mockNote).toHaveBeenCalledWith(
        expect.stringContaining('vite: { plugins: [voidPlugin()] }'),
        'Manual Astro config step',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['sets up the config of an Astro app', STANDARD_ASTRO_CONFIG],
    ['adds the adapter that a complete Astro config needs', ASTRO_CONFIG],
  ])('%s, with the packages of the Cloudflare adapter', async (_, config) => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      // These options are for other commands than Astro.
      await writeFrameworkApp(root, ASTRO, {
        config,
        build: 'tool --config a.json --outdir src/gen && astro build',
      });
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      const written = await readFile(join(root, 'astro.config.mjs'), 'utf8');
      expect(written).toContain("adapter: cloudflare({ configPath: './.void-wrangler.jsonc' })");
      expect(written).toContain('vite: { plugins: [voidPlugin()] }');
      expect(
        JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).devDependencies,
      ).toEqual({
        void: expect.any(String),
        [ASTRO_ADAPTER]: `^${astroCloudflare.version}`,
        wrangler: astroCloudflare.peerDependencies.wrangler,
      });
      expect(mockNote).not.toHaveBeenCalledWith(expect.anything(), 'Manual Astro config step');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  const installedAdapter = { astro: SUPPORTED_ASTRO, [ASTRO_ADAPTER]: astroCloudflare.version };
  const declaredAdapter = { [ASTRO_ADAPTER]: `^${astroCloudflare.version}` };
  it.each<[string, FrameworkApp]>([
    ['its Astro is older than the adapter runs on', { installed: { astro: '1.0.0' } }],
    ['its Astro is a prerelease', { installed: { astro: `${SUPPORTED_ASTRO}-beta.1` } }],
    [
      'package.json asks for a range of Astro that init does not read',
      { range: '>=1.0.0-beta.0 <1.1.0' },
    ],
    [
      'package.json asks for such a range, and no Astro is installed',
      { installed: {}, range: `^${SUPPORTED_ASTRO}+build.1 || ^1.0.0` },
    ],
    [
      'package.json asks for another major of the adapter',
      { installed: installedAdapter, devDependencies: { [ASTRO_ADAPTER]: '^999.0.0' } },
    ],
    [
      'package.json asks for a tag of the adapter',
      { installed: installedAdapter, devDependencies: { [ASTRO_ADAPTER]: 'latest' } },
    ],
    [
      'another major of the adapter is installed',
      {
        installed: { ...installedAdapter, [ASTRO_ADAPTER]: '999.0.0' },
        devDependencies: declaredAdapter,
      },
    ],
    [
      'its Wrangler is older than the adapter runs on',
      {
        installed: { astro: SUPPORTED_ASTRO, wrangler: '1.0.0' },
        devDependencies: { wrangler: '^1.0.0' },
      },
    ],
    [
      'a script passes another config to Astro, whatever the config in the root holds',
      {
        installed: installedAdapter,
        devDependencies: declaredAdapter,
        build: 'astro build "--config=site.config.mjs"',
        config: ASTRO_CONFIG,
      },
    ],
    ['a script passes another root to Astro', { build: 'astro check && astro build --root site' }],
    ['a script passes another output folder to Astro', { build: 'astro build --outDir build' }],
    [
      'a script passes that folder on to the one that runs Astro',
      { build: 'npm run compile -- --out-dir=build', scripts: { compile: 'astro build' } },
    ],
    [
      'a script passes another config after other shell syntax',
      { build: 'astro build --base "/a&b" 2>&1 \\\n  --config site.config.mjs' },
    ],
    ['it has no config file', { config: '' }],
    [
      'its adapter is not in the standard form',
      {
        installed: installedAdapter,
        devDependencies: declaredAdapter,
        config: `import cloudflare from '${ASTRO_ADAPTER}';\n${STANDARD_ASTRO_CONFIG.replace('{}', '{ adapter: cloudflare(globalThis.options) }')}`,
      },
    ],
  ])('prints the manual Astro step and leaves the config of an app when %s', async (_, app) => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    const configPath = join(root, 'astro.config.mjs');
    try {
      await writeFrameworkApp(root, ASTRO, app);
      const config = (await pathExists(configPath))
        ? await readFile(configPath, 'utf8')
        : undefined;
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      expect((await pathExists(configPath)) ? await readFile(configPath, 'utf8') : undefined).toBe(
        config,
      );
      expect(
        JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).devDependencies,
      ).toEqual({
        ...app.devDependencies,
        void: expect.any(String),
      });
      for (const text of [
        ASTRO_CONFIG.trimEnd(),
        // The setup alone leaves the Worker where the app's own options put it.
        'Void deploys `dist/server/entry.mjs` and `dist/client`.\nRemove options that move or rename them',
      ]) {
        expect(mockNote).toHaveBeenCalledWith(
          expect.stringContaining(text),
          'Manual Astro config step',
        );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('installs the adapter of an Astro app that has the setup, and adds nothing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      // An earlier run added the adapter and Wrangler without an install: init goes by their
      // ranges, which start at releases that fit.
      const devDependencies = {
        ...declaredAdapter,
        wrangler: astroCloudflare.peerDependencies.wrangler,
        void: '*',
      };
      await writeFrameworkApp(root, ASTRO, {
        installed: { astro: SUPPORTED_ASTRO, void: '1.0.0' },
        devDependencies,
        config: '',
      });
      await writeFile(join(root, 'astro.config.ts'), ASTRO_CONFIG);
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      expect(await readFile(join(root, 'astro.config.ts'), 'utf8')).toBe(ASTRO_CONFIG);
      expect(
        JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).devDependencies,
      ).toEqual(devDependencies);
      expect(mockSpawnSync).toHaveBeenCalledWith('npm', ['install'], expect.anything());
      expect(mockNote).not.toHaveBeenCalledWith(expect.anything(), 'Manual Astro config step');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('sets up the config of a Nuxt app, with Wrangler for the bindings of nuxt dev', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      // The value of an option or a second command in a script is no other root or target, and
      // a script next to `build` may write a static site.
      const shared = '--dotenv .env --logLevel silent';
      const staging = `${shared} --envName staging`;
      const server = `${staging} --host 0.0.0.0 -h localhost --port 3000 -p 3001`;
      await writeFrameworkApp(root, NUXT, {
        build: `nuxt prepare ${staging} && nuxt build ${staging} --profile verbose`,
        scripts: {
          analyze: `nuxt analyze ${shared} --name bundle`,
          dev:
            `nuxt dev ${server} --profile verbose --open.url /admin --https ` +
            '--https.cert cert.pem --https.key key.pem --https.pfx cert.pfx ' +
            '--https.passphrase secret --https.validityDays 30 --https.domains localhost ' +
            '--sslCert cert.pem --sslKey key.pem --publicURL https://app.test',
          'dev:https':
            'nuxt dev --no-fork --https --ssl-cert cert.pem --ssl-key key.pem --httpsDomains localhost ' +
            '--https-validity-days 30 --public-url https://app.test',
          generate: `nuxt generate ${staging} --profile verbose`,
          preview: `nuxt preview ${server}`,
          start: `nuxt start ${server}`,
          static: 'nuxt build --prerender',
          typecheck: `nuxt typecheck ${shared} --checker vue-tsc`,
        },
      });
      // A file in `layers` is no layer.
      await mkdir(join(root, 'layers'));
      await writeFile(join(root, 'layers', 'README.md'), '');
      // Nitro does not load these files.
      await writeFile(join(root, '.nitrorc.example'), '');
      await writeFile(join(root, 'nitro.config.ts.bak'), '');
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      const written = await readFile(join(root, 'nuxt.config.ts'), 'utf8');
      expect(written).toContain("preset: 'cloudflare-module',\n    modules: ['void/nitro'],");
      expect(written).toContain("cloudflare: { dev: { configPath: './.void-wrangler.jsonc' } }");
      expect(written).toContain('vite: { plugins: [voidPlugin()] }');
      expect(
        JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).devDependencies,
      ).toEqual({ void: expect.any(String), wrangler: `^${wrangler.version}` });
      expect(mockNote).not.toHaveBeenCalledWith(expect.anything(), 'Manual Nuxt config step');
      // An app without a schema needs no alias for it.
      expect(summaryMessages('→')).not.toContainEqual(expect.stringContaining('@schema'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each<[string, FrameworkApp, boolean]>([
    ['names the `@schema` alias for a Nuxt app that has a schema', {}, true],
    [
      'names the `@schema` alias for a Nuxt app that has an alias of another name',
      {
        config: STANDARD_NUXT_CONFIG.replace(
          'devtools: { enabled: true }',
          "alias: { '@schema-utils': '/helpers' }",
        ),
      },
      true,
    ],
    ['names no alias for a Nuxt app that has it', { config: NUXT_CONFIG }, false],
    // Init cannot tell which config the app loads, so it names none to add the alias to.
    ['names no alias for a Nuxt app that it does not set up', { build: 'nuxt build site' }, false],
  ])('%s', async (_, app, named) => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFrameworkApp(root, NUXT, app);
      await mkdir(join(root, 'db', 'schema'), { recursive: true });
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      // Only type-checking reads the alias, so init leaves it to the app.
      const steps = summaryMessages('→').filter((step) => String(step).includes('@schema'));
      expect(steps).toEqual(
        named ? [expect.stringContaining('alias for db/schema to nuxt.config.ts')] : [],
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    [
      'prints the manual Nuxt step for an app with a layer in its layers folder',
      'layers/base/x',
      false,
    ],
    ['sets up a Nuxt app with a file of the name layers', 'layers', true],
  ])('%s', async (_, file, edited) => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFrameworkApp(root, NUXT, {});
      await mkdir(join(root, file, '..'), { recursive: true });
      await writeFile(join(root, file), '');
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      expect((await readFile(join(root, 'nuxt.config.ts'), 'utf8')) !== STANDARD_NUXT_CONFIG).toBe(
        edited,
      );
      expect(mockNote.mock.calls.some(([, title]) => title === 'Manual Nuxt config step')).toBe(
        !edited,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each<[string, FrameworkApp]>([
    ['its Nuxt is older than the setup works with', { installed: { nuxt: '3.21.0' } }],
    ['package.json asks for a tag of Nuxt', { range: 'latest' }],
    ['it builds with Nitro 3', { devDependencies: { nitro: '^3.0.0' } }],
    ['a script passes another root to Nuxt', { build: 'nuxt --cwd=site build' }],
    ['a script passes a directory to Nuxt', { build: 'nuxi build playground' }],
    ['a script passes another target to Nuxt', { build: 'nuxt build --target=node-server' }],
    ['a script passes its alias to Nuxt', { build: 'nuxt build --preset=node-server' }],
    ['a script sets another preset for Nuxt', { build: 'NITRO_PRESET=node-server nuxt build' }],
    ['a script sets another date for Nuxt', { build: 'COMPATIBILITY_DATE=2024-01-01 nuxt build' }],
    [
      'a script runs the CLI by its path',
      { build: './node_modules/.bin/nuxt build --preset=node-server' },
    ],
    ['a script runs a release of the CLI', { build: 'npx nuxi@latest build site' }],
    [
      'a script runs the CLI in quotes',
      { build: '"./node_modules/.bin/nuxt" build "--target=node-server"' },
    ],
    [
      'a script runs the CLI as a module',
      { build: 'node node_modules/nuxt/bin/nuxt.mjs build site' },
    ],
    [
      'a script runs the CLI in a list of commands in quotes',
      { build: 'sh -c "set -e;nuxt build --preset=vercel"' },
    ],
    ['a script sets another preset for the server', { build: 'SERVER_PRESET=bun nuxt build' }],
    ['a script adds a layer', { build: 'nuxt build --extends=./base' }],
    ['a script adds a layer by the short option', { build: 'nuxt build -ebase' }],
    ['its build script prerenders every page', { build: 'nuxt build --prerender' }],
    ['its build script generates a static site', { build: 'nuxt generate' }],
    ['a directory follows the value of an option', { build: 'nuxt build --logLevel silent site' }],
    [
      'a directory follows an option without a value',
      { scripts: { dev: 'nuxt dev --no-fork site' } },
    ],
    ['a directory follows an option of another command', { build: 'nuxt build --checker site' }],
    [
      'a directory follows an option that is the value of another',
      { scripts: { dev: 'nuxt dev --host --port site' } },
    ],
    ['an option before the command has no value', { build: 'nuxt --profile build site' }],
    [
      'an option takes the next one as its value past a --no- option',
      { build: 'nuxt build --profile --no-prerender --envName site' },
    ],
    [
      'a directory follows a --no- option after an option without its value',
      { scripts: { dev: 'nuxt dev --host --no-fork site' } },
    ],
    [
      'its Wrangler is older than the setup works with',
      {
        installed: { nuxt: SUPPORTED_NUXT, wrangler: '2.9.0' },
        devDependencies: { wrangler: '2.9.0' },
      },
    ],
    // Nitro merges the options of these files into the ones of the Nuxt config.
    ['it has a config file for Nitro', { file: 'nitro.config.ts' }],
    ['it has a config file for Nitro in another format', { file: 'nitro.config.json5' }],
    ['it has an rc file for Nitro', { file: '.nitrorc' }],
    // macOS and Windows find a file under a name in another case.
    ['it has a config file for Nitro in another case', { file: 'Nitro.config.ts' }],
    ['it has no config file', { config: '' }],
    [
      'its compatibility date leaves nuxt dev without the bindings',
      { config: STANDARD_NUXT_CONFIG.replace('2025-07-15', '2024-11-01') },
    ],
    [
      // The adapter-path step at the end of init stops at this config.
      'its config loads nitro-cloudflare-dev',
      {
        config: STANDARD_NUXT_CONFIG.replace(
          'devtools: { enabled: true }',
          "nitro: { preset: 'cloudflare_module', modules: ['nitro-cloudflare-dev'] }",
        ),
      },
    ],
  ])('prints the manual Nuxt step and leaves the config of an app when %s', async (_, app) => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    const configPath = join(root, 'nuxt.config.ts');
    try {
      await writeFrameworkApp(root, NUXT, app);
      const config = (await pathExists(configPath))
        ? await readFile(configPath, 'utf8')
        : undefined;
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      expect((await pathExists(configPath)) ? await readFile(configPath, 'utf8') : undefined).toBe(
        config,
      );
      expect(
        JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).devDependencies,
      ).toEqual({
        ...app.devDependencies,
        void: expect.any(String),
      });
      for (const text of [
        NUXT_CONFIG.trimEnd(),
        // The setup alone keeps the app's own options, which decide where, from what and whether Nitro
        // builds the server.
        'Void deploys `.output/server/index.mjs` and `.output/public`.\nRemove options that make Nitro build them elsewhere, from another entry\nor not at all, such as `output`, `entry`, `rollupConfig.input` or\n`static`, from the config, `nitro.config.*` and `.nitrorc`.',
      ]) {
        expect(mockNote).toHaveBeenCalledWith(
          expect.stringContaining(text),
          'Manual Nuxt config step',
        );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['prints the manual Nuxt step when a folder above the app depends on Nitro 3', {}, {}, false],
    [
      'prints the manual Nuxt step too when a folder between them depends on Nitro 2',
      {},
      { nitropack: '^2.14.0' },
      false,
    ],
    [
      'sets up a Nuxt app that depends on Nitro 2 itself under such a folder',
      { nitropack: '^2.14.0' },
      {},
      true,
    ],
  ])('%s', async (_, devDependencies, between, edited) => {
    const workspace = await mkdtemp(join(tmpdir(), 'void-init-'));
    const root = join(workspace, 'packages', 'app');
    try {
      // Nuxt takes the Nitro of a workspace root when the app names none.
      await mkdir(root, { recursive: true });
      await writeFile(
        join(workspace, 'package.json'),
        JSON.stringify({ private: true, devDependencies: { nitro: '^3.0.0' } }),
      );
      await writeFile(
        join(workspace, 'packages', 'package.json'),
        JSON.stringify({ private: true, devDependencies: between }),
      );
      await writeFrameworkApp(root, NUXT, { devDependencies });
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      expect((await readFile(join(root, 'nuxt.config.ts'), 'utf8')) !== STANDARD_NUXT_CONFIG).toBe(
        edited,
      );
      expect(mockNote.mock.calls.some(([, title]) => title === 'Manual Nuxt config step')).toBe(
        !edited,
      );
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it('installs Wrangler for a Nuxt app that has the setup, and adds nothing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      // An earlier run added Wrangler without an install.
      const devDependencies = { wrangler: `^${wrangler.version}`, void: '*' };
      await writeFrameworkApp(root, NUXT, {
        installed: { nuxt: SUPPORTED_NUXT, void: '1.0.0' },
        devDependencies,
        config: '',
      });
      await writeFile(join(root, 'nuxt.config.mjs'), NUXT_CONFIG);
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      expect(await readFile(join(root, 'nuxt.config.mjs'), 'utf8')).toBe(NUXT_CONFIG);
      expect(
        JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).devDependencies,
      ).toEqual(devDependencies);
      expect(mockSpawnSync).toHaveBeenCalledWith('npm', ['install'], expect.anything());
      expect(mockNote).not.toHaveBeenCalledWith(expect.anything(), 'Manual Nuxt config step');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['peerDependencies', 'optionalDependencies'] as const)(
    'prints the manual Nuxt step and keeps void declared in %s',
    async (field) => {
      const root = await mkdtemp(join(tmpdir(), 'void-init-'));
      try {
        await writeFile(
          join(root, 'package.json'),
          JSON.stringify(
            {
              name: 'existing-nuxt-app',
              private: true,
              dependencies: { nuxt: '^4.0.0' },
              [field]: { void: '^0.6.0' },
            },
            null,
            2,
          ) + '\n',
        );
        mockSelect.mockResolvedValueOnce('none');
        mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

        await runInitCommand(root);

        const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
        expect(pkg[field].void).toBe('^0.6.0');
        expect(pkg.devDependencies?.void).toBeUndefined();
        expect(await pathExists(join(root, 'vite.config.ts'))).toBe(false);
        // Without Wrangler or with an older date, `nuxt dev` has no bindings and does not say so.
        const nuxtNote = mockNote.mock.calls.find(
          ([, title]) => title === 'Manual Nuxt config step',
        );
        for (const line of [
          `install \`wrangler@${wrangler.version.split('.')[0]}\` as a dev dependency`,
          `unset or at ${NUXT_BINDINGS_DATE} or later`,
          "'@schema': resolve(import.meta.dirname, 'db/schema'),",
        ]) {
          expect(nuxtNote?.[0]).toContain(line);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('sets up the config of an Analog app, with the packages for the bindings of its dev server', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      // None of these scripts runs Vite on another config.
      await writeFrameworkApp(root, ANALOG, {
        build: 'vite build --configLoader runner && wrangler deploy --config wrangler.site.jsonc',
        scripts: {
          dev: 'vite dev --host',
          test: 'vitest --config vitest.site.ts',
          lint: 'vp lint -c a.json',
        },
        // A new app asks for Vite in this range, and init can run before its first install.
        devDependencies: { vite: '^8.0.0' },
      });
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      const written = await readFile(join(root, 'vite.config.ts'), 'utf8');
      expect(written).toContain(
        "preset: 'cloudflare-module',\n        modules: ['nitro-cloudflare-dev', 'void/nitro'],",
      );
      expect(written).toContain("cloudflareDev: { configPath: './.void-wrangler.jsonc' }");
      expect(written).toContain('    voidPlugin(),\n    analog({');
      expect(
        JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).devDependencies,
      ).toEqual({ vite: '^8.0.0', void: expect.any(String), ...ANALOG_DEPENDENCIES });
      expect(mockNote).not.toHaveBeenCalledWith(expect.anything(), 'Manual Analog config step');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each<[string, FrameworkApp]>([
    [
      'its Analog is older than the setup works with',
      { installed: { [ANALOG_PLATFORM]: '2.3.9' }, range: '^2.3.0' },
    ],
    [
      'its Analog takes the Nitro options in another plugin',
      { installed: { [ANALOG_PLATFORM]: '3.0.0' }, range: '^3.0.0' },
    ],
    ['package.json asks for a tag of Analog', { range: 'latest' }],
    // Void loads the Vite of the app, and Analog also runs on older ones.
    ['its Vite is older than Void needs', { devDependencies: { vite: '^7.0.0' } }],
    // npm updates the Vite of a caret range for Void, and refuses to install Void next to this one.
    ['its exact Vite is older than Void needs', { devDependencies: { vite: '8.0.10' } }],
    [
      'another package brings an older Vite than Void needs',
      { installed: { [ANALOG_PLATFORM]: SUPPORTED_ANALOG, vite: '7.3.8' } },
    ],
    [
      'its Wrangler is older than the setup works with',
      { devDependencies: { wrangler: '^3.0.0' } },
    ],
    // The setup works with 0.2.x of the module. A caret range below 1.0.0 also keeps the minor.
    ...[
      ['^0.1.6', '0.1.6'],
      ['^0.1.6', '0.2.2'],
      ['^0.2.2', '0.1.1'],
      ['^0.2.2', '0.3.0'],
      ['0.2.2 || 0.1.1', '0.2.2'],
      ['', '0.2.2'],
    ].map(([spec, version]): [string, FrameworkApp] => [
      `package.json asks for nitro-cloudflare-dev '${spec}' and ${version} is installed`,
      {
        installed: { [ANALOG_PLATFORM]: SUPPORTED_ANALOG, 'nitro-cloudflare-dev': version },
        devDependencies: { 'nitro-cloudflare-dev': spec },
      },
    ]),
    ['a script passes another config to Vite', { build: 'vite build --config vite.site.ts' }],
    ['a script passes another config in one word', { build: 'npx vite@latest build -c=site.ts' }],
    ['a script passes another config through Vite+', { build: 'vp build --config vite.site.ts' }],
    ...[
      'BUILD_PRESET',
      'NITRO_PRESET',
      'SERVER_PRESET',
      'VERCEL',
      'NETLIFY',
      'CF_PAGES',
      'NG_BUILD_LOGS_JSON',
    ].map((name): [string, FrameworkApp] => [
      `a script sets ${name}`,
      { build: `${name}=1 vite build` },
    ]),
    // Nitro merges the options of these files into the ones of the Vite config.
    ['it has a config file for Nitro', { file: 'nitro.config.ts' }],
    ['it has an rc file for Nitro', { file: '.nitrorc' }],
    // macOS and Windows find a file under a name in another case.
    ['it has a config file for Nitro in another case', { file: 'Nitro.config.ts' }],
    ['it has no config file', { config: '' }],
    [
      // The adapter-path step at the end of init stops at this config.
      'its config loads nitro-cloudflare-dev for another preset',
      {
        config: STANDARD_ANALOG_CONFIG.replace(
          'analog()',
          "analog({ nitro: { preset: 'vercel', modules: ['nitro-cloudflare-dev'] } })",
        ),
      },
    ],
  ])('prints the manual Analog step and leaves the config of an app when %s', async (_, app) => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    const configPath = join(root, 'vite.config.ts');
    try {
      await writeFrameworkApp(root, ANALOG, app);
      const config = (await pathExists(configPath))
        ? await readFile(configPath, 'utf8')
        : undefined;
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      expect((await pathExists(configPath)) ? await readFile(configPath, 'utf8') : undefined).toBe(
        config,
      );
      expect(
        JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).devDependencies,
      ).toEqual({
        ...app.devDependencies,
        void: expect.any(String),
      });
      for (const text of [
        `Void works with Analog ^${SUPPORTED_ANALOG} and Vite ^${SUPPORTED_VITE}.`,
        // Without the module or Wrangler, the dev server has no bindings.
        `install \`nitro-cloudflare-dev@0.2\` and\n\`wrangler@${wrangler.version.split('.')[0]}\` as dev dependencies`,
        // A JavaScript config cannot have the line that types the options of the module.
        'The `import type`\nline is for a TypeScript config',
        ANALOG_CONFIG.trimEnd(),
        // The setup alone keeps the app's own options, which decide where, from what and whether Nitro
        // builds the server.
        'Void deploys `dist/analog/server/index.mjs` and `dist/analog/public`.\nRemove options that make Nitro build them elsewhere, from another entry\nor not at all, such as `output`, `entry`, `rollupConfig.input` or\n`static`, from the config, `nitro.config.*` and `.nitrorc`.',
      ]) {
        expect(mockNote).toHaveBeenCalledWith(
          expect.stringContaining(text),
          'Manual Analog config step',
        );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('installs the packages of an Analog app that has the setup, and adds nothing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      // An earlier run added the module and Wrangler without an install.
      const devDependencies = { ...ANALOG_DEPENDENCIES, void: '*' };
      await writeFrameworkApp(root, ANALOG, {
        installed: { [ANALOG_PLATFORM]: SUPPORTED_ANALOG, void: '1.0.0' },
        devDependencies,
        config: '',
      });
      await writeFile(join(root, 'vite.config.mts'), ANALOG_CONFIG);
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      expect(await readFile(join(root, 'vite.config.mts'), 'utf8')).toBe(ANALOG_CONFIG);
      expect(
        JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).devDependencies,
      ).toEqual(devDependencies);
      expect(mockSpawnSync).toHaveBeenCalledWith('npm', ['install'], expect.anything());
      expect(mockNote).not.toHaveBeenCalledWith(expect.anything(), 'Manual Analog config step');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('adds voidPlugin to an existing Vite plugins array without replacing scripts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            name: 'vite-app',
            scripts: {
              dev: 'custom-dev',
              test: 'vitest',
            },
            devDependencies: {
              vite: '^8.0.10',
              void: '^0.6.0',
            },
          },
          null,
          2,
        ) + '\n',
      );
      await writeFile(
        join(root, 'vite.config.ts'),
        `import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [
    react(),
  ],
});
`,
      );
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(pkg.type).toBeUndefined();
      expect(pkg.scripts.dev).toBe('custom-dev');
      expect(pkg.scripts.build).toBe('vite build');
      expect(pkg.scripts.test).toBe('vitest');

      const viteConfig = await readFile(join(root, 'vite.config.ts'), 'utf8');
      expect(viteConfig).toContain('import { voidPlugin } from "void";');
      expect(viteConfig).toContain(`plugins: [
    voidPlugin(),
    react(),`);
      expect(mockSpawnSync).toHaveBeenCalledWith(
        'npm',
        ['install'],
        expect.objectContaining({
          cwd: root,
          stdio: ['ignore', expect.any(Number), expect.any(Number)],
          shell: process.platform === 'win32',
        }),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('patches only the top-level Vite plugins array', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            name: 'nested-vite-plugins-app',
            devDependencies: {
              vite: '^8.0.10',
              void: '^0.6.0',
            },
          },
          null,
          2,
        ) + '\n',
      );
      await writeFile(
        join(root, 'vite.config.ts'),
        `import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import legacy from "@vitejs/plugin-legacy";

export default defineConfig({
  build: {
    rollupOptions: {
      plugins: [legacy()],
    },
  },
  plugins: [
    react(),
  ],
});
`,
      );
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      const viteConfig = await readFile(join(root, 'vite.config.ts'), 'utf8');
      expect(viteConfig).toContain(`rollupOptions: {
      plugins: [legacy()],
    },`);
      expect(viteConfig).toContain(`plugins: [
    voidPlugin(),
    react(),`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('adds a top-level Vite plugins property instead of patching nested plugin options', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            name: 'nested-vite-no-top-level-plugins-app',
            devDependencies: {
              vite: '^8.0.10',
              void: '^0.6.0',
            },
          },
          null,
          2,
        ) + '\n',
      );
      await writeFile(
        join(root, 'vite.config.ts'),
        `import { defineConfig } from "vite";
import legacy from "@vitejs/plugin-legacy";

export default defineConfig({
  build: {
    rollupOptions: {
      plugins: [legacy()],
    },
  },
});
`,
      );
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      const viteConfig = await readFile(join(root, 'vite.config.ts'), 'utf8');
      expect(viteConfig).toContain(`export default defineConfig({
  plugins: [voidPlugin()],
  build: {`);
      expect(viteConfig).toContain(`rollupOptions: {
      plugins: [legacy()],
    },`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('prints a manual Vite config step when an existing config is too dynamic to patch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            name: 'dynamic-vite-app',
            devDependencies: {
              vite: '^8.0.10',
              void: '^0.6.0',
            },
          },
          null,
          2,
        ) + '\n',
      );
      await writeFile(
        join(root, 'vite.config.ts'),
        `const config = buildConfig();

export default config;
`,
      );
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      expect(await readFile(join(root, 'vite.config.ts'), 'utf8'))
        .toBe(`const config = buildConfig();

export default config;
`);
      expect(mockNote).toHaveBeenCalledWith(
        expect.stringContaining('Could not safely update vite.config.ts automatically'),
        'Manual Vite config step',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not patch nested plugin arrays when the top-level Vite config object is dynamic', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            name: 'dynamic-nested-vite-app',
            devDependencies: {
              vite: '^8.0.10',
              void: '^0.6.0',
            },
          },
          null,
          2,
        ) + '\n',
      );
      await writeFile(
        join(root, 'vite.config.ts'),
        `const config = {
  build: {
    rollupOptions: {
      plugins: [legacy()],
    },
  },
};

export default config;
`,
      );
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      expect(await readFile(join(root, 'vite.config.ts'), 'utf8')).toBe(`const config = {
  build: {
    rollupOptions: {
      plugins: [legacy()],
    },
  },
};

export default config;
`);
      expect(mockNote).toHaveBeenCalledWith(
        expect.stringContaining('Add `voidPlugin()` to the top-level Vite plugins array'),
        'Manual Vite config step',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not run existing-project setup for targeted init flags', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await mkdir(join(root, 'src'));
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'targeted-app' }, null, 2) + '\n',
      );

      await runInitCommand(root, { tsconfig: true, github: false });

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(pkg.scripts).toBeUndefined();
      expect(pkg.devDependencies).toBeUndefined();
      expect(await pathExists(join(root, 'vite.config.ts'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  describe('coding agent setup', () => {
    const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    let previousCI: string | undefined;

    beforeEach(() => {
      previousCI = process.env.CI;
      delete process.env.CI;
      Object.defineProperty(process.stdin, 'isTTY', { configurable: true, get: () => true });
    });

    afterEach(() => {
      if (previousCI === undefined) {
        delete process.env.CI;
      } else {
        process.env.CI = previousCI;
      }
      if (ttyDescriptor) {
        Object.defineProperty(process.stdin, 'isTTY', ttyDescriptor);
      } else {
        Reflect.deleteProperty(process.stdin, 'isTTY');
      }
    });

    it('creates minimal AGENTS.md for a new project without prompting or agent detection', async () => {
      const root = await mkdtemp(join(tmpdir(), 'void-init-'));
      try {
        await runInitCommand(root, { tsconfig: true, github: false });

        const instructions = await readFile(join(root, 'AGENTS.md'), 'utf8');
        expect(instructions).toContain('## Void');
        expect(instructions).toContain('node_modules/void/docs/');
        expect(instructions.match(/^- /gm)).toHaveLength(2);
        expect(await pathExists(join(root, 'CLAUDE.md'))).toBe(false);
        expect(mockSelect).not.toHaveBeenCalled();
        expect(mockConfirm).not.toHaveBeenCalled();

        await runInitCommand(root, { tsconfig: true, github: false });
        expect(await readFile(join(root, 'AGENTS.md'), 'utf8')).toBe(instructions);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it.each([false, true])(
      'writes AGENTS.md and preserves CLAUDE.md when Claude is detected (existing AGENTS.md: %s)',
      async (hasAgentsFile) => {
        // Resolve macOS's /var alias so relative skill symlinks use the fixture's real path.
        const root = await realpath(await mkdtemp(join(tmpdir(), 'void-init-')));
        try {
          const claudeInstructions = '# Claude instructions\n\nKeep these instructions.\n';
          const projectInstructions = '# Project instructions\n\nKeep this guidance.\n';
          await writeFile(join(root, 'CLAUDE.md'), claudeInstructions);
          await mkdir(join(root, '.claude'));
          await mkdir(join(root, 'src'));
          if (hasAgentsFile) {
            await writeFile(join(root, 'AGENTS.md'), projectInstructions);
          }
          mockConfirm.mockResolvedValueOnce(true);

          await runInitCommand(root, { tsconfig: true, github: false });

          const instructions = await readFile(join(root, 'AGENTS.md'), 'utf8');
          expect(instructions).toContain('## Void');
          if (hasAgentsFile) {
            expect(instructions.startsWith(projectInstructions)).toBe(true);
          }
          expect(await readFile(join(root, 'CLAUDE.md'), 'utf8')).toBe(claudeInstructions);
          expect(await pathExists(join(root, '.claude/skills/void/SKILL.md'))).toBe(true);
          expect(mockSelect).not.toHaveBeenCalled();
          expect(mockConfirm).toHaveBeenCalledExactlyOnceWith({
            message: hasAgentsFile
              ? 'Append Void instructions to AGENTS.md?'
              : 'Create AGENTS.md with Void instructions?',
            initialValue: true,
          });
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    it.each(['prerelease', 'current'])(
      'updates %s agent instructions only after approval',
      async (versionKind) => {
        const root = await mkdtemp(join(tmpdir(), 'void-init-'));
        try {
          const currentVersion = JSON.parse(
            await readFile(join(process.cwd(), 'packages/void/package.json'), 'utf8'),
          ).version;
          const before = '# Project guidance\n\nKeep this user-authored introduction.\n\n';
          const after = '\n\nKeep this user-authored footer.\n';
          const oldVersion = versionKind === 'current' ? currentVersion : '1.2.3-beta.2+build.7';
          await writeFile(
            join(root, 'AGENTS.md'),
            `${before}<!--injected-by-void-v${oldVersion}-->\nStale managed instructions.\n<!--/injected-by-void-->${after}`,
          );
          mockConfirm.mockResolvedValueOnce(true);

          await runInitCommand(root, { tsconfig: true, github: false });

          const updated = await readFile(join(root, 'AGENTS.md'), 'utf8');
          expect(updated.startsWith(before)).toBe(true);
          expect(updated.endsWith(after)).toBe(true);
          expect(updated).toContain(`<!--injected-by-void-v${currentVersion}-->`);
          expect(updated).not.toContain('1.2.3-beta.2+build.7');
          expect(updated).not.toContain('Stale managed instructions.');
          expect(updated).toContain('node_modules/void/docs/');
          expect(updated.match(/<!--injected-by-void-v/g)).toHaveLength(1);
          expect(updated.match(/<!--\/injected-by-void-->/g)).toHaveLength(1);
          expect(mockConfirm).toHaveBeenCalledExactlyOnceWith({
            message: 'Update Void instructions in AGENTS.md?',
            initialValue: true,
          });
          await runInitCommand(root, { tsconfig: true, github: false });
          expect(await readFile(join(root, 'AGENTS.md'), 'utf8')).toBe(updated);
          expect(mockConfirm).toHaveBeenCalledTimes(1);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    it.each([false, true])(
      'preserves existing project instructions when declined (AGENTS.md: %s)',
      async (hasInstructions) => {
        const root = await mkdtemp(join(tmpdir(), 'void-init-agents-decline-'));
        const original = '# My project\n\nKeep this unchanged.\n';
        try {
          await mkdir(join(root, 'src'));
          if (hasInstructions) {
            await writeFile(join(root, 'AGENTS.md'), original);
          }
          mockConfirm.mockResolvedValueOnce(false);
          await runInitCommand(root, { tsconfig: true, github: false });
          expect(mockConfirm).toHaveBeenCalledTimes(1);
          if (hasInstructions) {
            expect(await readFile(join(root, 'AGENTS.md'), 'utf8')).toBe(original);
          } else {
            expect(await pathExists(join(root, 'AGENTS.md'))).toBe(false);
          }
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    it.each(['CI', 'non-TTY'])('does not change existing AGENTS.md in %s', async (mode) => {
      const root = await mkdtemp(join(tmpdir(), 'void-init-agents-headless-'));
      const original = '# Keep my instructions\n';
      try {
        await writeFile(join(root, 'AGENTS.md'), original);
        if (mode === 'CI') {
          process.env.CI = 'true';
        } else {
          Object.defineProperty(process.stdin, 'isTTY', { configurable: true, get: () => false });
        }
        await runInitCommand(root, { tsconfig: true, github: false });
        expect(await readFile(join(root, 'AGENTS.md'), 'utf8')).toBe(original);
        expect(mockConfirm).not.toHaveBeenCalled();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('cancels before appending instructions', async () => {
      const root = await mkdtemp(join(tmpdir(), 'void-init-agents-cancel-'));
      const original = '# Keep my instructions\n';
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('Cancelled');
      });
      try {
        await writeFile(join(root, 'AGENTS.md'), original);
        mockConfirm.mockResolvedValueOnce(Symbol.for('cancel'));
        await expect(runInitCommand(root, { tsconfig: true, github: false })).rejects.toThrow(
          'Cancelled',
        );
        expect(exit).toHaveBeenCalledWith(0);
        expect(await readFile(join(root, 'AGENTS.md'), 'utf8')).toBe(original);
      } finally {
        exit.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  it('creates .gitignore with Void defaults during targeted setup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await runInitCommand(root, { tsconfig: true, github: false });

      const gitignore = await readFile(join(root, '.gitignore'), 'utf8');
      expect(gitignore).toContain('node_modules');
      expect(gitignore).toContain('.void');
      expect(gitignore).toContain('.wrangler');
      expect(gitignore).toContain('.env');
      expect(gitignore.split('\n')).toContain('.env.*');
      expect(gitignore.split('\n')).not.toContain('!.env.example');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('appends missing Void defaults to an existing .gitignore', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(join(root, '.gitignore'), 'node_modules\ncustom-cache\n');

      await runInitCommand(root, { tsconfig: true, github: false });

      const gitignore = await readFile(join(root, '.gitignore'), 'utf8');
      expect(gitignore).toContain('custom-cache');
      expect(gitignore).toContain('.void');
      expect(gitignore).toContain('.wrangler');
      expect(gitignore).toContain('.env');
      expect(gitignore.match(/^node_modules$/gm)).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('parses tsconfig.json with JSONC comments', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'tsconfig.json'),
        `{
  // This is a comment
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true
  }
}\n`,
      );

      await runInitCommand(root, { tsconfig: true, github: false });

      const tsconfig = JSON.parse(await readFile(join(root, 'tsconfig.json'), 'utf8'));
      expect(tsconfig.extends).toBeDefined();
      expect(tsconfig.compilerOptions.types).toContain('void/env');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('merges Void type files and path aliases into root-level tsconfig fields', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await mkdir(join(root, 'routes'), { recursive: true });
      await mkdir(join(root, 'src'), { recursive: true });
      await writeFile(join(root, 'src', 'main.ts'), 'export {};\n');
      await writeFile(
        join(root, 'tsconfig.json'),
        JSON.stringify(
          {
            extends: './tsconfig.base.json',
            compilerOptions: {
              paths: {
                '@/*': ['src/*'],
              },
            },
            files: ['src/main.ts'],
            include: ['src', 'routes'],
          },
          null,
          2,
        ) + '\n',
      );

      await runInitCommand(root, { tsconfig: true, github: false });

      const tsconfig = JSON.parse(await readFile(join(root, 'tsconfig.json'), 'utf8'));
      expect(tsconfig.extends).toEqual(['./tsconfig.base.json', './.void/tsconfig.json']);
      expect(tsconfig.files).toEqual(['./src/main.ts', './.void/routes.d.ts']);
      expect(tsconfig.compilerOptions.paths).toEqual({
        '@/*': ['./src/*'],
        'void/routes': ['./.void/routes.d.ts'],
      });
      expect(tsconfig.compilerOptions.types).toContain('void/env');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('preserves directly extended tsconfig files and paths when adding Void config', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await mkdir(join(root, 'routes'), { recursive: true });
      await writeFile(join(root, 'base.d.ts'), 'declare const baseValue: string;\n');
      await writeFile(
        join(root, 'tsconfig.base.json'),
        JSON.stringify(
          {
            compilerOptions: {
              paths: {
                '~/*': ['./src/*'],
              },
            },
            files: ['base.d.ts'],
          },
          null,
          2,
        ) + '\n',
      );
      await writeFile(
        join(root, 'tsconfig.json'),
        JSON.stringify(
          {
            extends: ['./tsconfig.base.json'],
            include: ['src', 'routes'],
          },
          null,
          2,
        ) + '\n',
      );

      await runInitCommand(root, { tsconfig: true, github: false });

      const tsconfig = JSON.parse(await readFile(join(root, 'tsconfig.json'), 'utf8'));
      expect(tsconfig.extends).toEqual(['./tsconfig.base.json', './.void/tsconfig.json']);
      expect(tsconfig.files).toEqual(['./base.d.ts', './.void/routes.d.ts']);
      expect(tsconfig.compilerOptions.paths).toEqual({
        '~/*': ['./src/*'],
        'void/routes': ['./.void/routes.d.ts'],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('writes Void path aliases relative to an inherited baseUrl', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      const root = join(workspaceRoot, 'packages', 'app');
      await mkdir(join(root, 'routes'), { recursive: true });
      await writeFile(
        join(workspaceRoot, 'tsconfig.base.json'),
        JSON.stringify(
          {
            compilerOptions: {
              baseUrl: '.',
              paths: {
                '@shared/*': ['shared/*'],
              },
            },
          },
          null,
          2,
        ) + '\n',
      );
      await writeFile(
        join(root, 'tsconfig.json'),
        JSON.stringify(
          {
            extends: '../../tsconfig.base.json',
            include: ['src', 'routes'],
          },
          null,
          2,
        ) + '\n',
      );

      await runInitCommand(root, { tsconfig: true, github: false });

      const tsconfig = JSON.parse(await readFile(join(root, 'tsconfig.json'), 'utf8'));
      expect(tsconfig.extends).toEqual(['../../tsconfig.base.json', './.void/tsconfig.json']);
      expect(tsconfig.compilerOptions.paths).toEqual({
        '@shared/*': ['./shared/*'],
        'void/routes': ['./packages/app/.void/routes.d.ts'],
      });
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('merges Void type files and paths into explicit empty tsconfig override fields', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await mkdir(join(root, 'routes'), { recursive: true });
      await writeFile(join(root, 'base.d.ts'), 'declare const baseValue: string;\n');
      await writeFile(
        join(root, 'tsconfig.base.json'),
        JSON.stringify(
          {
            compilerOptions: {
              paths: {
                '~/*': ['./src/*'],
              },
            },
            files: ['base.d.ts'],
          },
          null,
          2,
        ) + '\n',
      );
      await writeFile(
        join(root, 'tsconfig.json'),
        JSON.stringify(
          {
            extends: './tsconfig.base.json',
            compilerOptions: {
              paths: {},
            },
            files: [],
            include: ['src', 'routes'],
          },
          null,
          2,
        ) + '\n',
      );

      await runInitCommand(root, { tsconfig: true, github: false });

      const tsconfig = JSON.parse(await readFile(join(root, 'tsconfig.json'), 'utf8'));
      expect(tsconfig.extends).toEqual(['./tsconfig.base.json', './.void/tsconfig.json']);
      expect(tsconfig.files).toEqual(['./.void/routes.d.ts']);
      expect(tsconfig.compilerOptions.paths).toEqual({
        'void/routes': ['./.void/routes.d.ts'],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('uses the preinstalled adapter to scaffold an empty project', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            name: 'my-app',
            private: true,
            devDependencies: {
              void: '^0.2.3',
              '@void/react': '^0.2.3',
              vite: '^8.0.10',
              'vite-plus': '^0.1.21',
            },
          },
          null,
          2,
        ) + '\n',
      );
      await writeFile(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");

      mockSelect.mockResolvedValueOnce('sqlite');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(pkg.scripts.dev).toBe('vp dev');
      expect(pkg.devDependencies['vite-plus']).toBe(
        SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES['vite-plus'],
      );
      expect(pkg.devDependencies.vite).toBe(SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES.vite);
      expect(pkg.devDependencies.void).toBe('^0.2.3');
      expect(pkg.devDependencies['@void/react']).toBe('^0.2.3');
      expect(pkg.devDependencies['oxc-transform-react']).toBe('>=0.152.0 <0.157.0');
      await expectPnpmAllowBuilds(root);

      const reactViteConfig = await readFile(join(root, 'vite.config.ts'), 'utf8');
      expect(reactViteConfig).toContain('from "@void/react/plugin"');
      expect(reactViteConfig).toContain('voidReact({ react: { compiler: true } })');

      expect(mockSelect.mock.calls[0]?.[0].message).toBe('Choose a Pages starter:');
      expect(mockSelect).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Choose a Pages framework to scaffold:' }),
      );
      expect(mockSpawnSync).toHaveBeenCalledWith(
        'vp',
        ['install', '--no-frozen-lockfile'],
        expect.objectContaining({
          cwd: root,
          stdio: ['ignore', expect.any(Number), expect.any(Number)],
          shell: process.platform === 'win32',
        }),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('preserves other void.json fields when switching from pg to sqlite', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'void.json'),
        JSON.stringify(
          {
            database: 'pg',
            routing: {
              prerender: ['/'],
            },
          },
          null,
          2,
        ) + '\n',
      );
      mockSelect.mockResolvedValueOnce('sqlite');
      mockConfirm
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(false);

      await runInitCommand(root);

      expect(readConfig(root)).toEqual({
        routing: {
          prerender: ['/'],
        },
        worker: {
          compatibility_date: LATEST_KNOWN_COMPAT_DATE,
        },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('keeps database.casing when switching from pg to sqlite', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'void.json'),
        JSON.stringify({ database: { dialect: 'pg', casing: 'snake_case' } }, null, 2) + '\n',
      );
      mockSelect.mockResolvedValueOnce('sqlite');
      mockConfirm
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(false);

      await runInitCommand(root);

      expect(readConfig(root)).toEqual({
        database: { casing: 'snake_case' },
        worker: {
          compatibility_date: LATEST_KNOWN_COMPAT_DATE,
        },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps a pg database object with casing when choosing pg', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'void.json'),
        JSON.stringify({ database: { dialect: 'pg', casing: 'snake_case' } }, null, 2) + '\n',
      );
      mockSelect.mockResolvedValueOnce('postgresql');
      mockConfirm
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(false);

      await runInitCommand(root);

      expect(JSON.stringify(summaryMessages('✓'))).not.toContain('database:');
      expect(readConfig(root).database).toEqual({ dialect: 'pg', casing: 'snake_case' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('removes the pg config when choosing no database yet', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(join(root, 'void.json'), JSON.stringify({ database: 'pg' }, null, 2) + '\n');
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false);

      await runInitCommand(root);

      expect(readConfig(root)).toEqual({
        worker: {
          compatibility_date: LATEST_KNOWN_COMPAT_DATE,
        },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('removes a casing-only database config when choosing no database yet', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'void.json'),
        JSON.stringify({ database: { casing: 'snake_case' } }, null, 2) + '\n',
      );
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false);

      await runInitCommand(root);

      expect(readConfig(root)).toEqual({
        worker: {
          compatibility_date: LATEST_KNOWN_COMPAT_DATE,
        },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('can log in and create a project during init', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      mockSelect
        .mockResolvedValueOnce('react')
        .mockResolvedValueOnce('sqlite')
        .mockResolvedValueOnce('void')
        .mockResolvedValueOnce('github');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      mockText.mockResolvedValueOnce('my-live-app');
      mockCreateProject.mockResolvedValueOnce({ id: 'proj_live', slug: 'my-live-app' });

      await runInitCommand(root);

      expect(mockConfirm.mock.calls[1]?.[0]).toMatchObject({
        message: 'Log in now and link or create a Void project?',
      });
      expect(mockRunLogin).toHaveBeenCalledWith(
        'https://api.void.cloud',
        'github',
        expect.any(Function),
      );
      expect(mockSaveToken).toHaveBeenCalledWith('token_123', 'https://api.void.cloud');
      expect(mockListProjects).toHaveBeenCalledOnce();
      expect(mockCreateProject).toHaveBeenCalledWith('my-live-app');
      expect(JSON.parse(await readFile(join(root, '.void', 'project.json'), 'utf8'))).toEqual({
        applicationDomain: 'void.app',
        platform: 'void',
        platformUrl: 'https://api.void.cloud',
        proxyUrl: 'https://proxy.void.cloud',
        projectId: 'proj_live',
        slug: 'my-live-app',
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('installs starter dependencies before optional project creation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      mockSelect
        .mockResolvedValueOnce('react')
        .mockResolvedValueOnce('sqlite')
        .mockResolvedValueOnce('void')
        .mockResolvedValueOnce('github');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      mockText.mockResolvedValueOnce('my-live-app');
      mockCreateProject.mockRejectedValueOnce(new Error('project create failed'));

      await expect(runInitCommand(root)).rejects.toThrow('project create failed');

      const installCalls = mockSpawnSync.mock.calls.filter(
        (call) => Array.isArray(call[1]) && call[1][0] === 'install',
      );
      expect(installCalls.length).toBeGreaterThan(0);

      const drizzleCalls = mockSpawnSync.mock.calls.filter(
        (call) => Array.isArray(call[1]) && call[1][1] === 'generate',
      );
      expect(drizzleCalls.length).toBeGreaterThan(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('finishes init without linking when the keychain is locked', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      const { KeychainUnavailableError } = await import('../../src/cli/keyring.ts');
      mockGetToken.mockImplementation(() => {
        throw new KeychainUnavailableError(
          "auth: The system keychain is locked or unavailable, so your saved login can't be read.",
        );
      });
      mockSelect
        .mockResolvedValueOnce('react')
        .mockResolvedValueOnce('sqlite')
        .mockResolvedValueOnce('void');
      mockConfirm.mockResolvedValueOnce(false);

      await runInitCommand(root);

      expect(mockConfirm).toHaveBeenCalledTimes(1);
      expect(mockListProjects).not.toHaveBeenCalled();
      expect(await pathExists(join(root, 'void.config.ts'))).toBe(true);
      expect(
        JSON.parse(await readFile(join(root, '.void', 'project.json'), 'utf8')),
      ).not.toHaveProperty('projectId');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('can link an existing project during init without re-authenticating', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      mockGetToken.mockReturnValue('existing_token');
      mockListProjects.mockResolvedValueOnce([
        {
          id: 'proj_456',
          user_id: 'user_1',
          slug: 'existing-app',
          type: 'worker',
          created_at: '2026-03-27T00:00:00.000Z',
          custom_domain: null,
        },
      ]);
      mockSelect
        .mockResolvedValueOnce('react')
        .mockResolvedValueOnce('sqlite')
        .mockResolvedValueOnce('void')
        .mockResolvedValueOnce('proj_456');
      mockConfirm
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true);

      await runInitCommand(root);

      expect(mockConfirm.mock.calls[1]?.[0]).toMatchObject({
        message: 'Link your Void project now?',
      });
      expect(mockConfirm.mock.calls[2]?.[0]).toMatchObject({
        message:
          'Linking to an existing project. Running `void deploy` will overwrite the current deployment of existing-app.void.app. Continue?',
      });
      expect(mockRunLogin).not.toHaveBeenCalled();
      expect(mockSaveToken).not.toHaveBeenCalled();
      expect(mockCreateProject).not.toHaveBeenCalled();
      expect(JSON.parse(await readFile(join(root, '.void', 'project.json'), 'utf8'))).toEqual({
        applicationDomain: 'void.app',
        platform: 'void',
        platformUrl: 'https://api.void.cloud',
        proxyUrl: 'https://proxy.void.cloud',
        projectId: 'proj_456',
        slug: 'existing-app',
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('defaults deployment setup to Cloudflare, opens login, and offers its GitHub workflow', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeExistingAstroProject(root);
      selectCloudflareDuringInit();
      mockCloudflareAuth.mockImplementation(async (_root, operation) =>
        operation.type === 'auth.whoami' ? CLOUDFLARE_SIGNED_OUT : CLOUDFLARE_DONE,
      );
      mockConfirm.mockImplementation((options: { message?: string }) => {
        if (
          options.message ===
          'Create .github/workflows/void-deploy.yml to deploy on pushes to main?'
        ) {
          return true;
        }
        return undefined;
      });

      await runInitCommand(root);

      const platformPrompt = mockSelect.mock.calls.find(
        ([options]) => options.message === 'Where should this project deploy?',
      )?.[0];
      expect(platformPrompt).toMatchObject({ initialValue: 'cloudflare' });
      expect(JSON.parse(await readFile(join(root, '.void', 'project.json'), 'utf8'))).toEqual({
        platform: 'cloudflare',
      });
      expect(JSON.parse(await readFile(join(root, '.void-wrangler.jsonc'), 'utf8'))).toEqual({
        compatibility_date: LATEST_KNOWN_COMPAT_DATE,
        compatibility_flags: ['nodejs_als'],
      });
      expect(mockCloudflareAuth.mock.calls).toEqual([
        [root, { type: 'auth.whoami', configPath: toSlash(join(root, '.void-wrangler.jsonc')) }],
        [root, { type: 'auth.login' }],
        [root, { type: 'auth.whoami', configPath: toSlash(join(root, '.void-wrangler.jsonc')) }],
      ]);
      expect(mockNote).toHaveBeenCalledWith(
        expect.stringContaining('Run `void connect --platform cloudflare`'),
        'Cloudflare deployment',
      );
      expect(mockGetToken).not.toHaveBeenCalled();
      expect(mockListProjects).not.toHaveBeenCalled();
      expect(
        await readFile(join(root, '.github', 'workflows', 'void-deploy.yml'), 'utf8'),
      ).toContain('void deploy --platform cloudflare');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('sets the pnpm version in the workflow after the install that follows it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    const workflowPath = join(root, '.github', 'workflows', 'void-deploy.yml');
    let workflowAtInstall: string | undefined;
    try {
      mockSelect.mockImplementation((options: { message?: string }) => {
        switch (options.message) {
          case 'Choose a Pages framework to scaffold:':
            return 'react';
          case 'Choose a Pages starter:':
            return 'static';
          case 'Where should this project deploy?':
            return 'cloudflare';
          default:
            return undefined;
        }
      });
      mockConfirm.mockImplementation((options: { message?: string }) =>
        options.message === 'Create .github/workflows/void-deploy.yml to deploy on pushes to main?'
          ? true
          : undefined,
      );
      mockCloudflareAuth.mockImplementation(async (_root, operation) =>
        operation.type === 'auth.whoami' ? CLOUDFLARE_SIGNED_OUT : CLOUDFLARE_DONE,
      );
      mockSpawnSync.mockImplementation((_command, args) => {
        if (Array.isArray(args) && args[0] === 'install') {
          // Init asked about the workflow and wrote it before this install.
          workflowAtInstall = readFileSync(workflowPath, 'utf8');
          mkdirSync(join(root, 'node_modules'), { recursive: true });
          writeFileSync(
            join(root, 'node_modules', '.modules.yaml'),
            'packageManager: pnpm@10.28.0\n',
          );
        }
        return { status: 0, stdout: '', stderr: '' };
      });

      await runInitCommand(root);

      expect(installCalls()[0][0]).toBe('vp');
      expect(workflowAtInstall).toContain("PNPM_FALLBACK: 'latest'");
      expect(await readFile(workflowPath, 'utf8')).toBe(
        workflowAtInstall?.replace("PNPM_FALLBACK: 'latest'", "PNPM_FALLBACK: '10'"),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the pnpm version of a workflow that existed before the install', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    const workflowPath = join(root, '.github', 'workflows', 'void-deploy.yml');
    const existing =
      '      - uses: pnpm/action-setup@v6\n        with:\n          version: latest\n';
    try {
      await writeExistingAstroProject(root);
      await writeFile(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
      await mkdir(join(root, '.github', 'workflows'), { recursive: true });
      await writeFile(workflowPath, existing);
      selectCloudflareDuringInit();
      mockConfirm.mockImplementation((options: { message?: string }) =>
        options.message === 'Create .github/workflows/void-deploy.yml to deploy on pushes to main?'
          ? true
          : undefined,
      );
      mockCloudflareAuth.mockImplementation(async (_root, operation) =>
        operation.type === 'auth.whoami' ? CLOUDFLARE_SIGNED_OUT : CLOUDFLARE_DONE,
      );
      mockSpawnSync.mockImplementation((_command, args) => {
        if (Array.isArray(args) && args[0] === 'install') {
          mkdirSync(join(root, 'node_modules'), { recursive: true });
          writeFileSync(
            join(root, 'node_modules', '.modules.yaml'),
            'packageManager: pnpm@10.28.0\n',
          );
        }
        return { status: 0, stdout: '', stderr: '' };
      });

      await runInitCommand(root);

      expect(installCalls()[0][0]).toBe('pnpm');
      expect(await readFile(workflowPath, 'utf8')).toBe(existing);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('stores the only authenticated Cloudflare account and preserves Wrangler JSONC', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeExistingAstroProject(root);
      await writeFile(
        join(root, 'wrangler.jsonc'),
        '{\n  // Keep this comment.\n  "name": "existing-worker",\n  "vars": { "EXAMPLE": "yes" }\n}\n',
      );
      selectCloudflareDuringInit();
      mockCloudflareAuth.mockImplementation(async (_root, operation) =>
        operation.type === 'auth.whoami'
          ? cloudflareSession([{ id: 'account-1', name: 'My account' }])
          : CLOUDFLARE_DONE,
      );

      await runInitCommand(root);

      const wrangler = await readFile(join(root, '.void-wrangler.jsonc'), 'utf8');
      expect(await pathExists(join(root, 'wrangler.jsonc'))).toBe(false);
      expect(readConfig(root).cloudflare?.name).toBe('existing-worker');
      expect(wrangler).toContain('// Keep this comment.');
      expect(wrangler).toContain('"name": "existing-worker"');
      expect(wrangler).toContain('"EXAMPLE": "yes"');
      expect(wrangler).toContain('"compatibility_date":');
      expect(wrangler).toContain('"account_id": "account-1"');
      expect(mockCloudflareAuth).not.toHaveBeenCalledWith(root, { type: 'auth.login' });
      expect(mockSelect).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Choose a Cloudflare account:' }),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('opens Cloudflare browser login, rereads accounts, and stores the selected account', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeExistingAstroProject(root);
      selectCloudflareDuringInit('account-2');
      let whoamiCalls = 0;
      mockCloudflareAuth.mockImplementation(async (_root, operation) => {
        if (operation.type === 'auth.whoami') {
          whoamiCalls++;
          return whoamiCalls === 1
            ? CLOUDFLARE_SIGNED_OUT
            : cloudflareSession([
                { id: 'account-1', name: 'First account' },
                { id: 'account-2', name: 'Second account' },
              ]);
        }
        return CLOUDFLARE_DONE;
      });

      await runInitCommand(root);

      expect(whoamiCalls).toBe(2);
      expect(mockCloudflareAuth).toHaveBeenCalledWith(root, { type: 'auth.login' });
      const accountPrompt = mockSelect.mock.calls.find(
        ([options]) => options.message === 'Choose a Cloudflare account:',
      )?.[0];
      expect(accountPrompt).toMatchObject({ initialValue: 'account-1' });
      expect(accountPrompt?.options).toEqual([
        { value: 'account-1', label: 'First account', hint: 'account-1' },
        { value: 'account-2', label: 'Second account', hint: 'account-2' },
      ]);
      expect(await readFile(join(root, '.void-wrangler.jsonc'), 'utf8')).toContain(
        '"account_id": "account-2"',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps an existing valid Cloudflare account without asking again', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeExistingAstroProject(root);
      await writeFile(
        join(root, 'wrangler.jsonc'),
        JSON.stringify(
          { compatibility_date: '2026-01-02', account_id: 'account-2', name: 'my-worker' },
          null,
          2,
        ) + '\n',
      );
      selectCloudflareDuringInit('account-1');
      mockCloudflareAuth.mockImplementation(async (_root, operation) =>
        operation.type === 'auth.whoami'
          ? cloudflareSession([
              { id: 'account-1', name: 'First account' },
              { id: 'account-2', name: 'Second account' },
            ])
          : CLOUDFLARE_DONE,
      );

      await runInitCommand(root);

      expect(mockSelect).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Choose a Cloudflare account:' }),
      );
      expect(JSON.parse(await readFile(join(root, '.void-wrangler.jsonc'), 'utf8'))).toEqual({
        compatibility_date: '2026-01-02',
        account_id: 'account-2',
        name: 'my-worker',
        compatibility_flags: ['nodejs_als'],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('continues without an account when Cloudflare sign-in fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeExistingAstroProject(root);
      selectCloudflareDuringInit();
      mockCloudflareAuth.mockImplementation(async (_root, operation) =>
        operation.type === 'auth.login'
          ? { status: 1, stdout: '', stderr: 'Login failed' }
          : operation.type === 'auth.whoami'
            ? CLOUDFLARE_SIGNED_OUT
            : CLOUDFLARE_DONE,
      );

      await runInitCommand(root);

      expect(JSON.parse(await readFile(join(root, '.void-wrangler.jsonc'), 'utf8'))).toEqual({
        compatibility_date: LATEST_KNOWN_COMPAT_DATE,
        compatibility_flags: ['nodejs_als'],
      });
      expect(
        mockCloudflareAuth.mock.calls.filter(([, operation]) => operation.type === 'auth.whoami'),
      ).toHaveLength(1);
      expect(mockLogWarn).toHaveBeenCalledWith(
        'Cloudflare browser sign-in did not complete. Run `void cloudflare login` to try again.',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('persists skipped deployment setup without prompting for Void setup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          { name: 'existing-astro-app', private: true, dependencies: { astro: '^5.0.0' } },
          null,
          2,
        ) + '\n',
      );
      mockSelect.mockResolvedValueOnce('none').mockResolvedValueOnce('none');

      await runInitCommand(root);

      expect(JSON.parse(await readFile(join(root, '.void', 'project.json'), 'utf8'))).toEqual({
        platform: 'none',
      });
      expect(mockGetToken).not.toHaveBeenCalled();
      expect(mockListProjects).not.toHaveBeenCalled();
      expect(await pathExists(join(root, '.github', 'workflows', 'void-deploy.yml'))).toBe(false);
      expect(mockCloudflareAuth).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('defaults the database prompt to D1 when no database is configured', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            name: 'my-app',
            devDependencies: {
              void: '^0.0.1',
              vite: '^8.0.0',
            },
          },
          null,
          2,
        ) + '\n',
      );
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      const databasePrompt = mockSelect.mock.calls[0]?.[0];
      expect(databasePrompt.message).toBe('Choose a database setup for this project:');
      expect(databasePrompt.initialValue).toBe('sqlite');
      expect(databasePrompt.options).toEqual([
        {
          value: 'sqlite',
          label: 'D1 (SQLite)',
          hint: 'Zero-config and fully managed by Void; best for prototyping and read-heavy apps.',
        },
        {
          value: 'postgresql',
          label: 'PostgreSQL',
          hint: 'Bring your own Postgres via Hyperdrive; best for write-heavy apps, complex queries, or existing infra.',
        },
        {
          value: 'mysql',
          label: 'MySQL',
          hint: 'Bring your own MySQL via Hyperdrive; ideal for existing MySQL infrastructure and compatible providers.',
        },
        {
          value: 'none',
          label: 'No Database Yet',
          hint: 'Skip database setup for now. You can add D1, PostgreSQL, or MySQL later as your app grows.',
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('skips install after demo scaffold when node_modules/void is already populated (workspace subpackage)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      // Without a lockfile init falls back to npm, which rejects `workspace:` specs.
      await writeExistingViteApp(root, { void: 'workspace:../packages/void' });
      writeInstalledVoid(root);

      await runInitWithDemo(root);

      expect(installCalls()).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reports the migration after scaffolding a demo with --no-install and existing dependencies', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeExistingViteApp(root, { void: '^0.0.1' });
      writeInstalledVoid(root);
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

      await runInitCommand(root, parseInitArgs(['--no-install']));

      expect(drizzleGenerateCalls()).toHaveLength(0);
      expect(summaryMessages('→').join('\n')).toContain('db generate` to finish setup');
      expect(String(mockOutro.mock.calls.at(-1)?.[0])).toContain(
        'Follow the next steps to finish setup.',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('skips install after demo scaffold when void is hoisted at the workspace root (ancestor node_modules)', async () => {
    const wsroot = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      writeInstalledVoid(wsroot);
      const subpkgRoot = join(wsroot, 'subpkg');
      await writeExistingViteApp(subpkgRoot, { void: 'workspace:../packages/void' });

      await runInitWithDemo(subpkgRoot);

      expect(installCalls()).toHaveLength(0);
    } finally {
      await rm(wsroot, { recursive: true, force: true });
    }
  });

  it('runs install after demo scaffold when void resolves from an ancestor but the child package.json was mutated', async () => {
    // The parent is not a workspace root, so the child's own lockfile must
    // pick up the `void` dependency that init adds.
    const parentRoot = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      writeInstalledVoid(parentRoot);
      const childRoot = join(parentRoot, 'subpkg');
      await writeExistingViteApp(childRoot);
      await writeFile(join(childRoot, 'package-lock.json'), '{}\n');

      await runInitWithDemo(childRoot);

      await expectVoidDeclared(childRoot);
      expect(installCalls().length).toBeGreaterThan(0);
      expect(workspaceNotes()).toHaveLength(0);
    } finally {
      await rm(parentRoot, { recursive: true, force: true });
    }
  });

  it('skips install and starter migration in a fresh workspace subpackage', async () => {
    // Before the first workspace install, a leaf install rejects `workspace:`
    // specs and drizzle-kit cannot resolve `void/schema-d1`.
    const wsroot = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(join(wsroot, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
      const subpkgRoot = join(wsroot, 'packages', 'app');
      await writeExistingViteApp(subpkgRoot, { void: 'workspace:*' });

      await runInitWithDemo(subpkgRoot);

      expect(installCalls()).toHaveLength(0);
      expect(drizzleGenerateCalls()).toHaveLength(0);
      await expectVoidDeclared(subpkgRoot);
      const notes = workspaceNotes();
      expect(notes.length).toBeGreaterThan(0);
      const body = String(
        notes.find((call) => String(call[0]).includes('Scaffolded the starter demo'))?.[0] ?? '',
      );
      expect(body).toMatch(/Scaffolded the starter demo/);
      expect(body).toMatch(/void db generate/);
    } finally {
      await rm(wsroot, { recursive: true, force: true });
    }
  });

  it.each([
    { marker: 'npm', pattern: 'packages/*', subPath: 'packages/app', member: true },
    { marker: 'pnpm', pattern: './packages/*', subPath: 'packages/app', member: true },
    { marker: 'pnpm', pattern: 'packages/*-app', subPath: 'packages/my-app', member: true },
    { marker: 'pnpm', pattern: '{apps,packages}/*', subPath: 'packages/my-app', member: true },
    { marker: 'pnpm', pattern: '{apps,packages}/*', subPath: 'apps/my-app', member: true },
    { marker: 'npm', pattern: '{apps,packages}/*', subPath: 'apps/web', member: true },
    { marker: 'pnpm', pattern: 'packages/*', subPath: 'scratch/my-app', member: false },
    { marker: 'npm', pattern: 'packages/*', subPath: 'scratch/my-app', member: false },
    { marker: 'pnpm', pattern: 'packages/*-app', subPath: 'packages/other', member: false },
    { marker: 'pnpm', pattern: '{apps,packages}/*', subPath: 'other/my-app', member: false },
  ] as const)(
    'defers install and starter migration only for members ($marker `$pattern`, $subPath)',
    async ({ marker, pattern, subPath, member }) => {
      const wsroot = await mkdtemp(join(tmpdir(), 'void-init-'));
      try {
        if (marker === 'pnpm') {
          await writeFile(join(wsroot, 'pnpm-workspace.yaml'), `packages:\n  - '${pattern}'\n`);
        } else {
          await writeFile(
            join(wsroot, 'package.json'),
            JSON.stringify({ name: 'ws-root', private: true, workspaces: [pattern] }, null, 2) +
              '\n',
          );
        }
        const appRoot = join(wsroot, ...subPath.split('/'));
        await writeExistingViteApp(appRoot, { void: member ? 'workspace:*' : '^0.0.1' });
        if (!member) {
          await writeFile(join(appRoot, 'package-lock.json'), '{}\n');
        }

        await runInitWithDemo(appRoot);

        expect(installCalls().length > 0).toBe(!member);
        expect(drizzleGenerateCalls().length > 0).toBe(!member);
        expect(workspaceNotes().length > 0).toBe(member);
      } finally {
        await rm(wsroot, { recursive: true, force: true });
      }
    },
  );

  it('emits a lockfile-sync note when init adds void to a workspace subpackage with void hoisted', async () => {
    // The workspace lockfile must pick up the new `void` entry before the next frozen install.
    const wsroot = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(join(wsroot, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
      writeInstalledVoid(wsroot);
      const subpkgRoot = join(wsroot, 'packages', 'my-app');
      await writeExistingViteApp(subpkgRoot);

      await runInitWithDemo(subpkgRoot);

      await expectVoidDeclared(subpkgRoot);
      expect(installCalls()).toHaveLength(0);
      expect(drizzleGenerateCalls()).toHaveLength(0);
      const notes = workspaceNotes();
      expect(notes.length).toBeGreaterThan(0);
      const body = String(notes[0][0]);
      expect(body).toMatch(/lockfile/);
      expect(body).toMatch(/void db generate/);
    } finally {
      await rm(wsroot, { recursive: true, force: true });
    }
  });

  it('runs install after demo scaffold when node_modules/void is missing (fresh clone)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeExistingViteApp(root, { void: '^0.0.1' });
      await writeFile(join(root, 'package-lock.json'), '{}\n');

      await runInitWithDemo(root);

      const installs = installCalls();
      expect(installs.length).toBeGreaterThan(0);
      expect(installs[0][0]).toBe('npm');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['postgresql', 'pg', 'void/schema-pg'],
    ['mysql', 'mysql', 'void/schema-mysql'],
  ] as const)(
    'scaffolds the demo for the chosen %s database',
    async (dialect, configValue, schemaModule) => {
      const root = await mkdtemp(join(tmpdir(), 'void-init-'));
      try {
        await writeExistingViteApp(root, { void: '^0.0.1' });
        mockSelect.mockResolvedValueOnce(dialect);
        mockConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

        await runInitCommand(root);

        expect(readConfig(root).database).toBe(configValue);
        const schema = await readFile(join(root, 'db', 'schema.ts'), 'utf8');
        expect(schema).toContain(`from "${schemaModule}"`);
        expect(schema).not.toContain('void/schema-d1');
        expect(drizzleGenerateCalls()).toHaveLength(1);
        const drizzleConfig = JSON.parse(
          await readFile(join(root, '.void', 'drizzle.config.json'), 'utf8'),
        );
        expect(drizzleConfig.dialect).toBe(dialect);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ['db/schema.ts', 'Project already has a database schema, skipping demo'],
    ['src/demo.ts', 'Project already has src/demo.ts, skipping demo'],
  ])('keeps an existing %s and skips the whole demo', async (existingFile, message) => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeExistingViteApp(root, { void: '^0.0.1' });
      const authored = 'export const authored = "keep me";\n';
      await mkdir(join(root, existingFile, '..'), { recursive: true });
      await writeFile(join(root, existingFile), authored);
      mockConfirm.mockImplementation((options: { message?: string }) =>
        String(options.message).startsWith('Scaffold demo code?'),
      );

      await runInitCommand(root);

      expect(await readFile(join(root, existingFile), 'utf8')).toBe(authored);
      expect(mockLogInfo).toHaveBeenCalledWith(message);
      const prompts = mockConfirm.mock.calls.map(([options]) => String(options?.message));
      expect(prompts.some((prompt) => prompt.startsWith('Scaffold demo code?'))).toBe(false);
      await Promise.all(
        ['db/schema.ts', 'routes/api/posts.ts', 'src/demo.ts'].map(async (demoFile) => {
          if (demoFile !== existingFile) {
            expect(await pathExists(join(root, demoFile))).toBe(false);
          }
        }),
      );
      expect(drizzleGenerateCalls()).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('scaffolds every demo file in a project without a schema', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeExistingViteApp(root, { void: '^0.0.1' });

      await runInitWithDemo(root);

      await Promise.all(
        ['db/schema.ts', 'routes/api/posts.ts', 'src/demo.ts'].map(async (demoFile) => {
          expect(await pathExists(join(root, demoFile))).toBe(true);
        }),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('runs starter migration with injected PnP NODE_OPTIONS in a Yarn Berry PnP project', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeExistingViteApp(root, { void: '^0.0.1', packageManager: 'yarn@4.5.3' });
      await writeFile(join(root, 'yarn.lock'), '# yarn lockfile v1\n');

      const savedNodeOptions = process.env.NODE_OPTIONS;
      delete process.env.NODE_OPTIONS;

      mockSpawnSuccess((cwd) => {
        writeFileSync(join(cwd, '.pnp.cjs'), '// pnp stub\n');
        mkdirSync(join(cwd, '.yarn'), { recursive: true });
        writeFileSync(join(cwd, '.yarn', 'install-state.gz'), '');
      });

      try {
        await runInitWithDemo(root);
      } finally {
        if (savedNodeOptions === undefined) {
          delete process.env.NODE_OPTIONS;
        } else {
          process.env.NODE_OPTIONS = savedNodeOptions;
        }
      }

      expect(await pathExists(join(root, 'db', 'schema.ts'))).toBe(true);
      const installs = installCalls();
      expect(installs.length).toBeGreaterThan(0);
      expect(installs[0][0]).toBe('yarn');
      expect(await pathExists(join(root, '.pnp.cjs'))).toBe(true);

      const drizzleCalls = drizzleGenerateCalls();
      expect(drizzleCalls.length).toBeGreaterThan(0);
      const spawnOptions = drizzleCalls[0][2] as { env?: NodeJS.ProcessEnv };
      expect(spawnOptions.env).toBeDefined();
      expect(typeof spawnOptions.env!.NODE_OPTIONS).toBe('string');
      expect(spawnOptions.env!.NODE_OPTIONS).toContain('--require');
      expect(spawnOptions.env!.NODE_OPTIONS).toContain(
        JSON.stringify(toSlash(join(root, '.pnp.cjs'))),
      );
      expect(await pathExists(join(root, 'db', 'migrations', '0000_generated.sql'))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('runs starter migration in a Yarn 4 project with `.yarnrc.yml` but `nodeLinker: node-modules`', async () => {
    // `.yarnrc.yml` is not a PnP marker; only `.pnp.cjs` and `.pnp.loader.mjs` are.
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeExistingViteApp(root, { void: '^0.0.1', packageManager: 'yarn@4.5.3' });
      await writeFile(join(root, 'yarn.lock'), '# yarn lockfile v1\n');
      await writeFile(join(root, '.yarnrc.yml'), 'nodeLinker: node-modules\n');
      mockSpawnSuccess((cwd) => writeInstalledVoid(cwd));

      await runInitWithDemo(root);

      const installs = installCalls();
      expect(installs.length).toBeGreaterThan(0);
      expect(installs[0][0]).toBe('yarn');
      expect(await pathExists(join(root, '.pnp.cjs'))).toBe(false);
      expect(drizzleGenerateCalls().length).toBeGreaterThan(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    'keeps the workspace Vite+ toolchain for a new member (catalog: %s)',
    async (catalog) => {
      const wsroot = await mkdtemp(join(tmpdir(), 'void-init-vp-workspace-'));
      try {
        const pair = {
          'vite-plus': catalog ? 'catalog:tools' : '1.6.0',
          vite: catalog ? 'catalog:' : 'npm:@voidzero-dev/vite-plus-core@1.6.0',
        };
        await writeFile(
          join(wsroot, 'package.json'),
          JSON.stringify({ private: true, devDependencies: pair }),
        );
        await writeFile(
          join(wsroot, 'pnpm-workspace.yaml'),
          'packages: [packages/*]\ncatalog: { vite: "npm:@voidzero-dev/vite-plus-core@1.6.0" }\n' +
            'catalogs: { tools: { vite-plus: "1.6.0" } }\noverrides: { "vite@*": "npm:@voidzero-dev/vite-plus-core@1.6.0" }\n',
        );
        const member = join(wsroot, 'packages/app');
        await mkdir(member, { recursive: true });
        mockSelect.mockResolvedValueOnce('react').mockResolvedValueOnce('static');
        mockConfirm.mockResolvedValueOnce(false);
        await runInitCommand(member);
        expect(await pathExists(join(member, 'pages/index.tsx'))).toBe(true);
        expect(
          JSON.parse(await readFile(join(member, 'package.json'), 'utf8')).devDependencies,
        ).toMatchObject(pair);
        expect(await readFile(join(wsroot, 'pnpm-workspace.yaml'), 'utf8')).toContain(
          '"vite@*": "npm:@voidzero-dev/vite-plus-core@1.6.0"',
        );
        const pkg = JSON.parse(await readFile(join(member, 'package.json'), 'utf8'));
        expect(pkg).not.toHaveProperty('devEngines');
        expect(pkg).not.toHaveProperty('engines');
        expect(installCalls()).toHaveLength(0);
      } finally {
        await rm(wsroot, { recursive: true, force: true });
      }
    },
  );

  it('void init in an empty pnpm workspace subpackage skips leaf install and starter migration', async () => {
    const wsroot = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(join(wsroot, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
      const subpkgRoot = join(wsroot, 'packages', 'my-new-app');
      await mkdir(subpkgRoot, { recursive: true });

      mockSelect.mockResolvedValueOnce('vue').mockResolvedValueOnce('sqlite');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(subpkgRoot);

      const pkg = JSON.parse(await readFile(join(subpkgRoot, 'package.json'), 'utf8'));
      expect(pkg.devDependencies.void).toBeDefined();
      expect(pkg.devDependencies['@void/vue']).toBeDefined();
      expect(pkg.devDependencies.vite).toBe(SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES.vite);
      expect(pkg.overrides).toBeUndefined();
      const workspaceConfig = parseYaml(
        await readFile(join(wsroot, 'pnpm-workspace.yaml'), 'utf8'),
      );
      expect(workspaceConfig).not.toHaveProperty('overrides');
      expect(workspaceConfig).not.toHaveProperty('peerDependencyRules');
      expect(installCalls()).toHaveLength(0);
      expect(drizzleGenerateCalls()).toHaveLength(0);
      const notes = workspaceNotes();
      expect(notes.length).toBeGreaterThan(0);
      const body = String(notes[0][0]);
      expect(body).toMatch(/Scaffolded the Pages starter/);
      expect(body).toMatch(/void db generate/);
      expect(body).toContain(toSlash(wsroot));
      // The starter's own files stay hidden, but not the edit to the workspace root.
      expect(summaryMessages('✓')[0]).toEqual([
        'Created a Vue Pages starter with D1 (SQLite)',
        '~ ../../pnpm-workspace.yaml  approved builds',
      ]);
    } finally {
      await rm(wsroot, { recursive: true, force: true });
    }
  });

  it.each(
    (['pnpm', 'npm', 'bun', 'yarn'] as const).flatMap((manager) =>
      (['starter', 'existing'] as const).map((mode) => [manager, mode] as const),
    ),
  )('leaves the %s workspace root unchanged for a new %s member', async (manager, mode) => {
    const wsroot = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      const rootPackage: Record<string, unknown> = { name: 'root', private: true };
      if (manager === 'pnpm') {
        await writeFile(
          join(wsroot, 'pnpm-workspace.yaml'),
          'packages: [packages/*]\noverrides: { vite: "7.3.0" }\n',
        );
        await writeFile(join(wsroot, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
      } else {
        rootPackage.workspaces = ['packages/*'];
        rootPackage[manager === 'yarn' ? 'resolutions' : 'overrides'] = { vite: '7.3.0' };
        const lockfile = { npm: 'package-lock.json', bun: 'bun.lock', yarn: 'yarn.lock' }[manager];
        await writeFile(join(wsroot, lockfile), '');
      }
      if (manager === 'yarn') {
        await writeFile(join(wsroot, '.yarnrc.yml'), 'nodeLinker: pnp\n');
      }
      const rootPackageJson = JSON.stringify(rootPackage, null, 2) + '\n';
      await writeFile(join(wsroot, 'package.json'), rootPackageJson);
      await mkdir(join(wsroot, 'packages', 'web'), { recursive: true });
      await writeFile(
        join(wsroot, 'packages', 'web', 'package.json'),
        JSON.stringify({ name: 'web', devDependencies: { vitest: '^4.0.0' } }),
      );
      const subpkgRoot = join(wsroot, 'packages', 'my-new-app');
      await mkdir(subpkgRoot, { recursive: true });
      if (mode === 'existing') {
        await mkdir(join(subpkgRoot, 'src'));
        await writeFile(join(subpkgRoot, 'package.json'), JSON.stringify({ name: 'my-new-app' }));
        mockSelect.mockResolvedValueOnce('none');
        mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
      } else {
        mockSelect.mockResolvedValueOnce('react').mockResolvedValueOnce('static');
        mockConfirm.mockResolvedValueOnce(false);
      }

      await runInitCommand(subpkgRoot);

      const pkg = JSON.parse(await readFile(join(subpkgRoot, 'package.json'), 'utf8'));
      expect(pkg.devDependencies).toMatchObject(
        mode === 'starter'
          ? {
              vite: SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES.vite,
              'vite-plus': SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES['vite-plus'],
            }
          : { vite: voidPackageJson.peerDependencies.vite },
      );
      expect(pkg).not.toHaveProperty('overrides');
      expect(pkg).not.toHaveProperty('resolutions');
      expect(pkg).not.toHaveProperty('devEngines');
      expect(await readFile(join(wsroot, 'package.json'), 'utf8')).toBe(rootPackageJson);
      if (manager === 'pnpm') {
        const workspaceConfig = parseYaml(
          await readFile(join(wsroot, 'pnpm-workspace.yaml'), 'utf8'),
        );
        expect(workspaceConfig.overrides).toEqual({ vite: '7.3.0' });
        expect(workspaceConfig).not.toHaveProperty('peerDependencyRules');
      }
      if (manager === 'yarn') {
        expect(await readFile(join(wsroot, '.yarnrc.yml'), 'utf8')).toBe('nodeLinker: pnp\n');
      }
      expect(await pathExists(join(subpkgRoot, '.yarnrc.yml'))).toBe(false);
      expect(await pathExists(join(subpkgRoot, 'pnpm-workspace.yaml'))).toBe(false);
    } finally {
      await rm(wsroot, { recursive: true, force: true });
    }
  });

  it('keeps plain Vite for a new npm workspace package when the root pins a supported Vite', async () => {
    const wsroot = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(
        join(wsroot, 'package.json'),
        JSON.stringify({
          private: true,
          workspaces: ['packages/*'],
          overrides: { vite: '^8.0.10' },
        }),
      );
      await writeFile(join(wsroot, 'package-lock.json'), '{}');
      const member = join(wsroot, 'packages', 'api');
      await mkdir(join(member, 'src'), { recursive: true });
      await writeFile(join(member, 'package.json'), JSON.stringify({ name: 'api' }));
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(member);

      const pkg = JSON.parse(await readFile(join(member, 'package.json'), 'utf8'));
      expect(pkg.devDependencies).toEqual({ void: expect.any(String), vite: '^8.0.10' });
      expect(pkg.scripts).toEqual({ dev: 'vite', build: 'vite build' });
    } finally {
      await rm(wsroot, { recursive: true, force: true });
    }
  });

  it.each(['npm', 'bun', 'yarn', 'pnpm'] as const)(
    'keeps plain Vite when the %s project pins a supported Vite for every package',
    async (manager) => {
      const root = await mkdtemp(join(tmpdir(), 'void-init-'));
      try {
        const rootPackage: Record<string, unknown> = {
          name: 'existing-app',
          private: true,
          devDependencies: { vitest: '^4.0.0' },
        };
        if (manager === 'pnpm') {
          await writeFile(join(root, 'pnpm-workspace.yaml'), 'overrides: { vite: "^8.0.10" }\n');
          await writeFile(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
        } else {
          rootPackage[manager === 'yarn' ? 'resolutions' : 'overrides'] = { vite: '^8.0.10' };
          const lockfile = { npm: 'package-lock.json', bun: 'bun.lock', yarn: 'yarn.lock' }[
            manager
          ];
          await writeFile(join(root, lockfile), '');
        }
        await writeFile(join(root, 'package.json'), JSON.stringify(rootPackage, null, 2) + '\n');
        await mkdir(join(root, 'src'));
        mockSelect.mockResolvedValueOnce('none');
        mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

        await runInitCommand(root);

        const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
        expect(pkg.devDependencies).toEqual({
          vitest: '^4.0.0',
          void: expect.any(String),
          vite: '^8.0.10',
        });
        expect(pkg.scripts).toEqual({ dev: 'vite', build: 'vite build' });
        if (manager !== 'pnpm') {
          expect(pkg[manager === 'yarn' ? 'resolutions' : 'overrides']).toEqual({
            vite: '^8.0.10',
          });
        }
        expect(pkg).not.toHaveProperty('devEngines');
        expect(await readFile(join(root, 'vite.config.mts'), 'utf8')).toContain(
          'import { defineConfig } from "vite";',
        );
        expect(summaryMessages('→').join('\n')).not.toContain('Vite+ needs');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(
    (['pnpm', 'npm', 'bun', 'yarn'] as const).flatMap((manager) =>
      (['workspace root', 'standalone project'] as const).map((kind) => [manager, kind] as const),
    ),
  )(
    'adds plain Vite without changing %s Vite settings in an existing %s',
    async (manager, kind) => {
      const root = await mkdtemp(join(tmpdir(), 'void-init-'));
      try {
        const rootPackage: Record<string, unknown> = {
          name: 'root',
          private: true,
          devDependencies: { vitest: '^4.0.0' },
        };
        if (manager === 'pnpm') {
          await writeFile(
            join(root, 'pnpm-workspace.yaml'),
            (kind === 'workspace root' ? 'packages: [packages/*]\n' : '') +
              'overrides: { vite: "7.3.0" }\n',
          );
          await writeFile(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
        } else {
          if (kind === 'workspace root') {
            rootPackage.workspaces = ['packages/*'];
          }
          rootPackage[manager === 'yarn' ? 'resolutions' : 'overrides'] = { vite: '7.3.0' };
          const lockfile = { npm: 'package-lock.json', bun: 'bun.lock', yarn: 'yarn.lock' }[
            manager
          ];
          await writeFile(join(root, lockfile), '');
        }
        if (manager === 'yarn') {
          await writeFile(join(root, '.yarnrc.yml'), 'nodeLinker: pnp\n');
        }
        const workspaceConfig =
          manager === 'pnpm' ? await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8') : '';
        await writeFile(join(root, 'package.json'), JSON.stringify(rootPackage, null, 2) + '\n');
        await mkdir(join(root, 'src'));
        mockSelect.mockResolvedValueOnce('none');
        mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

        await runInitCommand(root);

        const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
        expect(pkg.devDependencies).toEqual({
          vitest: '^4.0.0',
          void: expect.any(String),
          vite: voidPackageJson.peerDependencies.vite,
        });
        expect(pkg.scripts).toEqual({ dev: 'vite', build: 'vite build' });
        expect(pkg).not.toHaveProperty('devEngines');
        if (manager === 'pnpm') {
          expect(await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8')).toContain(
            workspaceConfig,
          );
          expect(pkg).not.toHaveProperty('overrides');
        } else {
          expect(pkg[manager === 'yarn' ? 'resolutions' : 'overrides']).toEqual({ vite: '7.3.0' });
        }
        if (manager === 'yarn') {
          expect(await readFile(join(root, '.yarnrc.yml'), 'utf8')).toBe('nodeLinker: pnp\n');
        }
        expect(summaryMessages('→')).toContainEqual(VITE_PLUS_HINT);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    [
      'Vite+',
      { 'vite-plus': 'catalog:', vite: 'npm:@voidzero-dev/vite-plus-core@1.6.0' },
      { 'vite-plus': 'catalog:', vite: 'npm:@voidzero-dev/vite-plus-core@1.6.0' },
      'vp',
    ],
    ['plain Vite', { vite: '^7.1.0' }, { vite: voidPackageJson.peerDependencies.vite }, 'vite'],
    [
      'partial Vite+',
      { 'vite-plus': '^1.0.0' },
      { vite: voidPackageJson.peerDependencies.vite },
      'vite',
    ],
  ] as const)(
    'keeps the workspace %s for an existing member without its own Vite',
    async (_, rootDevDependencies, memberViteDependencies, bin) => {
      const wsroot = await mkdtemp(join(tmpdir(), 'void-init-'));
      try {
        await writeFile(join(wsroot, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
        await writeFile(
          join(wsroot, 'package.json'),
          JSON.stringify({ private: true, devDependencies: rootDevDependencies }),
        );
        const member = join(wsroot, 'packages', 'api');
        await mkdir(join(member, 'src'), { recursive: true });
        await writeFile(join(member, 'package.json'), JSON.stringify({ name: 'api' }));
        mockSelect.mockResolvedValueOnce('none');
        mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

        await runInitCommand(member);

        const pkg = JSON.parse(await readFile(join(member, 'package.json'), 'utf8'));
        expect(pkg.devDependencies).toEqual({
          void: expect.any(String),
          ...memberViteDependencies,
        });
        expect(pkg.scripts).toEqual({
          dev: bin === 'vp' ? 'vp dev' : 'vite',
          build: `${bin} build`,
        });
        expect(await readFile(join(member, 'vite.config.mts'), 'utf8')).toContain(
          `import { defineConfig } from "${bin === 'vp' ? 'vite-plus' : 'vite'}";`,
        );
      } finally {
        await rm(wsroot, { recursive: true, force: true });
      }
    },
  );

  it('keeps plain Vite in an existing project that already uses it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await mkdir(join(root, 'src'));
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'existing-app', devDependencies: { vite: '^8.0.0' } }),
      );
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      expect(pkg.scripts).toEqual({ dev: 'vite', build: 'vite build' });
      expect(pkg.devDependencies.vite).toBe('^8.0.0');
      expect(pkg.devDependencies).not.toHaveProperty('vite-plus');
      expect(pkg).not.toHaveProperty('overrides');
      expect(await readFile(join(root, 'vite.config.mts'), 'utf8')).toContain(
        'import { defineConfig } from "vite";',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('omits the `void db generate` follow-up in the workspace skip note AND outro for static starter mode', async () => {
    const wsroot = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(join(wsroot, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");

      const subpkgRoot = join(wsroot, 'packages', 'static-starter');
      await mkdir(subpkgRoot, { recursive: true });

      mockSelect.mockResolvedValueOnce('react').mockResolvedValueOnce('static');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(subpkgRoot);

      const notes = workspaceNotes();
      expect(notes.length).toBeGreaterThan(0);
      const body = String(notes[0][0]);
      expect(body).not.toMatch(/void db generate/);
      expect(body).toMatch(/Run your workspace install/);

      const outroCalls = mockOutro.mock.calls;
      expect(outroCalls.length).toBeGreaterThan(0);
      const outroText = String(outroCalls.at(-1)![0]);
      expect(outroText).not.toMatch(/void db generate/);
      expect(outroText).toMatch(/Run your workspace install/);

      expect(drizzleGenerateCalls()).toHaveLength(0);
    } finally {
      await rm(wsroot, { recursive: true, force: true });
    }
  });

  // GitHub reads workflows only from the repository root, even when a member
  // manages its own install.
  it.each(['member', 'local-lockfile', 'local-corepack-pin'] as const)(
    'skips GitHub Actions setup for `void init --github` in a workspace subpackage (%s)',
    async (shape) => {
      const wsroot = await mkdtemp(join(tmpdir(), 'void-init-'));
      try {
        await writeFile(join(wsroot, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");

        const subpkgRoot = join(wsroot, 'packages', `leaf-${shape}`);
        await mkdir(subpkgRoot, { recursive: true });
        const pkgBody: Record<string, unknown> = {
          name: `leaf-${shape}-sub`,
          private: true,
          type: 'module',
        };
        if (shape === 'local-corepack-pin') {
          pkgBody.packageManager = 'bun@1.1.42';
        }
        await writeFile(join(subpkgRoot, 'package.json'), JSON.stringify(pkgBody, null, 2) + '\n');
        if (shape === 'local-lockfile') {
          await writeFile(join(subpkgRoot, 'bun.lock'), '');
        }

        await runInitCommand(subpkgRoot, { github: true, tsconfig: false });

        const deployYmlPath = join(subpkgRoot, '.github', 'workflows', 'void-deploy.yml');
        expect(await pathExists(deployYmlPath)).toBe(false);
      } finally {
        await rm(wsroot, { recursive: true, force: true });
      }
    },
  );

  it('runs install (does NOT take the workspace skip path) for a starter init when the subpackage has a local `packageManager: bun@…` Corepack pin', async () => {
    const wsroot = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(join(wsroot, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");

      const subpkgRoot = join(wsroot, 'packages', 'leaf-bun');
      await mkdir(subpkgRoot, { recursive: true });
      await writeFile(
        join(subpkgRoot, 'package.json'),
        JSON.stringify(
          {
            name: 'leaf-bun-sub',
            private: true,
            type: 'module',
            packageManager: 'bun@1.1.42',
          },
          null,
          2,
        ) + '\n',
      );

      mockSelect.mockResolvedValueOnce('react').mockResolvedValueOnce('sqlite');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(subpkgRoot);

      const installs = installCalls();
      expect(installs.length).toBeGreaterThan(0);
      expect(installs[0][0]).toBe('vp');
      expect(
        JSON.parse(await readFile(join(subpkgRoot, 'package.json'), 'utf8')).packageManager,
      ).toBe('bun@1.1.42');
      expect(workspaceNotes()).toHaveLength(0);
    } finally {
      await rm(wsroot, { recursive: true, force: true });
    }
  });

  it('honors a local `package-lock.json` veto for a yarn-leaf nested under a pnpm workspace', async () => {
    const wsroot = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(join(wsroot, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");

      const subpkgRoot = join(wsroot, 'packages', 'leaf-managed');
      await mkdir(subpkgRoot, { recursive: true });
      await writeFile(join(subpkgRoot, 'package-lock.json'), '{}\n');

      mockSelect.mockResolvedValueOnce('vue').mockResolvedValueOnce('sqlite');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(subpkgRoot);

      expect(installCalls().length).toBeGreaterThan(0);
      expect(workspaceNotes()).toHaveLength(0);
    } finally {
      await rm(wsroot, { recursive: true, force: true });
    }
  });

  it('skips GitHub Actions setup when the workspace-subpackage skip path fires', async () => {
    const wsroot = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(join(wsroot, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");

      const subpkgRoot = join(wsroot, 'packages', 'gha-skip');
      await mkdir(subpkgRoot, { recursive: true });

      mockSelect.mockResolvedValueOnce('vue').mockResolvedValueOnce('sqlite');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

      await runInitCommand(subpkgRoot);

      const deployYmlPath = join(subpkgRoot, '.github', 'workflows', 'void-deploy.yml');
      expect(await pathExists(deployYmlPath)).toBe(false);
      expect(workspaceNotes().length).toBeGreaterThan(0);
    } finally {
      await rm(wsroot, { recursive: true, force: true });
    }
  });

  it('void init in an empty STANDALONE app (not a workspace subpackage) still runs install and starter migration', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      const appRoot = join(parent, 'my-app');
      await mkdir(appRoot, { recursive: true });

      mockSelect.mockResolvedValueOnce('react').mockResolvedValueOnce('sqlite');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(appRoot);

      expect(installCalls().length).toBeGreaterThan(0);
      expect(drizzleGenerateCalls().length).toBeGreaterThan(0);
      expect(workspaceNotes()).toHaveLength(0);
      expect(await listMigrationSqlFiles(appRoot)).toEqual(['0000_generated.sql']);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it('keeps the pnpm build policy and Corepack pin at the root of a pnpm workspace', async () => {
    // The member has no lockfile or pin, so `detectProjectState` reports npm;
    // pnpm still installs it from the workspace root.
    const wsroot = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(join(wsroot, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
      await writeFile(
        join(wsroot, 'package.json'),
        JSON.stringify(
          { name: 'workspace-root', private: true, packageManager: 'pnpm@^12.4.1' },
          null,
          2,
        ) + '\n',
      );

      const subpkgRoot = join(wsroot, 'packages', 'my-new-app');
      await mkdir(subpkgRoot, { recursive: true });

      mockSelect.mockResolvedValueOnce('vue').mockResolvedValueOnce('sqlite');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(subpkgRoot);

      const pkg = JSON.parse(await readFile(join(subpkgRoot, 'package.json'), 'utf8'));
      await expectPnpmAllowBuilds(wsroot);
      expect(pkg.pnpm).toBeUndefined();
      expect(pkg.packageManager).toBeUndefined();
    } finally {
      await rm(wsroot, { recursive: true, force: true });
    }
  });

  it('writes pnpm allowBuilds without adding a packageManager pin in a standalone pnpm project', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-init-'));
    try {
      await writeFile(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");

      mockSelect.mockResolvedValueOnce('vue').mockResolvedValueOnce('sqlite');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

      await runInitCommand(root);

      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      await expectPnpmAllowBuilds(root);
      expect(pkg.packageManager).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the existing pnpm build approvals when adding the Void defaults', async () => {
    const roots: Array<string> = [];
    const initWithWorkspaceYaml = async (yaml: string): Promise<string> => {
      const root = await mkdtemp(join(tmpdir(), 'void-init-'));
      roots.push(root);
      await writeExistingViteApp(root);
      await writeFile(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
      await writeFile(join(root, 'pnpm-workspace.yaml'), yaml);
      mockSelect.mockResolvedValueOnce('none');
      mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
      await runInitCommand(root);
      return await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8');
    };
    try {
      expect(
        await initWithWorkspaceYaml(
          'allowBuilds:\n  "@parcel/watcher": true\n  better-sqlite3: true\nonlyBuiltDependencies:\n  - bcrypt\n',
        ),
      ).toBe(
        'allowBuilds:\n  "@parcel/watcher": true\n  better-sqlite3: true\n  bcrypt: true\n  esbuild: true\n  sharp: true\n  workerd: true\n',
      );
      expect(await initWithWorkspaceYaml('onlyBuiltDependencies:\n- bcrypt\n')).toBe(
        'allowBuilds:\n  bcrypt: true\n  better-sqlite3: false\n  esbuild: true\n  sharp: true\n  workerd: true\n',
      );

      const flow = 'allowBuilds: {"@parcel/watcher": true}\n';
      expect(await initWithWorkspaceYaml(flow)).toBe(flow);
      expect(mockLogWarn).toHaveBeenCalledWith(expect.stringContaining('esbuild: true'));
    } finally {
      await Promise.all(
        roots.map(async (root) => {
          await rm(root, { recursive: true, force: true });
        }),
      );
    }
  });
});

describe('detectProjectState', () => {
  // Without a lockfile, an npm fallback would reject `workspace:` specs or write the wrong lockfile.
  it.each(['npm', 'pnpm', 'yarn', 'bun'] as const)(
    'detects %s from devEngines.packageManager when no lockfile is present',
    async (packageManager) => {
      await withTempDir(async (root) => {
        await writeFile(
          join(root, 'package.json'),
          JSON.stringify({ devEngines: { packageManager: { name: packageManager } } }, null, 2) +
            '\n',
        );
        expect(detectProjectState(root).packageManager).toBe(packageManager);
      });
    },
  );

  it('prefers package.json#packageManager over devEngines.packageManager', async () => {
    await withTempDir(async (root) => {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify(
          {
            packageManager: 'yarn@4.0.0',
            devEngines: { packageManager: { name: 'npm' } },
          },
          null,
          2,
        ) + '\n',
      );
      expect(detectProjectState(root).packageManager).toBe('yarn');
    });
  });

  it('prefers package.json#packageManager when no lockfile is present (pnpm)', async () => {
    await withTempDir(async (root) => {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'app', packageManager: 'pnpm@10.2.3' }, null, 2) + '\n',
      );
      expect(detectProjectState(root).packageManager).toBe('pnpm');
    });
  });

  it('prefers package.json#packageManager when no lockfile is present (yarn berry pin)', async () => {
    await withTempDir(async (root) => {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'app', packageManager: 'yarn@4.0.0' }, null, 2) + '\n',
      );
      expect(detectProjectState(root).packageManager).toBe('yarn');
    });
  });

  it('prefers package.json#packageManager when no lockfile is present (yarn classic pin)', async () => {
    await withTempDir(async (root) => {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'app', packageManager: 'yarn@1.22.22' }, null, 2) + '\n',
      );
      expect(detectProjectState(root).packageManager).toBe('yarn');
    });
  });

  it('prefers a committed yarn.lock over a Corepack yarn field', async () => {
    await withTempDir(async (root) => {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'app', packageManager: 'yarn@4.0.0' }, null, 2) + '\n',
      );
      await writeFile(join(root, 'yarn.lock'), '# yarn lockfile v1\n');
      expect(detectProjectState(root).packageManager).toBe('yarn');
    });
  });

  it('prefers package.json#packageManager when no lockfile is present (bun)', async () => {
    await withTempDir(async (root) => {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'app', packageManager: 'bun@1.1.0' }, null, 2) + '\n',
      );
      expect(detectProjectState(root).packageManager).toBe('bun');
    });
  });

  it('honors the Corepack integrity suffix on the packageManager field', async () => {
    await withTempDir(async (root) => {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'app', packageManager: 'pnpm@10.2.3+sha512.abcdef' }, null, 2) +
          '\n',
      );
      expect(detectProjectState(root).packageManager).toBe('pnpm');
    });
  });

  it('prefers a committed lockfile over the packageManager field', async () => {
    await withTempDir(async (root) => {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'app', packageManager: 'yarn@4.0.0' }, null, 2) + '\n',
      );
      await writeFile(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
      expect(detectProjectState(root).packageManager).toBe('pnpm');
    });
  });

  it('falls back to npm when neither lockfile nor packageManager field is present', async () => {
    await withTempDir(async (root) => {
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app' }, null, 2) + '\n');
      expect(detectProjectState(root).packageManager).toBe('npm');
    });
  });

  it('ignores unrecognized packageManager names', async () => {
    await withTempDir(async (root) => {
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: 'app', packageManager: 'cnpm@1.0.0' }, null, 2) + '\n',
      );
      expect(detectProjectState(root).packageManager).toBe('npm');
    });
  });

  it('treats pnpm-workspace.yaml as a pnpm signal when no lockfile is present', async () => {
    await withTempDir(async (root) => {
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app' }, null, 2) + '\n');
      await writeFile(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
      expect(detectProjectState(root).packageManager).toBe('pnpm');
    });
  });

  it('prefers a committed yarn.lock over pnpm-workspace.yaml', async () => {
    await withTempDir(async (root) => {
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'app' }, null, 2) + '\n');
      await writeFile(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
      await writeFile(join(root, 'yarn.lock'), '# yarn lockfile v1\n');
      expect(detectProjectState(root).packageManager).toBe('yarn');
    });
  });
});

describe('generateStarterMigration', () => {
  // Partial drizzle-kit output would make the next journal coherence check refuse.
  async function seedStarterSchema(root: string): Promise<void> {
    await mkdir(join(root, 'db'), { recursive: true });
    await writeFile(
      join(root, 'db', 'schema.ts'),
      'import { sqliteTable } from "void/schema-d1";\nexport const messages = sqliteTable("messages", {});\n',
    );
  }

  it('rolls back partial artifacts when drizzle-kit fails and migrations/ did not exist before', async () => {
    await withTempDirAsync(async (root) => {
      await seedStarterSchema(root);
      mockSpawnSync.mockImplementationOnce((command, args, options) => {
        const cwd = drizzleGenerateCwd(command, args, options);
        if (cwd) {
          const migrationsDir = join(cwd, 'db', 'migrations');
          const metaDir = join(migrationsDir, 'meta');
          mkdirSync(metaDir, { recursive: true });
          writeFileSync(
            join(metaDir, '_journal.json'),
            '{"version":"7","dialect":"sqlite","entries":[',
          );
          writeFileSync(join(metaDir, '0000_snapshot.json'), '{"partial":true');
          writeFileSync(join(migrationsDir, '0000_generated.sql'), '-- partially written sql\n');
        }
        return {
          status: 1,
          stdout: '',
          stderr: 'drizzle-kit: simulated crash',
        };
      });

      await expect(generateStarterMigration(root, 'sqlite')).rejects.toThrow(
        /Failed to generate the initial database migration/,
      );

      expect(await pathExists(join(root, 'db', 'migrations', 'meta', '_journal.json'))).toBe(false);
      expect(await pathExists(join(root, 'db', 'migrations', 'meta', '0000_snapshot.json'))).toBe(
        false,
      );
      if (await pathExists(join(root, 'db', 'migrations', 'meta'))) {
        expect(await readdir(join(root, 'db', 'migrations', 'meta'))).toEqual([]);
      }
      const sqlFiles = (await pathExists(join(root, 'db', 'migrations')))
        ? (await readdir(join(root, 'db', 'migrations'))).filter((f) => f.endsWith('.sql'))
        : [];
      expect(sqlFiles).toEqual([]);
    });
  });

  it('restores the journal and keeps prior entries when drizzle-kit fails and a journal existed before', async () => {
    await withTempDirAsync(async (root) => {
      await seedStarterSchema(root);
      const migrationsDir = join(root, 'db', 'migrations');
      const metaDir = join(migrationsDir, 'meta');
      await mkdir(metaDir, { recursive: true });

      const originalJournal =
        JSON.stringify(
          {
            version: '7',
            dialect: 'sqlite',
            entries: [{ idx: 0, version: '6', when: 0, tag: '0000_prev', breakpoints: true }],
          },
          null,
          2,
        ) + '\n';
      await writeFile(join(metaDir, '_journal.json'), originalJournal);
      await writeFile(
        join(metaDir, '0000_snapshot.json'),
        JSON.stringify({ version: '6', dialect: 'sqlite' }, null, 2) + '\n',
      );
      await writeFile(
        join(migrationsDir, '0000_prev.sql'),
        'CREATE TABLE existing (id INTEGER PRIMARY KEY);\n',
      );

      mockSpawnSync.mockImplementationOnce((command, args, options) => {
        const cwd = drizzleGenerateCwd(command, args, options);
        if (cwd) {
          const cwdMigrationsDir = join(cwd, 'db', 'migrations');
          const cwdMetaDir = join(cwdMigrationsDir, 'meta');
          writeFileSync(join(cwdMetaDir, '_journal.json'), '{"truncated":true');
          writeFileSync(join(cwdMetaDir, '0001_snapshot.json'), '{"new":"partial"');
          writeFileSync(join(cwdMigrationsDir, '0001_new.sql'), '-- half-written new migration\n');
        }
        return {
          status: 1,
          stdout: '',
          stderr: 'drizzle-kit: simulated crash',
        };
      });

      await expect(generateStarterMigration(root, 'sqlite')).rejects.toThrow(
        /Failed to generate the initial database migration/,
      );

      expect(await readFile(join(metaDir, '_journal.json'), 'utf8')).toBe(originalJournal);
      expect(await pathExists(join(metaDir, '0000_snapshot.json'))).toBe(true);
      expect(await pathExists(join(migrationsDir, '0000_prev.sql'))).toBe(true);
      expect(await pathExists(join(metaDir, '0001_snapshot.json'))).toBe(false);
      expect(await pathExists(join(migrationsDir, '0001_new.sql'))).toBe(false);
    });
  });

  // cmd.exe would split `C:\Program Files\nodejs\node.exe` and paths with spaces.
  it('runs drizzle-kit and the Yarn PnP probe without a shell on Windows', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
    try {
      await withTempDirAsync(async (root) => {
        await seedStarterSchema(root);
        await writeFile(join(root, '.pnp.cjs'), '// pnp stub\n');
        await mkdir(join(root, '.yarn'), { recursive: true });
        await writeFile(join(root, '.yarn', 'install-state.gz'), '');
        mockSpawnSync.mockReturnValue({ status: 0, stdout: '', stderr: '' });

        await generateStarterMigration(root, 'sqlite');
        expect(isVoidResolvableFrom(root)).toBe(true);

        const nodeSpawns = mockSpawnSync.mock.calls.filter(
          ([command]) => command === process.execPath,
        );
        expect(nodeSpawns.map(([, , options]) => Boolean(options.shell))).toEqual([false, false]);
      });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});
