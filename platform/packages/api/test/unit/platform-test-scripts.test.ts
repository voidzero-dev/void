import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vite-plus/test';

const repoRoot = resolve(fileURLToPath(new URL('../../../../..', import.meta.url)));
const scriptsDir = join(repoRoot, 'platform', 'scripts', 'test');
const tempDirs: Array<string> = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === 'win32')('platform/scripts/test/* smoke checks', () => {
  it('passes bash syntax checks on all scripts', () => {
    const scripts = readdirSync(scriptsDir).filter((file) => file.endsWith('.sh'));
    expect(scripts.length).toBeGreaterThan(0);
    for (const file of scripts) {
      execFileSync('bash', ['-n', join(scriptsDir, file)], { stdio: 'pipe' });
    }
  });

  it('generates .void-env with void-branch shims and unsets omitted env vars in init.sh', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'void-scripts-init-'));
    tempDirs.push(sandbox);
    const sandboxScripts = join(sandbox, 'platform', 'scripts', 'test');
    mkdirSync(sandboxScripts, { recursive: true });
    cpSync(scriptsDir, sandboxScripts, { recursive: true });

    execFileSync(
      'bash',
      [join(sandboxScripts, 'init.sh'), '--install', 'smoke-test', '--no-preview-overrides'],
      {
        cwd: sandbox,
        env: {
          PATH: process.env.PATH,
          HOME: sandbox,
          VOID_PLATFORM_REGISTRY_DIR: join(sandbox, 'empty-registry'),
        },
        stdio: 'pipe',
      },
    );

    const activateSh = readFileSync(join(sandbox, '.void-env', 'activate.sh'), 'utf8');
    const activateFish = readFileSync(join(sandbox, '.void-env', 'activate.fish'), 'utf8');
    expect(activateSh).toContain("export INSTALL='smoke-test'");
    expect(activateSh).toContain('unset CLOUDFLARE_ACCOUNT_ID');
    expect(activateSh).toContain('unset API');
    expect(activateSh).toContain('unset VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES');
    expect(activateSh).toContain('.void-env/bin');

    expect(activateFish).toContain("set -gx INSTALL 'smoke-test'");
    expect(activateFish).toContain('set -e CLOUDFLARE_ACCOUNT_ID');
    expect(activateFish).toContain('set -e API');
    expect(activateFish).toContain('set -e VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES');

    expect(existsSync(join(sandbox, '.void-env', 'bin', 'void-branch'))).toBe(true);
    expect(existsSync(join(sandbox, '.void-env', 'bin', 'void'))).toBe(true);
    expect(existsSync(join(sandbox, '.void-env', 'bin', 'void-branch-install'))).toBe(true);
    expect(existsSync(join(sandbox, '.void-env', 'bin', 'void-branch-uninstall'))).toBe(true);
  });

  it('install.sh defaults --workers-dev only when no domain or --resume flags are passed', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'void-scripts-install-'));
    tempDirs.push(sandbox);
    const sandboxScripts = join(sandbox, 'platform', 'scripts', 'test');
    mkdirSync(sandboxScripts, { recursive: true });
    cpSync(scriptsDir, sandboxScripts, { recursive: true });
    mkdirSync(join(sandbox, 'packages', 'void', 'dist', 'cli'), { recursive: true });
    mkdirSync(join(sandbox, 'packages', 'platform', 'dist', 'runtime'), { recursive: true });
    writeFileSync(
      join(sandbox, 'packages', 'void', 'dist', 'cli', 'cli.mjs'),
      'console.log(JSON.stringify(process.argv.slice(2)));\n',
    );

    const runInstall = (args: Array<string>): Array<string> => {
      const output = execFileSync(
        'bash',
        [join(sandboxScripts, 'install.sh'), '--no-build', ...args],
        {
          cwd: sandbox,
          env: {
            PATH: process.env.PATH,
            VOID_TEST_ENV: '1',
            ROOT: sandbox,
            RUNTIME: join(sandbox, 'packages', 'platform', 'dist', 'runtime'),
            INSTALL: 'smoke-test',
          },
          encoding: 'utf8',
        },
      );
      return JSON.parse(output.trim()) as Array<string>;
    };

    expect(runInstall([])).toContain('--workers-dev');
    expect(runInstall(['--resume'])).not.toContain('--workers-dev');
    expect(runInstall(['--application-domain', 'apps.example.com'])).not.toContain('--workers-dev');
    expect(runInstall(['--application-domain=apps.example.com'])).not.toContain('--workers-dev');
    expect(runInstall(['--zone', 'example.com'])).not.toContain('--workers-dev');
    expect(runInstall(['--dedicated-zone'])).not.toContain('--workers-dev');
  });

  it('deploy.sh pins VOID_API_URL to $INSTALL instead of inheriting an unrelated shell VOID_API_URL', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'void-scripts-deploy-'));
    tempDirs.push(sandbox);
    const sandboxScripts = join(sandbox, 'platform', 'scripts', 'test');
    mkdirSync(sandboxScripts, { recursive: true });
    cpSync(scriptsDir, sandboxScripts, { recursive: true });
    mkdirSync(join(sandbox, 'playground', 'demo-app'), { recursive: true });
    mkdirSync(join(sandbox, 'packages', 'void', 'dist', 'cli'), { recursive: true });
    mkdirSync(join(sandbox, 'packages', 'platform', 'dist', 'runtime'), { recursive: true });
    const logPath = join(sandbox, 'invocations.jsonl');
    writeFileSync(
      join(sandbox, 'packages', 'void', 'dist', 'cli', 'cli.mjs'),
      `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv: process.argv.slice(2), apiUrl: process.env.VOID_API_URL ?? null }) + '\\n');\n`,
    );

    execFileSync('bash', [join(sandboxScripts, 'deploy.sh'), 'demo-app', 'demo-proj'], {
      cwd: sandbox,
      env: {
        PATH: process.env.PATH,
        HOME: sandbox,
        VOID_TEST_ENV: '1',
        ROOT: sandbox,
        RUNTIME: join(sandbox, 'packages', 'platform', 'dist', 'runtime'),
        INSTALL: 'target-install',
        API: 'https://api-target.example.com',
        VOID_API_URL: 'https://wrong-platform.example.com',
        VOID_PLATFORM_REGISTRY_DIR: join(sandbox, 'empty-registry'),
      },
      stdio: 'pipe',
    });

    const invocations = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { argv: Array<string>; apiUrl: string | null });
    expect(invocations).toEqual([
      {
        argv: ['deploy', '--platform', 'void', '--project', 'demo-proj'],
        apiUrl: 'https://api-target.example.com',
      },
      {
        argv: ['project', 'status', '--project', 'demo-proj'],
        apiUrl: 'https://api-target.example.com',
      },
    ]);
  });
});
