import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vite-plus/test';
import { execAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/integration-helpers.ts';

const packageDir = join(import.meta.dirname, '../..');

async function workerBundleText(root: string): Promise<string> {
  const output = join(root, '.cloudflare/output');
  const files = (await readdir(output, { recursive: true, encoding: 'utf8' })).filter(
    (file) => file.endsWith('.js') && file.replaceAll('\\', '/').includes('/bundle/'),
  );
  return (await Promise.all(files.map((file) => readFile(join(output, file), 'utf8')))).join('\n');
}

it('bundles only the streaming React renderer into a production Worker', async () => {
  const root = await createPackageFixtureDir(packageDir, '__tmp_streaming_ssr_');
  try {
    const plugin = pathToFileURL(join(packageDir, 'dist/plugin.mjs')).href;
    const files = {
      'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'react-jsx' } }),
      'vite.config.mjs': `import { voidPlugin } from 'void';
import { voidReact } from ${JSON.stringify(plugin)};
export default { plugins: [voidPlugin(), voidReact()] };
`,
      'void.config.ts': `import { defineConfig } from 'void/config';
export default defineConfig({ worker: { compatibility_date: '2026-02-24' } });
`,
      'pages/index.tsx': 'export default function Home() { return <h1>Home</h1>; }',
    };
    await Promise.all(
      Object.entries(files).map(async ([file, content]) => {
        await mkdir(dirname(join(root, file)), { recursive: true });
        await writeFile(join(root, file), content);
      }),
    );
    await execAsync('vp build --configLoader native', { cwd: root, stdio: 'pipe' });
    const bundle = await workerBundleText(root);
    expect(bundle.includes('renderToReadableStream')).toBe(true);
    expect(bundle.includes('renderToStaticMarkup'), 'legacy renderer in the Worker').toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
