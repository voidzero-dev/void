import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createServer } from 'vite';
import { expect, it, vi } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/integration-helpers.ts';

const packageDir = join(import.meta.dirname, '../..');

it('serves the dev Worker only the streaming React renderer', async () => {
  const root = createPackageFixtureDir(packageDir, '__tmp_streaming_ssr_dev_');
  const files = {
    'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'react-jsx' } }),
    'vite.config.mjs': `import { voidPlugin } from 'void';
import { voidReact } from ${JSON.stringify(join(packageDir, 'dist/plugin.mjs'))};
export default { plugins: [voidPlugin(), voidReact()] };
`,
    'void.json': JSON.stringify({ worker: { compatibility_date: '2026-02-24' } }),
    'pages/index.tsx': 'export default function Home() { return <h1>Home</h1>; }',
  };
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  // Other test files start Workers at the same time; leave the default inspector port to them.
  vi.stubEnv('VOID_INSPECTOR_PORT', 'false');
  const server = await createServer({
    root,
    configFile: join(root, 'vite.config.mjs'),
    logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0 },
  });
  try {
    await server.listen();
    const response = await fetch(server.resolvedUrls!.local[0]);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<h1>Home</h1>');
    const loaded = [...server.environments.void_worker.moduleGraph.idToModuleMap.keys()].map((id) =>
      id.split('?')[0].split('/').pop(),
    );
    expect(loaded).toContain('react-dom_static__edge.js');
    expect(loaded, 'legacy renderer in the dev Worker').not.toContain('react-dom_server.js');
  } finally {
    await server.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
