import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vite-plus/test';
import { execAsync } from './child-process.ts';
import { createPackageFixtureDir } from './fixture-dir.ts';

type PagesBuildIdApp = {
  /** The adapter package directory, e.g. `packages/react`. */
  packageDir: string;
  /** The adapter's plugin export in `dist/plugin.mjs`, e.g. `voidReact`. */
  pluginName: string;
  /**
   * The adapter's `pages/layout.*` and hydrated `pages/index.*`. The layout imports
   * `../src/client-env` and the page renders its `greeting` prop.
   */
  files: Record<string, string>;
};

const META = /<meta name="void-pages-build" content="([0-9a-f]{12})">/;

/**
 * Shared by the four adapters. A deploy that changes only server code must leave the
 * browser's files alone, so a returning visitor keeps them cached. The build id changes
 * with any edit, so it has to reach the browser through the page, never a chunk.
 */
export function definePagesBuildIdChunksTest(app: PagesBuildIdApp): void {
  it('keeps client file names across a server-only change, and names the build in the page', async () => {
    const root = await createPackageFixtureDir(app.packageDir, '__tmp_build_id_');
    try {
      const plugin = pathToFileURL(join(app.packageDir, 'dist/plugin.mjs')).href;
      const files: Record<string, string> = {
        'vite.config.mjs': `import { voidPlugin } from 'void';
import { ${app.pluginName} } from ${JSON.stringify(plugin)};
export default { plugins: [voidPlugin(), ${app.pluginName}()] };
`,
        'void.config.ts': `import { defineConfig } from 'void/config';
export default defineConfig({ output: 'static', worker: { compatibility_date: '2026-02-24' } });
`,
        // Reads import.meta.env as a whole object, as some packages do, so the build inlines
        // every env key into this module's chunk.
        'src/client-env.ts': 'Object.assign(globalThis, { clientEnv: import.meta.env });\n',
        'pages/index.server.ts': `import { defineHandler } from 'void';
export const loader = defineHandler(() => ({ greeting: 'first' }));
`,
        ...app.files,
      };
      await Promise.all(
        Object.entries(files).map(async ([file, content]) => {
          await mkdir(dirname(join(root, file)), { recursive: true });
          await writeFile(join(root, file), content);
        }),
      );

      const first = await build(root);
      await writeFile(
        join(root, 'pages/index.server.ts'),
        files['pages/index.server.ts'].replace("'first'", "'second'"),
      );
      const second = await build(root);

      expect(first.html).toContain('first');
      expect(second.html).toContain('second');
      // No browser file changed.
      expect(second.files).toEqual(first.files);
      // The edit is a new build, and each prerendered page names its own.
      expect(first.build).toMatch(/^[0-9a-f]{12}$/);
      expect(second.build).toMatch(/^[0-9a-f]{12}$/);
      expect(second.build).not.toBe(first.build);
      for (const [file, text] of second.text) {
        expect(text.includes(second.build), file).toBe(false);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 240_000);
}

async function build(root: string): Promise<{
  build: string;
  html: string;
  files: Array<string>;
  text: Map<string, string>;
}> {
  await rm(join(root, 'dist'), { recursive: true, force: true });
  // The native loader keeps the config's imports in the adapter package scope.
  await execAsync('vp build --configLoader native', { cwd: root, stdio: 'pipe' });
  const client = join(root, 'dist/client');
  const html = await readFile(join(client, 'index.html'), 'utf8');
  const build = META.exec(html)?.[1];
  const text = new Map<string, string>();
  await Promise.all(
    (await readdir(client, { recursive: true, encoding: 'utf8' })).map(async (file) => {
      if (file.endsWith('.js') || file.endsWith('.css')) {
        text.set(file.replaceAll('\\', '/'), await readFile(join(client, file), 'utf8'));
      }
    }),
  );
  return { build: build ?? '', html, files: [...text.keys()].sort(), text };
}
