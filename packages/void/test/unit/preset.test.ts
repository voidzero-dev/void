import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { toSlash } from 'pathslash';
import { describe, expect, it, beforeEach, afterEach } from 'vite-plus/test';
import { execAsync } from '../../../../test/child-process.ts';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { resolveCloudflareStaticPreset } from '../../src/cli/deploy-cloudflare-static.ts';
import {
  detectPreset,
  findBackendSources,
  formatProjectCommand,
  hasBackendFiles,
  resolveProjectCommand,
} from '../../src/cli/preset.ts';
import type { VoidConfig } from '../../src/config.ts';

const TMP = await packageFixturePath(import.meta.dirname, '.tmp-preset');

async function setupProject(opts: {
  pkg?: Record<string, unknown>;
  dirs?: Array<string>;
  files?: Record<string, string>;
}): Promise<string> {
  await mkdir(TMP, { recursive: true });
  if (opts.pkg) {
    await writeFile(join(TMP, 'package.json'), JSON.stringify(opts.pkg));
  }
  await Promise.all(
    (opts.dirs ?? []).map(async (dir) => {
      await mkdir(join(TMP, dir), { recursive: true });
    }),
  );
  await Promise.all(
    Object.entries(opts.files ?? {}).map(async ([name, content]) => {
      await mkdir(join(TMP, name, '..'), { recursive: true });
      await writeFile(join(TMP, name), content);
    }),
  );
  return TMP;
}

beforeEach(async () => {
  await rm(TMP, { recursive: true, force: true });
});

afterEach(async () => {
  await rm(TMP, { recursive: true, force: true });
});

describe('detectPreset', () => {
  it('returns explicit dir preset with --dir flag', async () => {
    const root = await setupProject({});
    const result = detectPreset(root, { dir: 'public' });
    expect(result).toEqual({
      buildCommand: null,
      outputDir: toSlash(resolve(root, 'public')),
      appType: 'static',
    });
  });

  it('returns SPA mode when --dir and --spa are combined', async () => {
    const root = await setupProject({});
    const result = detectPreset(root, { dir: 'build', spa: true });
    expect(result).toEqual({
      buildCommand: null,
      outputDir: toSlash(resolve(root, 'build')),
      appType: 'spa',
    });
  });

  it('detects VitePress (root .vitepress)', async () => {
    const root = await setupProject({
      pkg: { devDependencies: { vitepress: '^1.0.0' } },
      dirs: ['.vitepress'],
    });
    const result = detectPreset(root);
    expect(result).toEqual({
      buildCommand: 'vitepress build',
      outputDir: toSlash(resolve(root, '.vitepress/dist')),
      appType: 'static',
    });
  });

  it('detects VitePress (docs/ subdir)', async () => {
    const root = await setupProject({
      pkg: { devDependencies: { vitepress: '^1.0.0' } },
      dirs: ['docs/.vitepress'],
    });
    const result = detectPreset(root);
    expect(result).toEqual({
      buildCommand: 'vitepress build docs',
      outputDir: toSlash(resolve(root, 'docs/.vitepress/dist')),
      appType: 'static',
    });
  });

  it('detects Docusaurus', async () => {
    const root = await setupProject({
      pkg: { dependencies: { '@docusaurus/core': '^3.0.0' } },
    });
    const result = detectPreset(root);
    expect(result).toEqual({
      buildCommand: 'docusaurus build',
      outputDir: toSlash(resolve(root, 'build')),
      appType: 'static',
    });
  });

  it.each(['routes', 'crons', 'middleware', 'pages', 'queues'])(
    'returns null when %s/ dir exists (backend files)',
    async (dir) => {
      const root = await setupProject({
        pkg: { dependencies: { vite: '^6.0.0' } },
        dirs: [dir],
      });
      expect(detectPreset(root)).toBeNull();
    },
  );

  it('detects plain Vite SPA (no backend files)', async () => {
    const root = await setupProject({
      pkg: { dependencies: { vite: '^6.0.0' } },
    });
    const result = detectPreset(root);
    expect(result).toEqual({
      buildCommand: 'vite build',
      outputDir: toSlash(resolve(root, 'dist')),
      appType: 'spa',
    });
  });

  it('prefers the project build script for plain Vite SPAs', async () => {
    const root = await setupProject({
      pkg: {
        dependencies: { vite: '^6.0.0' },
        scripts: { build: 'vite build && node scripts/postbuild.js' },
      },
      files: { 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" },
    });
    const result = detectPreset(root);
    expect(result).toEqual({
      buildCommand: 'pnpm build',
      outputDir: toSlash(resolve(root, 'dist')),
      appType: 'spa',
    });
  });

  it('detects Vite+ SPA (no backend files)', async () => {
    const root = await setupProject({
      pkg: { devDependencies: { 'vite-plus': '^1.0.0' } },
    });
    const result = detectPreset(root);
    expect(result).toEqual({
      buildCommand: 'vp build',
      outputDir: toSlash(resolve(root, 'dist')),
      appType: 'spa',
    });
  });

  // voidPlugin() splits the build into dist/client and dist/ssr. Uploading dist
  // published the server bundle, its source map and wrangler.json, and left /
  // without an index.html.
  it('uploads only dist/client for a Vite app built with void and no backend', async () => {
    const root = await setupProject({
      pkg: { devDependencies: { 'vite-plus': '^1.0.0', void: '^0.5.0' } },
      files: {
        'index.html': '<html></html>',
        'main.js': '',
        'vite.config.ts':
          "import { defineConfig } from 'vite-plus';\nimport { voidPlugin } from 'void';\nexport default defineConfig({ plugins: [voidPlugin()] });\n",
      },
    });
    expect(detectPreset(root)).toEqual({
      buildCommand: 'vp build',
      outputDir: toSlash(resolve(root, 'dist/client')),
      isVoidBuild: true,
      appType: 'spa',
    });
  });

  it('uses the same config as Vite when both JavaScript and TypeScript configs exist', async () => {
    const root = await setupProject({
      pkg: { devDependencies: { vite: '^6.0.0', void: '^0.5.0' } },
      files: {
        'index.html': '<html></html>',
        'vite.config.js': 'export default {};',
        'vite.config.ts':
          "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
      },
    });
    expect(detectPreset(root)?.outputDir).toBe(toSlash(resolve(root, 'dist')));
  });

  // `void` installed only for its CLI: the build is plain Vite and writes dist.
  it('keeps dist for a Vite app that installs void without voidPlugin()', async () => {
    for (const config of [
      null,
      "import { defineConfig } from 'vite';\nexport default defineConfig({});\n",
    ]) {
      const root = await setupProject({
        pkg: { devDependencies: { vite: '^6.0.0', void: '^0.5.0' } },
        files: { 'index.html': '<html></html>', ...(config ? { 'vite.config.ts': config } : {}) },
      });
      expect(detectPreset(root)?.outputDir).toBe(toSlash(resolve(root, 'dist')));
    }
  });

  it('uses dist/client for a configured static app built with void', async () => {
    const root = await setupProject({
      pkg: { dependencies: { vite: '^6.0.0', void: '^0.5.0' } },
      files: {
        'vite.config.ts':
          "import { voidPlugin } from 'void';\nexport default { plugins: [voidPlugin()] };\n",
      },
    });
    const config = { inference: { appType: 'spa' } } as VoidConfig;
    expect(resolveCloudflareStaticPreset(root, config, {})?.outputDir).toBe(
      toSlash(resolve(root, 'dist/client')),
    );
  });

  it('detects pre-built dist/index.html as static', async () => {
    const root = await setupProject({
      files: { 'dist/index.html': '<html></html>' },
    });
    const result = detectPreset(root);
    expect(result).toEqual({
      buildCommand: null,
      outputDir: toSlash(resolve(root, 'dist')),
      appType: 'static',
    });
  });

  it('detects root index.html as static', async () => {
    const root = await setupProject({
      files: { 'index.html': '<html></html>' },
    });
    const result = detectPreset(root);
    expect(result).toEqual({
      buildCommand: null,
      outputDir: root,
      appType: 'static',
    });
  });

  it('returns null when no build tool and no output found', async () => {
    const root = await setupProject({
      pkg: { name: 'empty' },
    });
    const result = detectPreset(root);
    expect(result).toBeNull();
  });
});

// SSG detection (step 2) runs BEFORE the `hasBackendFiles` check (step 3), so an
// SSG repo that also has `routes/` / `middleware/` / `crons/` / `queues/` /
// `pages/` / an SSR entry returns a pure static preset and the backend is
// dropped with no diagnostic at all. `strictBackend` makes the ambiguous case
// loud — but only on the UNCONFIGURED auto-detect path, because `--dir` and a
// configured `inference.appType` are the user stating their intent.
describe('detectPreset — strictBackend', () => {
  const vitepressPkg = { devDependencies: { vitepress: '^1.0.0' } };

  it('throws when an SSG project also has routes/', async () => {
    const root = await setupProject({ pkg: vitepressPkg, dirs: ['.vitepress', 'routes'] });
    expect(() => detectPreset(root, { strictBackend: true })).toThrow('vitepress');
  });

  it('names the backend directories it found', async () => {
    const root = await setupProject({
      pkg: vitepressPkg,
      dirs: ['.vitepress', 'routes', 'middleware', 'crons'],
    });
    let message = '';
    try {
      detectPreset(root, { strictBackend: true });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain('routes/');
    expect(message).toContain('middleware/');
    expect(message).toContain('crons/');
    // ...and tells the user both ways out, so the error is actionable.
    expect(message).toContain('"appType": "static"');
    expect(message).toContain('"appType": "void"');
    expect(message).toContain('"build"');
  });

  // By default, VitePress also loads the root vite.config.ts, where the message puts voidPlugin().
  it('names the VitePress setting that skips the root vite.config.ts', async () => {
    const root = await setupProject({ pkg: vitepressPkg, dirs: ['.vitepress', 'routes'] });
    expect(() => detectPreset(root, { strictBackend: true })).toThrow(
      '`vite: { configFile: false }` in your VitePress config',
    );
  });

  it('leaves the VitePress setting out for other generators', async () => {
    const root = await setupProject({
      pkg: { devDependencies: { '@docusaurus/core': '^3.0.0' } },
      dirs: ['routes'],
    });
    expect(() => detectPreset(root, { strictBackend: true })).toThrow('@docusaurus/core');
    expect(() => detectPreset(root, { strictBackend: true })).not.toThrow('configFile');
  });

  it('detects an SSR entry as a backend source too', async () => {
    const root = await setupProject({
      pkg: vitepressPkg,
      dirs: ['.vitepress'],
      files: { 'src/main.ssr.ts': 'export default {};' },
    });
    expect(() => detectPreset(root, { strictBackend: true })).toThrow('main.ssr.ts');
  });

  it('does NOT throw for an SSG project with no backend', async () => {
    const root = await setupProject({ pkg: vitepressPkg, dirs: ['.vitepress'] });
    expect(detectPreset(root, { strictBackend: true })).toEqual({
      buildCommand: 'vitepress build',
      outputDir: toSlash(resolve(root, '.vitepress/dist')),
      appType: 'static',
    });
  });

  it('does NOT throw without the flag (auto-detect is opt-in)', async () => {
    const root = await setupProject({ pkg: vitepressPkg, dirs: ['.vitepress', 'routes'] });
    expect(detectPreset(root)).toEqual({
      buildCommand: 'vitepress build',
      outputDir: toSlash(resolve(root, '.vitepress/dist')),
      appType: 'static',
    });
  });

  it('does NOT throw for an explicit --dir (the user said what they want)', async () => {
    const root = await setupProject({ pkg: vitepressPkg, dirs: ['.vitepress', 'routes'] });
    // `--dir` short-circuits at step 1, before SSG detection is even reached —
    // and `resolveStaticDeployPreset` never passes strictBackend on that path.
    expect(detectPreset(root, { dir: '.vitepress/dist', strictBackend: true })).toEqual({
      buildCommand: null,
      outputDir: toSlash(resolve(root, '.vitepress/dist')),
      appType: 'static',
    });
  });

  it('does NOT throw when a non-SSG project has backend files', async () => {
    // Step 3 already returns null for these; the guard must not change that.
    const root = await setupProject({
      pkg: { dependencies: { vite: '^6.0.0' } },
      dirs: ['routes'],
    });
    expect(detectPreset(root, { strictBackend: true })).toBeNull();
  });
});

describe('resolveCloudflareStaticPreset — configured app type', () => {
  const vitepressPkg = { devDependencies: { vitepress: '^1.0.0' } };

  // The guide sends a VitePress site with `routes/` to `appType: "void"`, which this branch ignored.
  it('returns null for a configured appType "void" with an SSG plus backend', async () => {
    const root = await setupProject({ pkg: vitepressPkg, dirs: ['.vitepress', 'routes'] });
    const voidConfig = { inference: { appType: 'void' } } as VoidConfig;
    expect(resolveCloudflareStaticPreset(root, voidConfig, {})).toBeNull();
  });

  it('still refuses the unconfigured SSG plus backend case', async () => {
    const root = await setupProject({ pkg: vitepressPkg, dirs: ['.vitepress', 'routes'] });
    expect(() => resolveCloudflareStaticPreset(root, {}, {})).toThrow('vitepress');
  });

  it('keeps resolving a configured static app that also has backend sources', async () => {
    const root = await setupProject({ pkg: vitepressPkg, dirs: ['.vitepress', 'routes'] });
    const voidConfig = { inference: { appType: 'static' } } as VoidConfig;
    expect(resolveCloudflareStaticPreset(root, voidConfig, {})).toEqual({
      buildCommand: 'vitepress build',
      outputDir: toSlash(resolve(root, '.vitepress/dist')),
      appType: 'static',
    });
  });
});

describe('findBackendSources', () => {
  it('lists every backend source relative to the root', async () => {
    const root = await setupProject({
      dirs: ['routes', 'pages', 'middleware', 'crons', 'queues', 'email'],
      files: { 'src/main.ssr.tsx': 'export default {};' },
    });
    expect(findBackendSources(root)).toEqual([
      'routes/',
      'pages/',
      'middleware/',
      'crons/',
      'queues/',
      'email/',
      'src/main.ssr.tsx',
    ]);
  });

  it('deploys a Worker for an RPC-only app with a custom source directory', async () => {
    const root = await setupProject({
      files: {
        'void.config.ts': 'export default { sourceDir: "src" }',
        'src/worker.exports.mts': 'export class Greeting {}',
      },
    });
    expect(findBackendSources(root)).toEqual(['src/worker.exports.mts']);
    expect(resolveCloudflareStaticPreset(root, { sourceDir: 'src' }, {})).toBeNull();
  });

  // `email/` compiles to the worker's `email()` export. A static deploy uploads
  // no worker, so leaving it out here drops every inbound handler silently.
  it('counts email/ as a backend, and agrees with hasBackendFiles', async () => {
    const root = await setupProject({ dirs: ['email'] });
    expect(findBackendSources(root)).toEqual(['email/']);
    expect(hasBackendFiles(root)).toBe(true);
  });

  it('is empty for a project with no backend, and agrees with hasBackendFiles', async () => {
    const root = await setupProject({ pkg: { devDependencies: { vitepress: '^1.0.0' } } });
    expect(findBackendSources(root)).toEqual([]);
    expect(hasBackendFiles(root)).toBe(false);
  });
});

describe('project Vite commands', () => {
  it('formats Vite commands with vp when Vite+ is installed', async () => {
    const root = await setupProject({
      pkg: { devDependencies: { 'vite-plus': '^1.0.0' } },
    });

    expect(formatProjectCommand(root, 'vite dev')).toBe('vp dev');
    expect(formatProjectCommand(root, 'vite build')).toBe('vp build');
    expect(formatProjectCommand(root, 'vite preview')).toBe('vp preview');
  });

  it('resolves Vite+ commands to the local vp binary', async () => {
    const root = await setupProject({
      pkg: { devDependencies: { 'vite-plus': '^1.0.0' } },
      files: { 'node_modules/.bin/vp': '' },
    });

    expect(resolveProjectCommand(root, 'vite build')).toBe(
      `${toSlash(join(root, 'node_modules', '.bin', 'vp'))} build`,
    );
  });

  it.each(['pnpm', 'npm'])('detects Vite+ in a %s workspace root', async (manager) => {
    const workspaces = ['apps/*', '!apps/excluded'];
    const workspace = await setupProject({
      pkg: {
        devDependencies: { 'vite-plus': '^1.0.0' },
        ...(manager === 'npm' ? { workspaces } : {}),
      },
      files: {
        ...(manager === 'pnpm'
          ? { 'pnpm-workspace.yaml': 'packages: ' + JSON.stringify(workspaces) + '\n' }
          : {}),
        'apps/site/package.json': '{}',
        'apps/site/index.html': '<!doctype html>',
        'apps/plain-vite/package.json': '{"devDependencies":{"vite":"^8.0.0"}}',
        'apps/excluded/package.json': '{}',
        'tools/standalone/package.json': '{}',
        'node_modules/.bin/vp': '',
      },
    });
    const app = join(workspace, 'apps/site');
    const buildCommand = toSlash(join(workspace, 'node_modules/.bin/vp')) + ' build';

    expect(formatProjectCommand(app, 'vite dev')).toBe('vp dev');
    expect(resolveProjectCommand(app, 'vite build')).toBe(buildCommand);
    expect(detectPreset(app)).toEqual({
      appType: 'spa',
      buildCommand,
      outputDir: toSlash(join(app, 'dist')),
    });
    for (const appPath of ['apps/plain-vite', 'apps/excluded', 'tools/standalone']) {
      expect(formatProjectCommand(join(workspace, appPath), 'vite dev')).toBe('vite dev');
    }
  });

  it('uses only browser output for workspace apps configured with the Void plugin', async () => {
    const workspace = await setupProject({
      pkg: { workspaces: ['apps/*'], devDependencies: { 'vite-plus': '^1.0.0', void: '^1.0.0' } },
      files: {
        'apps/site/package.json': '{}',
        'apps/site/index.html': '<!doctype html>',
        'apps/site/vite.config.ts':
          "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
      },
    });
    const app = join(workspace, 'apps/site');

    expect(detectPreset(app)).toEqual({
      appType: 'spa',
      buildCommand: 'vp build',
      outputDir: toSlash(join(app, 'dist/client')),
      isVoidBuild: true,
    });
  });

  it('preserves prebuilt static output for workspace apps with no build inputs', async () => {
    const workspace = await setupProject({
      pkg: { workspaces: ['apps/*'], devDependencies: { 'vite-plus': '^1.0.0' } },
      files: {
        'apps/site/package.json': '{}',
        'apps/site/dist/index.html': '<!doctype html>',
      },
    });
    const app = join(workspace, 'apps/site');

    expect(detectPreset(app)).toEqual({
      appType: 'static',
      buildCommand: null,
      outputDir: toSlash(join(app, 'dist')),
    });
  });

  it('respects workspace glob exclusions and optional local Vite', async () => {
    const workspace = await setupProject({
      pkg: {
        workspaces: ['apps/*', '!apps/legacy-[0-9]'],
        devDependencies: { 'vite-plus': '^1.0.0' },
      },
      files: {
        'apps/legacy-1/package.json': '{}',
        'apps/optional-vite/package.json': '{"optionalDependencies":{"vite":"^8.0.0"}}',
      },
    });
    for (const appPath of ['apps/legacy-1', 'apps/optional-vite']) {
      expect(formatProjectCommand(join(workspace, appPath), 'vite dev')).toBe('vite dev');
    }
  });

  it.each([
    ['pnpm', 'pnpm-lock.yaml'],
    ['yarn', 'yarn.lock'],
  ])('runs an inherited Vite+ build script with the workspace’s %s', async (manager, lockfile) => {
    const workspace = await setupProject({
      pkg: { workspaces: ['apps/*'], devDependencies: { 'vite-plus': '^1.0.0' } },
      files: {
        [lockfile]: '',
        'apps/site/package.json': '{"scripts":{"build":"vp build"}}',
      },
    });
    expect(detectPreset(join(workspace, 'apps/site'))?.buildCommand).toBe(manager + ' build');
  });

  it('keeps plain Vite commands unchanged', async () => {
    const root = await setupProject({
      pkg: { devDependencies: { vite: '^6.0.0' } },
    });

    expect(formatProjectCommand(root, 'vite dev')).toBe('vite dev');
    expect(resolveProjectCommand(root, 'vite build')).toBe('vite build');
  });
});

describe('resolveProjectCommand shell safety (project root with spaces)', () => {
  // A dedicated root whose path contains a space + a single quote — both are
  // shell-significant and must be quoted before the string reaches execSync.
  const SPACED_TMP = join(import.meta.dirname, ".tmp preset o'space");

  beforeEach(async () => {
    await rm(SPACED_TMP, { recursive: true, force: true });
  });

  afterEach(async () => {
    await rm(SPACED_TMP, { recursive: true, force: true });
  });

  async function setupSpacedProject(binName: string): Promise<{ root: string; binPath: string }> {
    await mkdir(join(SPACED_TMP, 'node_modules', '.bin'), { recursive: true });
    await writeFile(join(SPACED_TMP, 'package.json'), JSON.stringify({ dependencies: {} }));
    const binPath = join(SPACED_TMP, 'node_modules', '.bin', binName);
    // Executable that prints a sentinel + its args so we can confirm the shell
    // launched THIS binary (not a truncated `/…/.tmp` prefix from word-splitting).
    await writeFile(binPath, `#!/bin/sh\necho "VOID_BIN_OK args=$*"\n`);
    await chmod(binPath, 0o755);
    return { root: SPACED_TMP, binPath };
  }

  it('quotes the resolved executable path so the shell does not word-split it', async () => {
    const { root, binPath } = await setupSpacedProject('vitepress');
    const cmd = resolveProjectCommand(root, 'vitepress build');

    // The bin path (which contains a space and a single quote) must be quoted
    // as a single token, not left as a bare substring the shell would split.
    expect(cmd).not.toBe(`${binPath} build`);
    expect(cmd.endsWith(' build')).toBe(true);
    if (process.platform === 'win32') {
      expect(cmd).toBe(`"${toSlash(binPath)}" build`);
    } else {
      // POSIX single-quote wrap, embedded `'` escaped as '\''.
      expect(cmd).toBe(`'${binPath.replaceAll("'", String.raw`'\''`)}' build`);
    }
  });

  it.skipIf(process.platform === 'win32')(
    'executes the correct binary through a shell for a spaced root',
    async () => {
      const { root } = await setupSpacedProject('vitepress');
      const cmd = resolveProjectCommand(root, 'vitepress build docs');
      const out = await execAsync(cmd, { encoding: 'utf8' });
      expect(out).toContain('VOID_BIN_OK');
      expect(out).toContain('args=build docs');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'shell-quotes the vite build path for a spaced root',
    async () => {
      const { binPath } = await setupSpacedProject('vp');
      // vite-plus present → `vite build` resolves to the local `vp` binary.
      await writeFile(
        join(SPACED_TMP, 'package.json'),
        JSON.stringify({ devDependencies: { 'vite-plus': '^1.0.0' } }),
      );
      const cmd = resolveProjectCommand(SPACED_TMP, 'vite build');
      expect(cmd).toBe(`'${binPath.replaceAll("'", String.raw`'\''`)}' build`);
      const out = await execAsync(cmd, { encoding: 'utf8' });
      expect(out).toContain('VOID_BIN_OK');
      expect(out).toContain('args=build');
    },
  );
});
