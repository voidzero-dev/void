import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { loadVoidConfig } from '../../src/config-loader.ts';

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
    expect(loadVoidConfig(root)?.value).toEqual({ sourceDir: 'two-b' });
  });

  // One build used to evaluate the config about seventy-five times; a process now evaluates it
  // once until it or a file it imports changes. Loads that opt out of the cache still evaluate.
  it('evaluates an unchanged config once, unless a load opts out of the cache', () => {
    const root = createTempProject(
      'globalThis.__voidConfigLoads = (globalThis.__voidConfigLoads ?? 0) + 1;\n' +
        'export default { sourceDir: "src" };\n',
    );
    mkdirSync(join(root, 'node_modules'));
    const counter = globalThis as { __voidConfigLoads?: number };
    counter.__voidConfigLoads = 0;

    loadVoidConfig(root);
    loadVoidConfig(root);
    expect(counter.__voidConfigLoads).toBe(1);
    loadVoidConfig(root, { fsCache: false });
    loadVoidConfig(root, { fsCache: false });
    expect(counter.__voidConfigLoads).toBe(3);
    delete counter.__voidConfigLoads;
  });

  it('follows the file the config loads when an import matches several', () => {
    const root = createTempProject(
      'import { SOURCE_DIR } from "./settings";\nexport default { sourceDir: SOURCE_DIR };\n',
    );
    writeFileSync(join(root, 'settings.ts'), 'export const SOURCE_DIR = "ts";\n');
    writeFileSync(join(root, 'settings.js'), 'export const SOURCE_DIR = "js";\n');
    const first = loadVoidConfig(root)?.value;

    writeFileSync(join(root, 'settings.js'), 'export const SOURCE_DIR = "js-edited";\n');
    const edited = loadVoidConfig(root)?.value;

    expect([first, edited]).toEqual([{ sourceDir: 'js' }, { sourceDir: 'js-edited' }]);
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
