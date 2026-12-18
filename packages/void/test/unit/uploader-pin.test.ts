import { readFileSync } from 'node:fs';
import { mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { hashWranglerUploader } from '../../src/cli/deploy-binding-snapshot.ts';

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return { ...original, readFileSync: vi.fn(original.readFileSync) };
});

const reads = {
  get length() {
    return vi.mocked(readFileSync).mock.calls.length;
  },
};

let dir: string;
let resolveArgv: () => Array<string>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'void-uploader-pin-'));
  for (let index = 0; index < 20; index++) {
    await writeFile(join(dir, `chunk-${index}.mjs`), `export const value = ${index};`);
  }
  resolveArgv = () => [join(dir, 'chunk-0.mjs')];
  // The files were just written. Move the clock past the racy window, as a deploy runs long
  // after its packages were installed.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 60_000);
  vi.mocked(readFileSync).mockClear();
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

it('does not reread unchanged uploader files on every credentialed check', () => {
  const pinned = hashWranglerUploader(dir, resolveArgv);
  expect(pinned).toBeDefined();
  const readsToPin = reads.length;
  expect(readsToPin).toBe(20);

  for (let check = 0; check < 9; check++) {
    expect(hashWranglerUploader(dir, resolveArgv)).toBe(pinned);
  }
  expect(reads.length).toBe(readsToPin);
});

it('still catches a same-size rewrite that restores the modification time', async () => {
  const pinned = hashWranglerUploader(dir, resolveArgv);
  const path = join(dir, 'chunk-7.mjs');
  const { atime, mtime } = await stat(path);
  await writeFile(path, 'export const value = 9;');
  await utimes(path, atime, mtime);

  expect(hashWranglerUploader(dir, resolveArgv)).not.toBe(pinned);
});

it('rereads files that changed moments before the check', () => {
  vi.useRealTimers();
  const pinned = hashWranglerUploader(dir, resolveArgv);
  const readsToPin = reads.length;

  expect(hashWranglerUploader(dir, resolveArgv)).toBe(pinned);
  expect(reads.length).toBe(readsToPin * 2);
});
