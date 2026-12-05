import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { loadTypedVoidConfigFile, loadVoidConfig } from '../../src/config-loader.ts';

/**
 * Coverage for the void.config.ts loader. jiti only aliases `void/config`,
 * so tsconfig path aliases fail to resolve — they get detected and produce
 * the same hint as env.ts.
 */

const roots: Array<string> = [];

function createTempProject(config: string): string {
  const root = mkdtempSync(join(tmpdir(), 'void-config-loader-'));
  roots.push(root);
  writeFileSync(join(root, 'void.config.ts'), config);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0, roots.length)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('loadVoidConfig', () => {
  it('loads void.config.ts with relative imports', () => {
    const root = createTempProject(
      'import { defineConfig } from "void/config";\n' +
        'import { SOURCE_DIR } from "./shared.ts";\n' +
        'export default defineConfig({ sourceDir: SOURCE_DIR });\n',
    );
    writeFileSync(join(root, 'shared.ts'), 'export const SOURCE_DIR = "src";\n');

    expect(loadVoidConfig(root)).toEqual({
      source: 'void.config.ts',
      value: { sourceDir: 'src' },
    });
  });

  it('reuses transpiled source in an installed project and still follows every edit', () => {
    const config = (dir: string) =>
      'import { defineConfig } from "void/config";\n' +
      'import { SUFFIX } from "./shared.ts";\n' +
      `export default defineConfig({ sourceDir: "${dir}" + SUFFIX });\n`;
    const root = createTempProject(config('one'));
    writeFileSync(join(root, 'shared.ts'), 'export const SUFFIX = "-a";\n');
    mkdirSync(join(root, 'node_modules'));
    const cache = join(root, 'node_modules', '.cache', 'void', 'config');

    expect(loadVoidConfig(root)?.value).toEqual({ sourceDir: 'one-a' });
    const cached = readdirSync(cache);
    expect(cached.length).toBeGreaterThan(0);
    expect(loadVoidConfig(root)?.value).toEqual({ sourceDir: 'one-a' });

    writeFileSync(join(root, 'void.config.ts'), config('two'));
    expect(loadVoidConfig(root)?.value).toEqual({ sourceDir: 'two-a' });
    writeFileSync(join(root, 'shared.ts'), 'export const SUFFIX = "-b";\n');
    expect(loadVoidConfig(root)?.value).toEqual({ sourceDir: 'two-b' });

    // A truncated or foreign cache entry is ignored, not evaluated.
    for (const file of readdirSync(cache)) {
      writeFileSync(join(cache, file), 'throw new Error("stale cache entry");');
    }
    expect(loadTypedVoidConfigFile(join(root, 'void.config.ts'))).toEqual({ sourceDir: 'two-b' });
  });

  it('evaluates the config once until it, an import, or the environment changes', () => {
    const config = (dir: string) =>
      'globalThis.__voidConfigLoads = (globalThis.__voidConfigLoads ?? 0) + 1;\n' +
      'import { SUFFIX } from "./shared.ts";\n' +
      `export default { sourceDir: "${dir}" + SUFFIX + (process.env.VOID_TEST_CONFIG_SUFFIX ?? "") };\n`;
    const root = createTempProject(config('one'));
    writeFileSync(join(root, 'shared.ts'), 'export const SUFFIX = "-a";\n');
    const counter = globalThis as { __voidConfigLoads?: number };
    counter.__voidConfigLoads = 0;

    try {
      expect(loadVoidConfig(root)?.value).toEqual({ sourceDir: 'one-a' });
      expect(loadVoidConfig(root)?.value).toEqual({ sourceDir: 'one-a' });
      expect(counter.__voidConfigLoads).toBe(1);

      writeFileSync(join(root, 'void.config.ts'), config('two'));
      expect(loadVoidConfig(root)?.value).toEqual({ sourceDir: 'two-a' });
      writeFileSync(join(root, 'shared.ts'), 'export const SUFFIX = "-b";\n');
      expect(loadVoidConfig(root)?.value).toEqual({ sourceDir: 'two-b' });
      process.env.VOID_TEST_CONFIG_SUFFIX = '-env';
      expect(loadVoidConfig(root)?.value).toEqual({ sourceDir: 'two-b-env' });
      expect(counter.__voidConfigLoads).toBe(4);
    } finally {
      delete process.env.VOID_TEST_CONFIG_SUFFIX;
      delete counter.__voidConfigLoads;
    }
  });

  it('evaluates a changed config in a project inside node_modules', () => {
    const parent = createTempProject('export default {};\n');
    const root = join(parent, 'node_modules', 'app');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'void.config.ts'), 'export default { sourceDir: "one" };\n');

    expect(loadVoidConfig(root)?.value).toEqual({ sourceDir: 'one' });
    writeFileSync(join(root, 'void.config.ts'), 'export default { sourceDir: "two" };\n');
    expect(loadVoidConfig(root)?.value).toEqual({ sourceDir: 'two' });
  });

  it('gives each caller its own copy of a reused config', () => {
    const root = createTempProject('export default { routing: { typedRoutes: true } };\n');

    const first = loadVoidConfig(root)?.value as { routing: { typedRoutes: boolean } };
    first.routing.typedRoutes = false;
    const second = loadVoidConfig(root)?.value as { routing: { typedRoutes: boolean } };
    second.routing.typedRoutes = false;

    expect(loadVoidConfig(root)?.value).toEqual({ routing: { typedRoutes: true } });
  });

  it('evaluates a config that cannot be copied on every load', () => {
    const root = createTempProject(
      'globalThis.__voidConfigLoads = (globalThis.__voidConfigLoads ?? 0) + 1;\n' +
        'export default { worker: { name: "app" }, hook: () => {} };\n',
    );
    const counter = globalThis as { __voidConfigLoads?: number };
    counter.__voidConfigLoads = 0;

    loadVoidConfig(root);
    loadVoidConfig(root);
    expect(counter.__voidConfigLoads).toBe(2);
    delete counter.__voidConfigLoads;
  });

  it('gives a targeted hint when void.config.ts imports through a tsconfig path alias', () => {
    const root = createTempProject(
      'import { defineConfig } from "void/config";\n' +
        'import { SOURCE_DIR } from "@/lib/shared";\n' +
        'export default defineConfig({ sourceDir: SOURCE_DIR });\n',
    );

    expect(() => loadVoidConfig(root)).toThrow(
      /Could not load void\.config\.ts.*Hint: '@\/lib\/shared' looks like a tsconfig path alias.*use a relative import/s,
    );
  });

  it('does not add the alias hint for a genuine missing bare package', () => {
    const root = createTempProject('import "@definitely-not-installed/pkg";\nexport default {};\n');

    expect(() => loadVoidConfig(root)).toThrow(/Could not load void\.config\.ts/);
    expect(() => loadVoidConfig(root)).not.toThrow(/tsconfig path alias/);
  });
});
