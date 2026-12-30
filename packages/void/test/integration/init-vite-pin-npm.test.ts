import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn as crossSpawn } from 'cross-spawn';
import { expect, it, vi } from 'vite-plus/test';
import { getOwnVersion } from '../../src/cli/agents.ts';
import { runInitCommand } from '../../src/cli/init.ts';
import { parseInitArgs } from '../helpers/cli-args.ts';

it('resolves with npm when an existing project overrides Vite for every package', async () => {
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(console, 'log').mockReturnValue();
  const root = await mkdtemp(join(tmpdir(), 'void-init-vite-pin-'));
  const integrity = `sha512-${createHash('sha512').update('unused by --package-lock-only').digest('base64')}`;
  const releases: Record<string, { version: string; peerDependencies?: object }> = {
    vite: { version: '8.4.4' },
    vitest: { version: '4.0.0', peerDependencies: { vite: '^6.0.0 || ^7.0.0 || ^8.0.0' } },
    void: {
      version: getOwnVersion(),
      peerDependencies: { vite: await getVoidPeerDependency() },
    },
  };
  const server = createServer((request, response) => {
    const name = decodeURIComponent(
      new URL(request.url ?? '/', 'http://localhost').pathname.slice(1),
    );
    const release = releases[name];
    if (!release) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(
      JSON.stringify({
        name,
        'dist-tags': { latest: release.version },
        versions: {
          [release.version]: {
            name,
            ...release,
            dist: { tarball: `${origin}/archive/${name}.tgz`, integrity },
          },
        },
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected a TCP registry');
  }
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    const project = join(root, 'app');
    await mkdir(join(project, 'src'), { recursive: true });
    await writeFile(
      join(project, 'package.json'),
      JSON.stringify({
        name: 'app',
        private: true,
        devDependencies: { vitest: '^4.0.0' },
        overrides: { vite: '^8.0.10' },
      }),
    );
    await writeFile(join(project, 'package-lock.json'), '{}');

    await runInitCommand(project, parseInitArgs(['--no-install', '--no-git', '--deploy', 'none']));

    await writeFile(join(root, 'npmrc'), '');
    const child = crossSpawn(
      'npm',
      [
        'install',
        '--package-lock-only',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--registry',
        origin,
        '--cache',
        join(root, 'cache'),
        '--userconfig',
        join(root, 'npmrc'),
        '--globalconfig',
        join(root, 'npmrc-global'),
      ],
      { cwd: project, stdio: 'pipe' },
    );
    let output = '';
    child.stdout?.on('data', (chunk) => {
      output += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      output += String(chunk);
    });
    const timeout = setTimeout(() => child.kill(), 30_000);
    try {
      const [code] = await once(child, 'close');
      expect(code, output).toBe(0);
    } finally {
      clearTimeout(timeout);
    }
    const lockfile = JSON.parse(await readFile(join(project, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { version?: string }>;
    };
    expect(lockfile.packages['node_modules/vite']?.version).toBe('8.4.4');
  } finally {
    server.close();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
});

async function getVoidPeerDependency(): Promise<string> {
  const manifest = JSON.parse(
    await readFile(join(import.meta.dirname, '../../package.json'), 'utf8'),
  ) as { peerDependencies: { vite: string } };
  return manifest.peerDependencies.vite;
}
