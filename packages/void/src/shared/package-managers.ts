/**
 * Every package manager Void supports, and what Void needs to know about each.
 * To support another one, add its name to `packageManagerNames` and an entry to
 * `packageManagers`; detection, `void init` and `void deploy` read this table
 * instead of naming managers.
 *
 * Features that exist for one manager only (pnpm's `allowBuilds`, Yarn PnP)
 * live with the code that implements them.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'pathslash';
import type { Document } from 'yaml';

type JsonObject = Record<string, unknown>;

type WorkflowSetupContext = {
  root: string;
  /** The `node-version` lines for `actions/setup-node`. */
  nodeVersion: string;
};

type ViteOverrideContext = {
  /** The project's package.json, written by the caller afterwards. */
  pkg: JsonObject;
  /** The Vite core spec every Vite consumer must resolve to. */
  core: string;
  /** Edit a YAML file in the manager's config root, creating it when missing. */
  editYaml: (name: string, edit: (document: Document) => void) => void;
};

export type PackageManagerDefinition = {
  /** Lockfiles it writes. Any of them marks a directory as an install root. */
  lockfiles: ReadonlyArray<string>;
  /** A file that marks a workspace root as this manager's, before a lockfile exists. */
  workspaceFile?: string;
  /** The command that runs a package.json script. */
  runScript: (script: string) => string;
  /** The command that runs the project's installed `void` CLI. */
  voidRunner: string;
  /** Install arguments after `void init` changed the manifest: the lockfile must update. */
  initInstallArgs: ReadonlyArray<string>;
  /** The lockfile-respecting install a CI job runs. */
  ciInstall: string;
  /** The GitHub Actions steps that set up Node and this manager, indented as workflow steps. */
  workflowSetup: (context: WorkflowSetupContext) => string;
  /** Pin every Vite consumer in the project to the Vite+ core. */
  overrideVite: (context: ViteOverrideContext) => void;
};

/**
 * In detection order: when a directory has markers for several managers, the
 * first one listed here wins.
 */
export const packageManagerNames = ['pnpm', 'yarn', 'bun', 'npm'] as const;

export type PackageManager = (typeof packageManagerNames)[number];

export const packageManagers: Record<PackageManager, PackageManagerDefinition> = {
  pnpm: {
    lockfiles: ['pnpm-lock.yaml'],
    workspaceFile: 'pnpm-workspace.yaml',
    runScript: (script) => `pnpm ${script}`,
    voidRunner: 'pnpm exec void',
    // pnpm freezes the lockfile by default when it detects a CI host.
    initInstallArgs: ['install', '--no-frozen-lockfile'],
    ciInstall: 'pnpm install --frozen-lockfile',
    workflowSetup: ({ root, nodeVersion }) => `      - name: Select pnpm version
        id: pnpm
        shell: node {0}
        env:
          PNPM_FALLBACK: '${getPnpmFallback(root)}'
        run: |
          const { readFileSync, appendFileSync } = require('node:fs');
          const { packageManager, devEngines } = JSON.parse(readFileSync('package.json', 'utf8'));
          const manager = devEngines?.packageManager;
          const pinned = typeof packageManager === 'string' && packageManager.startsWith('pnpm@');
          if (!pinned && !(manager?.name === 'pnpm' && manager.version)) {
            appendFileSync(process.env.GITHUB_OUTPUT, 'version=' + process.env.PNPM_FALLBACK + '\\n');
          }
      - uses: pnpm/action-setup@v6
        with:
          version: \${{ steps.pnpm.outputs.version }}
      - uses: actions/setup-node@v6
        with:
          ${nodeVersion}
          cache: pnpm`,
    overrideVite: ({ core, editYaml }) => {
      editYaml('pnpm-workspace.yaml', (document) => {
        if (document.hasIn(['overrides', 'vite'])) {
          document.deleteIn(['overrides', 'vite']);
        }
        document.setIn(['overrides', 'vite@*'], core);
        document.setIn(['peerDependencyRules', 'allowedVersions', 'vite'], '*');
      });
    },
  },
  yarn: {
    lockfiles: ['yarn.lock'],
    runScript: (script) => `yarn ${script}`,
    voidRunner: 'yarn void',
    initInstallArgs: ['install'],
    ciInstall: 'yarn install --immutable',
    workflowSetup: ({ nodeVersion }) => `      - uses: actions/setup-node@v6
        with:
          ${nodeVersion}
          cache: yarn`,
    overrideVite: ({ pkg, core, editYaml }) => {
      pkg.resolutions = { ...(pkg.resolutions as JsonObject | undefined), vite: core };
      editYaml('.yarnrc.yml', (document) => {
        document.set('nodeLinker', 'node-modules');
      });
    },
  },
  bun: {
    lockfiles: ['bun.lock', 'bun.lockb'],
    runScript: (script) => `bun run ${script}`,
    voidRunner: 'bunx void',
    initInstallArgs: ['install'],
    ciInstall: 'bun install --frozen-lockfile',
    // bunx runs the CLI with the `node` on PATH, so pin a supported Node too.
    workflowSetup: ({ nodeVersion }) => `      - uses: oven-sh/setup-bun@v2
      - uses: actions/setup-node@v6
        with:
          ${nodeVersion}`,
    overrideVite: ({ pkg, core }) => {
      pkg.overrides = { ...(pkg.overrides as JsonObject | undefined), vite: core };
    },
  },
  npm: {
    lockfiles: ['package-lock.json', 'npm-shrinkwrap.json'],
    runScript: (script) => `npm run ${script}`,
    voidRunner: 'npx void',
    initInstallArgs: ['install'],
    ciInstall: 'npm ci',
    workflowSetup: ({ nodeVersion }) => `      - uses: actions/setup-node@v6
        with:
          ${nodeVersion}
          cache: npm`,
    overrideVite: ({ pkg }) => {
      // `$vite` is npm's reference to the project's own `vite` dependency.
      pkg.overrides = { ...(pkg.overrides as JsonObject | undefined), vite: '$vite' };
    },
  },
};

/** The manager a project uses when nothing says otherwise. */
export const DEFAULT_PACKAGE_MANAGER: PackageManager = 'npm';

const definitions: Array<[PackageManager, PackageManagerDefinition]> = packageManagerNames.map(
  (name) => [name, packageManagers[name]],
);

/** Every lockfile name any supported manager writes. */
export const lockfileNames: ReadonlyArray<string> = definitions.flatMap(
  ([, definition]) => definition.lockfiles,
);

/** Every file that marks a workspace root as one manager's. */
export const workspaceFileNames: ReadonlyArray<string> = definitions.flatMap(
  ([, definition]) => definition.workspaceFile ?? [],
);

export function isPackageManager(name: unknown): name is PackageManager {
  return typeof name === 'string' && Object.hasOwn(packageManagers, name);
}

/** The manager whose lockfile is in `dir`. */
export function lockfilePackageManager(dir: string): PackageManager | undefined {
  return definitions.find(([, definition]) =>
    definition.lockfiles.some((name) => existsSync(join(dir, name))),
  )?.[0];
}

/** The manager whose workspace file is in `dir`. */
export function workspaceFilePackageManager(dir: string): PackageManager | undefined {
  return definitions.find(
    ([, definition]) =>
      definition.workspaceFile !== undefined && existsSync(join(dir, definition.workspaceFile)),
  )?.[0];
}

/** The manager with a lockfile or workspace file in `dir`. */
export function markerPackageManager(dir: string): PackageManager | undefined {
  return definitions.find(([, definition]) =>
    [...definition.lockfiles, definition.workspaceFile].some(
      (name) => name !== undefined && existsSync(join(dir, name)),
    ),
  )?.[0];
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

function parsePackageManagerName(raw: unknown): PackageManager | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  // Corepack spec: "name@version[+sha.<hash>]".
  const name = raw.split('@', 1)[0]?.trim();
  return isPackageManager(name) ? name : undefined;
}

/** Use the major that wrote the lockfile when the checked-out project has no pnpm pin. */
export function getPnpmFallback(root: string): string {
  try {
    const modules = readFileSync(join(root, 'node_modules', '.modules.yaml'), 'utf8');
    const major = /^[ \t]*"?packageManager"?:[ \t]*"?pnpm@(\d+)\./m.exec(modules)?.[1];
    if (major) {
      return major;
    }
  } catch {
    // pnpm has not installed this project.
  }
  return 'latest';
}
