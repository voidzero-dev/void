import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { expect, it, onTestFinished, vi } from 'vite-plus/test';
import { onProjectChange } from '../../src/project/index.ts';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

async function watchProject() {
  const root = await mkdtemp(join(tmpdir(), 'void-watch-'));
  const server = await createServer({
    root,
    configFile: false,
    server: { watch: null, middlewareMode: true },
    optimizeDeps: { noDiscovery: true },
  });
  onTestFinished(async () => {
    vi.useRealTimers();
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const { watcher } = server;
  watcher.options.useFsEvents = false;
  onProjectChange(server, () => {});
  vi.useFakeTimers();
  return { root, watcher };
}

it('never opens non-regular files while checking for dropped changes', async () => {
  const { root, watcher } = await watchProject();
  // A directory exercises the same check as a named pipe without blocking the test.
  vi.mocked(readFileSync).mockClear();
  watcher.emit('add', root);
  vi.advanceTimersByTime(100);
  expect(readFileSync).not.toHaveBeenCalledWith(root, expect.anything());
});

it('replays a dropped change with the latest file metadata on both events', async () => {
  const { root, watcher } = await watchProject();
  const file = join(root, 'file.txt');
  await writeFile(file, 'before');
  watcher.emit('change', file);
  const change = vi.fn();
  const all = vi.fn();
  watcher.on('change', change);
  watcher.on('all', all);
  await writeFile(file, 'after');
  vi.advanceTimersByTime(100);
  const stats = expect.objectContaining({ size: 5, isFile: expect.any(Function) });
  expect(change).toHaveBeenCalledWith(file, stats);
  expect(all).toHaveBeenCalledWith('change', file, stats);
});
