import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'cross-spawn';
import { describe, expect, it, onTestFinished } from 'vite-plus/test';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { CLOUDFLARE_DEPLOY_BUILD_ENV } from '../../src/shared/env.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

/** Run `vp build` without blocking, so the integration project's test timeout still applies. */
function viteBuild(cwd: string, env: NodeJS.ProcessEnv = {}): Promise<void> {
  const child = spawn('vp', ['build'], {
    cwd,
    env: { ...process.env, ...env, [CLOUDFLARE_DEPLOY_BUILD_ENV]: '1' },
  });
  onTestFinished(() => {
    child.kill();
  });
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`vp build exited with ${String(code)}\n${output}`));
      }
    });
  });
}

/**
 * The fallback ISR namespace baked into the built Worker. The minifier inlines it where the
 * entry falls back from the version metadata binding.
 */
async function isrBuildId(root: string): Promise<string> {
  const dir = join(root, 'dist/ssr');
  const ids = new Set<string>();
  await Promise.all(
    (await readdir(dir, { recursive: true, withFileTypes: true })).map(async (entry) => {
      if (!entry.isFile() || !entry.name.endsWith('.js')) {
        return;
      }
      const code = await readFile(join(entry.parentPath, entry.name), 'utf8');
      for (const match of code.matchAll(
        /__VOID_VERSION_METADATA\??\.id\s*\?\?\s*["'`]([0-9a-f]{64})["'`]/g,
      )) {
        ids.add(match[1]);
      }
    }),
  );
  expect([...ids]).toHaveLength(1);
  return [...ids][0];
}

/** The client output, which a change only the browser sees renames. */
async function clientFiles(root: string): Promise<Array<string>> {
  return (await readdir(join(root, 'dist/client'), { recursive: true, encoding: 'utf8' }))
    .filter((file) => file.endsWith('.js') || file.endsWith('.css'))
    .sort();
}

async function edit(path: string, update: (source: string) => string): Promise<void> {
  await writeFile(path, update(await readFile(path, 'utf8')));
}

// Each setup returns a writer for a client-only change: the server bundle stays the same,
// while the client chunks get new names and the old ones leave with the next deploy.
const cases: Array<{
  name: string;
  playground: string;
  setup(root: string): Promise<(variant: string) => NodeJS.ProcessEnv | Promise<void>>;
}> = [
  {
    name: 'a browser define supplied by another Vite plugin',
    playground: 'playground/ssr',
    async setup(root: string) {
      await edit(join(root, 'void.config.ts'), (source) =>
        source.replace('worker: {', 'routing: { revalidate: 60 },\n  worker: {'),
      );
      await edit(join(root, 'vite.config.ts'), (source) =>
        source.replace(
          'voidPlugin()]',
          `voidPlugin(), {
          name: 'app-variant',
          config: () => ({ define: { __VARIANT__: JSON.stringify(process.env.APP_VARIANT) } }),
        }]`,
        ),
      );
      await edit(
        join(root, 'src/main.client.tsx'),
        (source) => `document.body.dataset.variant = __VARIANT__;\n${source}`,
      );
      return (variant: string) => ({ APP_VARIANT: variant });
    },
  },
  {
    // A Pages component's CSS is in the server graph too, so it reaches the server bundle.
    // Browser-only code does not, and without deploy recovery no client build id does either.
    name: 'a Pages app without deploy recovery',
    playground: 'playground/named-layouts',
    async setup(root: string) {
      await edit(join(root, 'vite.config.ts'), (source) =>
        source.replace('voidReact()', 'voidReact({ deployRecovery: false })'),
      );
      await edit(
        join(root, 'pages/layout.tsx'),
        (source) => `import { mark } from './client-mark.ts';\nmark();\n${source}`,
      );
      return (variant: string) =>
        writeFile(
          join(root, 'pages/client-mark.ts'),
          [
            'export function mark(): void {',
            '  if (!import.meta.env.SSR) {',
            `    document.documentElement.dataset.mark = ${JSON.stringify(variant)};`,
            '  }',
            '}',
            '',
          ].join('\n'),
        );
    },
  },
  {
    name: 'an app with routing.revalidate and no Pages',
    playground: 'playground/ssr',
    async setup(root: string) {
      await edit(join(root, 'void.config.ts'), (source) =>
        source.replace('worker: {', 'routing: { revalidate: 60 },\n  worker: {'),
      );
      await edit(join(root, 'src/main.client.tsx'), (source) => `import './style.css';\n${source}`);
      return (variant: string) =>
        writeFile(join(root, 'src/style.css'), `body { color: ${variant}; }\n`);
    },
  },
];

describe('fallback ISR build id', () => {
  it.each(cases)('changes after a client-only change in $name', async ({ playground, setup }) => {
    const app = await createIsolatedPlayground(ROOT, playground);
    onTestFinished(() => app.cleanup());
    const write = await setup(app.root);
    const build = async (variant: string) => {
      const env = await write(variant);
      await rm(join(app.root, 'dist'), { recursive: true, force: true });
      await viteBuild(app.root, env ?? {});
      return { id: await isrBuildId(app.root), client: await clientFiles(app.root) };
    };

    const first = await build('red');
    expect(await build('red')).toEqual(first);
    const changed = await build('blue');
    expect(changed.client).not.toEqual(first.client);
    expect(changed.id).not.toBe(first.id);
  });
});
