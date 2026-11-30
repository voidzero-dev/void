import { access, glob, mkdtempDisposable, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, toSlash } from 'pathslash';
import { emitDts } from 'svelte2tsx';
import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    entry: ['src/plugin.ts'],
    format: 'esm',
    dts: true,
    clean: true,
    plugins: [
      {
        name: 'void-svelte:runtime-types',
        async generateBundle(_options, _bundle, isWrite) {
          if (!isWrite) {
            return;
          }
          await using temporary = await mkdtempDisposable(join(tmpdir(), 'void-svelte-dts-'));
          await emitDts({
            declarationDir: temporary.path,
            libRoot: join(import.meta.dirname, 'src'),
            svelteShimsPath: fileURLToPath(import.meta.resolve('svelte2tsx/svelte-shims-v4.d.ts')),
            tsconfig: 'tsconfig.runtime.json',
          });
          await access(join(temporary.path, 'runtime/index.d.ts'));
          for await (const file of glob('**/*.d.ts', { cwd: temporary.path })) {
            const source = await readFile(join(temporary.path, file), 'utf8');
            this.emitFile({
              type: 'asset',
              fileName: toSlash(file),
              // Node16 resolution needs a JS specifier to find the corresponding .svelte.d.ts.
              source: source.replaceAll(/\bfrom (['"])(\.\/[^'"]+\.svelte)\1/g, 'from $1$2.js$1'),
            });
          }
        },
      },
    ],
    deps: {
      resolveDepSubpath: true,
      neverBundle: ['svelte', 'svelte/*', 'vite', 'void', 'void/*', '@sveltejs/vite-plugin-svelte'],
    },
  },
});
