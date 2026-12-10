import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'pathslash';

export type PM = 'npm' | 'pnpm' | 'yarn' | 'bun' | 'aube';

export function detectPM(installDir = import.meta.dirname): PM {
  // aube create installs the scaffolder with dlx but doesn't set a user agent.
  // Its installed lockfile stays next to the modules for both linker layouts.
  for (let dir = installDir; dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, '.aube-lock.yaml'))) {
      return 'aube';
    }
  }
  const agent = process.env.npm_config_user_agent;
  if (agent) {
    if (agent.startsWith('pnpm/')) {
      return 'pnpm';
    }
    if (agent.startsWith('yarn/')) {
      return 'yarn';
    }
    if (agent.startsWith('bun/')) {
      return 'bun';
    }
    if (agent.startsWith('aube/')) {
      return 'aube';
    }
  }
  return 'npm';
}

function isYarnClassic(userAgent = process.env.npm_config_user_agent): boolean {
  return /^yarn\/1(?:\.|$)/.test(userAgent ?? '');
}

/** Run the matching Void CLI without adding it to the generated project. */
export function pmDlx(pm: PM, version: string): ReadonlyArray<string> {
  const pkg = `void@${version}`;
  switch (pm === 'yarn' && isYarnClassic() ? 'npm' : pm) {
    case 'npm':
      return ['npm', 'exec', '--yes', `--package=${pkg}`, '--', 'void'];
    case 'pnpm': {
      const userAgent = process.env.npm_config_user_agent ?? '';
      const major = Number(/^pnpm\/(\d+)\./.exec(userAgent)?.[1]);
      // pnpm 12 asks about transitive builds before running Void. Apply the
      // existing approvals for these CLI dependencies only in the dlx cache.
      return major >= 12
        ? ['pnpm', 'dlx', '--allow-build=esbuild', '--allow-build=workerd', pkg]
        : ['pnpm', 'dlx', pkg];
    }
    case 'yarn':
      return ['yarn', 'dlx', pkg];
    case 'bun':
      return ['bunx', pkg];
    case 'aube':
      return ['aube', 'dlx', pkg];
  }
}

export function pmInitCommand(
  pm: PM,
  version: string,
  initArgs: ReadonlyArray<string>,
): ReadonlyArray<string> {
  return [...pmDlx(pm, version), 'init', ...initArgs];
}

export type InitCommandRunner = (
  argv: ReadonlyArray<string>,
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
) => Promise<void>;

export function runVoidInit(
  pm: PM,
  version: string,
  initArgs: ReadonlyArray<string>,
  cwd: string,
  runner: InitCommandRunner = run,
): Promise<void> {
  return runner(pmInitCommand(pm, version, initArgs), cwd, {
    VOID_PACKAGE_MANAGER: pm,
  });
}

function run(
  argv: ReadonlyArray<string>,
  cwd?: string,
  env: NodeJS.ProcessEnv = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const [cmd, ...args] = argv;
    // On Windows the package-manager entry points (npm, npx, pnpm, yarn, bunx)
    // are .cmd/.ps1 shims that spawn() cannot resolve without a shell, so it
    // throws ENOENT. Enable a shell only on win32; every arg here is a fixed
    // literal or a plain flag checked by parseCreateArgs, so there is no
    // injection surface.
    const child = spawn(cmd, args, {
      stdio: 'inherit',
      cwd,
      env: { ...process.env, ...env },
      shell: process.platform === 'win32',
    });
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`create-void: '${cmd}' exited with code ${code}.`));
      }
    });
    child.on('error', reject);
  });
}
