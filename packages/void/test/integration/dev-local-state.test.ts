import { mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createServer, normalizePath } from 'vite';
import { describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/integration-helpers.ts';
import { voidPlugin } from '../../src/index.ts';

const packageRoot = join(import.meta.dirname, '../..');

describe('local data in dev', () => {
  it.each(['local-state', './data/[local] (dev)', '.'])(
    'is not watched in persistTo: %s',
    async (persistTo) => {
      const root = await createPackageFixtureDir(packageRoot, 'void-dev-local-state-');
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      for (const [file, source] of Object.entries({
        'package.json': JSON.stringify({ type: 'module' }),
        'void.json': JSON.stringify({ worker: { compatibility_date: '2026-02-24' } }),
        'routes/api/save.ts': `import { kv } from 'void/kv';
export const GET = async () => {
  await kv.put('saved', String(Date.now()));
  return { saved: true };
};
`,
        'src/note.ts': 'export const note = 1;\n',
      })) {
        await mkdir(dirname(join(root, file)), { recursive: true });
        await writeFile(join(root, file), source);
      }
      await mkdir(join(root, 'node_modules'));
      await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
      vi.stubEnv('VOID_INSPECTOR_PORT', 'false');
      onTestFinished(() => void vi.unstubAllEnvs());
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
      onTestFinished(() => cwd.mockRestore());

      // Vite tells its plugins about each watched file that changes, and one can reload the page.
      const changed: Array<string> = [];
      const server = await createServer({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: [
          voidPlugin({ persistTo }),
          { name: 'reload', hotUpdate: ({ file }) => void changed.push(file) },
        ],
        server: { host: '127.0.0.1', port: 0 },
      });
      onTestFinished(() => server.close());
      await server.listen();

      for (let i = 0; i < 3; i++) {
        const response = await fetch(new URL('/api/save', server.resolvedUrls!.local[0]));
        expect(await response.json()).toEqual({ saved: true });
      }
      expect(await readdir(join(root, persistTo, 'v3'))).toContain('kv');

      const note = join(root, 'src/note.ts');
      await writeFile(note, 'export const note = 2;\n');
      await expect.poll(() => changed, { timeout: 10_000 }).toContain(normalizePath(note));
      const state = `${normalizePath(join(root, persistTo))}/v3/`;
      expect(changed.filter((file) => file.startsWith(state))).toEqual([]);
    },
  );

  it.each([
    ['is not watched in a framework app', {}],
    ['leaves the watcher off in a framework app that turned it off', null],
  ])('%s', async (_name, watch) => {
    const root = await createPackageFixtureDir(packageRoot, 'void-dev-local-state-');
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    // SvelteKit's adapter runs its own Miniflare, which writes here.
    const data = join(root, '.wrangler/state/v3/kv/local/blobs');
    await mkdir(data, { recursive: true });
    await mkdir(join(root, 'src'));
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ type: 'module', dependencies: { '@sveltejs/kit': '3.0.0' } }),
    );
    await writeFile(
      join(root, 'void.json'),
      JSON.stringify({ worker: { compatibility_date: '2026-02-24' } }),
    );
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    onTestFinished(() => cwd.mockRestore());
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [voidPlugin()],
      server: { host: '127.0.0.1', port: 0, watch },
    });
    onTestFinished(() => server.close());
    if (watch === null) {
      expect(server.config.server.watch).toBeNull();
      return;
    }
    const added: Array<string> = [];
    server.watcher.on('add', (file) => added.push(normalizePath(file)));
    await server.listen();
    // The watcher reports no file from before it was ready, so each round adds new ones. After three
    // notes it has also had time to report the data that was written before them.
    let round = 0;
    await expect
      .poll(
        async () => {
          round++;
          await writeFile(join(data, `blob-${round}`), 'saved');
          await writeFile(join(root, `src/note-${round}.ts`), 'export {};\n');
          return added.filter((file) => file.includes('/src/note-')).length;
        },
        { timeout: 10_000, interval: 200 },
      )
      .toBeGreaterThanOrEqual(3);
    expect(added.filter((file) => file.includes('/.wrangler/'))).toEqual([]);
  });
});
