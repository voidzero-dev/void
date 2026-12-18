import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';
import {
  hasLocalLockfile,
  isPackageManager,
  lockfilePackageManager,
  markerPackageManager,
  PACKAGE_MANAGER_NAMES,
  PACKAGE_MANAGERS,
  parsePackageManagerField,
  workspaceFilePackageManager,
} from '../../src/shared/package-managers.ts';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'void-package-managers-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test('every supported manager has a definition', () => {
  expect(Object.keys(PACKAGE_MANAGERS).sort()).toEqual([...PACKAGE_MANAGER_NAMES].sort());
  expect(isPackageManager('pnpm')).toBe(true);
  expect(isPackageManager('deno')).toBe(false);
  expect(isPackageManager('toString')).toBe(false);
});

test.each(PACKAGE_MANAGER_NAMES)('detects %s from each of its lockfiles', async (name) => {
  await Promise.all(
    PACKAGE_MANAGERS[name].lockfiles.map(async (lockfile) => {
      const dir = await mkdtemp(join(root, 'project-'));
      expect(hasLocalLockfile(dir)).toBe(false);
      await writeFile(join(dir, lockfile), '');
      expect(lockfilePackageManager(dir)).toBe(name);
      expect(markerPackageManager(dir)).toBe(name);
      expect(hasLocalLockfile(dir)).toBe(true);
    }),
  );
});

test('the first manager in detection order wins when lockfiles disagree', async () => {
  await writeFile(join(root, 'package-lock.json'), '');
  await writeFile(join(root, 'yarn.lock'), '');
  expect(lockfilePackageManager(root)).toBe('yarn');
  await writeFile(join(root, 'pnpm-lock.yaml'), '');
  expect(lockfilePackageManager(root)).toBe('pnpm');
});

test('a workspace file is a marker but not a lockfile', async () => {
  await writeFile(join(root, 'pnpm-workspace.yaml'), '');
  expect(workspaceFilePackageManager(root)).toBe('pnpm');
  expect(markerPackageManager(root)).toBe('pnpm');
  expect(lockfilePackageManager(root)).toBeUndefined();
  expect(hasLocalLockfile(root)).toBe(false);
});

test('reads the manager a package.json pins', () => {
  expect(parsePackageManagerField({ packageManager: 'yarn@4.5.3+sha.abc' })).toBe('yarn');
  expect(parsePackageManagerField({ devEngines: { packageManager: { name: 'bun' } } })).toBe('bun');
  expect(parsePackageManagerField({ packageManager: 'deno@2.0.0' })).toBeUndefined();
  expect(parsePackageManagerField(null)).toBeUndefined();
});
