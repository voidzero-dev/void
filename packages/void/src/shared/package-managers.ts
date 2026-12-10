/**
 * Every package manager Void supports, and what Void needs to know about each.
 * To support another one, add its name to `PACKAGE_MANAGER_NAMES` and an entry to
 * `PACKAGE_MANAGERS`; detection, `void init` and `void deploy` read this table
 * instead of naming managers.
 *
 * Features that exist for one manager only (pnpm's `allowBuilds`, Yarn PnP)
 * live with the code that implements them.
 */
import { existsSync } from 'node:fs';
import { join } from 'pathslash';

/** Stands for the Vite+ core spec in a `ConfigEdit`; `void init` knows the version. */
export const VITE_PLUS_CORE: unique symbol = Symbol('vite-plus-core');

/** One setting to write while configuring a project. */
export type ConfigEdit = {
  /** `package.json`, or a YAML file beside it. */
  file: string;
  /** The keys that lead to the setting. */
  path: ReadonlyArray<string>;
  /** The value to write, or `null` to remove the setting. */
  value: string | typeof VITE_PLUS_CORE | null;
};

export type PackageManagerDefinition = {
  /** Lockfiles it writes. Any of them marks a directory as an install root. */
  lockfiles: ReadonlyArray<string>;
  /** A file that marks a workspace root as this manager's, before a lockfile exists. */
  workspaceFile?: string;
  /**
   * It installs from other managers' lockfiles in place, so such a lockfile does
   * not rule it out: a package.json pin for it wins over the lockfile.
   */
  readsOtherLockfiles?: boolean;
  /** The command that runs a package.json script. */
  runScript: (script: string) => string;
  /** The command that runs the project's installed `void` CLI. */
  voidRunner: string;
  /** Whether Vite+ can run it, so that `vp install` installs a project that uses Vite+. */
  vitePlusInstall: boolean;
  /** Install arguments after `void init` changed the manifest: the lockfile must update. */
  initInstallArgs: ReadonlyArray<string>;
  /** The lockfile-respecting install a CI job runs. */
  ciInstall: string;
  /** The GitHub Action that installs it. Absent when `actions/setup-node` already provides it. */
  setupAction?: string;
  /** The `cache` input of `actions/setup-node`. Absent when that action cannot cache its store. */
  setupNodeCache?: string;
  /** The settings that pin every Vite consumer in the project to the Vite+ core, in order. */
  viteOverride: ReadonlyArray<ConfigEdit>;
};

/**
 * In detection order: when a directory has markers for several managers, the
 * first one listed here wins.
 */
export const PACKAGE_MANAGER_NAMES = ['aube', 'pnpm', 'yarn', 'bun', 'npm'] as const;

export type PackageManager = (typeof PACKAGE_MANAGER_NAMES)[number];

export const PACKAGE_MANAGERS: Record<PackageManager, PackageManagerDefinition> = {
  aube: {
    // Written only for a project that has no other lockfile.
    lockfiles: ['aube-lock.yaml'],
    workspaceFile: 'aube-workspace.yaml',
    readsOtherLockfiles: true,
    runScript: (script) => `aube run ${script}`,
    voidRunner: 'aube exec void',
    vitePlusInstall: false,
    // Like pnpm, aube freezes the lockfile by default when it detects a CI host.
    initInstallArgs: ['install', '--no-frozen-lockfile'],
    ciInstall: 'aube ci',
    setupAction: 'jdx/aube-action@v1',
    // package.json applies whichever workspace file the project keeps.
    viteOverride: [{ file: 'package.json', path: ['overrides', 'vite'], value: VITE_PLUS_CORE }],
  },
  pnpm: {
    lockfiles: ['pnpm-lock.yaml'],
    workspaceFile: 'pnpm-workspace.yaml',
    runScript: (script) => `pnpm ${script}`,
    voidRunner: 'pnpm exec void',
    vitePlusInstall: true,
    // pnpm freezes the lockfile by default when it detects a CI host.
    initInstallArgs: ['install', '--no-frozen-lockfile'],
    ciInstall: 'pnpm install --frozen-lockfile',
    setupAction: 'pnpm/action-setup@v6',
    setupNodeCache: 'pnpm',
    viteOverride: [
      // `vite@*` also reaches the Vite a dependency asks for; it replaces a plain `vite` entry.
      { file: 'pnpm-workspace.yaml', path: ['overrides', 'vite'], value: null },
      { file: 'pnpm-workspace.yaml', path: ['overrides', 'vite@*'], value: VITE_PLUS_CORE },
      {
        file: 'pnpm-workspace.yaml',
        path: ['peerDependencyRules', 'allowedVersions', 'vite'],
        value: '*',
      },
    ],
  },
  yarn: {
    lockfiles: ['yarn.lock'],
    runScript: (script) => `yarn ${script}`,
    voidRunner: 'yarn void',
    vitePlusInstall: true,
    initInstallArgs: ['install'],
    ciInstall: 'yarn install --immutable',
    setupNodeCache: 'yarn',
    viteOverride: [
      { file: 'package.json', path: ['resolutions', 'vite'], value: VITE_PLUS_CORE },
      { file: '.yarnrc.yml', path: ['nodeLinker'], value: 'node-modules' },
    ],
  },
  bun: {
    lockfiles: ['bun.lock', 'bun.lockb'],
    runScript: (script) => `bun run ${script}`,
    voidRunner: 'bunx void',
    vitePlusInstall: true,
    initInstallArgs: ['install'],
    ciInstall: 'bun install --frozen-lockfile',
    setupAction: 'oven-sh/setup-bun@v2',
    viteOverride: [{ file: 'package.json', path: ['overrides', 'vite'], value: VITE_PLUS_CORE }],
  },
  npm: {
    lockfiles: ['package-lock.json', 'npm-shrinkwrap.json'],
    runScript: (script) => `npm run ${script}`,
    voidRunner: 'npx void',
    vitePlusInstall: true,
    initInstallArgs: ['install'],
    ciInstall: 'npm ci',
    setupNodeCache: 'npm',
    // `$vite` is npm's reference to the project's own `vite` dependency.
    viteOverride: [{ file: 'package.json', path: ['overrides', 'vite'], value: '$vite' }],
  },
};

/** The manager a project uses when nothing says otherwise. */
export const DEFAULT_PACKAGE_MANAGER: PackageManager = 'npm';

/** Every lockfile name any supported manager writes. */
export const LOCKFILE_NAMES: ReadonlyArray<string> = PACKAGE_MANAGER_NAMES.flatMap(
  (name) => PACKAGE_MANAGERS[name].lockfiles,
);

/** Every file that marks a workspace root as one manager's. */
export const WORKSPACE_FILE_NAMES: ReadonlyArray<string> = PACKAGE_MANAGER_NAMES.flatMap(
  (name) => PACKAGE_MANAGERS[name].workspaceFile ?? [],
);

export function isPackageManager(name: unknown): name is PackageManager {
  return typeof name === 'string' && Object.hasOwn(PACKAGE_MANAGERS, name);
}

/** The first manager, in detection order, with one of its `files` in `dir`. */
function findByFile(
  dir: string,
  files: (definition: PackageManagerDefinition) => ReadonlyArray<string>,
): PackageManager | undefined {
  return PACKAGE_MANAGER_NAMES.find((name) =>
    files(PACKAGE_MANAGERS[name]).some((file) => existsSync(join(dir, file))),
  );
}

function workspaceFiles(definition: PackageManagerDefinition): ReadonlyArray<string> {
  return definition.workspaceFile === undefined ? [] : [definition.workspaceFile];
}

/** The manager whose lockfile is in `dir`. */
export function lockfilePackageManager(dir: string): PackageManager | undefined {
  return findByFile(dir, (definition) => definition.lockfiles);
}

/** The manager whose workspace file is in `dir`. */
export function workspaceFilePackageManager(dir: string): PackageManager | undefined {
  return findByFile(dir, workspaceFiles);
}

/** The manager with a lockfile or workspace file in `dir`. */
export function markerPackageManager(dir: string): PackageManager | undefined {
  return findByFile(dir, (definition) => [...definition.lockfiles, ...workspaceFiles(definition)]);
}

/**
 * Whether `dir` has its own package-manager lockfile, i.e. it is an install
 * root: workspace members share the root lockfile. `packageManager` is not a
 * signal, because a Yarn workspace member may pin it and still resolve through
 * the root's `.pnp.cjs`.
 */
export function hasLocalLockfile(dir: string): boolean {
  return lockfilePackageManager(dir) !== undefined;
}

/** The manager a package.json pins in `packageManager` or `devEngines.packageManager`. */
export function parsePackageManagerField(pkg: unknown): PackageManager | undefined {
  if (!pkg || typeof pkg !== 'object') {
    return undefined;
  }
  const packageJson = pkg as {
    packageManager?: unknown;
    devEngines?: { packageManager?: unknown };
  };
  const packageManager = parsePackageManagerName(packageJson.packageManager);
  if (packageManager) {
    return packageManager;
  }

  const devEnginesPackageManager = packageJson.devEngines?.packageManager;
  if (
    devEnginesPackageManager &&
    typeof devEnginesPackageManager === 'object' &&
    !Array.isArray(devEnginesPackageManager)
  ) {
    return parsePackageManagerName((devEnginesPackageManager as { name?: unknown }).name);
  }
  return undefined;
}

/**
 * The manager a package.json pins, when it installs from other managers'
 * lockfiles. Check it before the lockfile, which then does not say who installs.
 */
export function lockfileSharingPin(pkg: unknown): PackageManager | undefined {
  const pinned = parsePackageManagerField(pkg);
  return pinned !== undefined && PACKAGE_MANAGERS[pinned].readsOtherLockfiles ? pinned : undefined;
}

function parsePackageManagerName(raw: unknown): PackageManager | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  // Corepack spec: "name@version[+sha.<hash>]".
  const name = raw.split('@', 1)[0]?.trim();
  return isPackageManager(name) ? name : undefined;
}
