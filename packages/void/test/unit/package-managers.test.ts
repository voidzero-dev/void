import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';
import {
  hasLocalLockfile,
  isPackageManager,
  lockfilePackageManager,
  readLocalPackageManager,
  PACKAGE_MANAGER_NAMES,
  PACKAGE_MANAGERS,
  parsePackageManagerField,
  workspaceFilePackageManager,
} from '../../src/shared/package-managers.ts';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'void-package-managers-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test('every supported manager has a definition', () => {
  expect(Object.keys(PACKAGE_MANAGERS).sort()).toEqual([...PACKAGE_MANAGER_NAMES].sort());
  expect(isPackageManager('pnpm')).toBe(true);
  expect(isPackageManager('deno')).toBe(false);
  expect(isPackageManager('toString')).toBe(false);
});

test.each(PACKAGE_MANAGER_NAMES)('detects %s from each of its lockfiles', (name) => {
  for (const lockfile of PACKAGE_MANAGERS[name].lockfiles) {
    const dir = mkdtempSync(join(root, 'project-'));
    expect(hasLocalLockfile(dir)).toBe(false);
    writeFileSync(join(dir, lockfile), '');
    expect(lockfilePackageManager(dir)).toBe(name);
    expect(readLocalPackageManager(dir)).toBe(name);
    expect(hasLocalLockfile(dir)).toBe(true);
  }
});

test('the first manager in detection order wins when lockfiles disagree', () => {
  writeFileSync(join(root, 'package-lock.json'), '');
  writeFileSync(join(root, 'yarn.lock'), '');
  expect(lockfilePackageManager(root)).toBe('yarn');
  writeFileSync(join(root, 'pnpm-lock.yaml'), '');
  expect(lockfilePackageManager(root)).toBe('pnpm');
});

test('only a manager that installs from other lockfiles keeps its pin over them', () => {
  writeFileSync(join(root, 'yarn.lock'), '');
  expect(readLocalPackageManager(root, { packageManager: 'aube@2.11.3' })).toBe('aube');
  expect(readLocalPackageManager(root, { devEngines: { packageManager: { name: 'aube' } } })).toBe(
    'aube',
  );
  expect(readLocalPackageManager(root, { packageManager: 'pnpm@10.0.0' })).toBe('yarn');
  expect(readLocalPackageManager(root, {})).toBe('yarn');
});

test('a workspace file is a marker but not a lockfile', () => {
  writeFileSync(join(root, 'pnpm-workspace.yaml'), '');
  expect(workspaceFilePackageManager(root)).toBe('pnpm');
  expect(readLocalPackageManager(root)).toBe('pnpm');
  expect(lockfilePackageManager(root)).toBeUndefined();
  expect(hasLocalLockfile(root)).toBe(false);
});

test('reads the manager a package.json pins', () => {
  expect(parsePackageManagerField({ packageManager: 'yarn@4.5.3+sha.abc' })).toBe('yarn');
  expect(parsePackageManagerField({ devEngines: { packageManager: { name: 'bun' } } })).toBe('bun');
  expect(parsePackageManagerField({ packageManager: 'deno@2.0.0' })).toBeUndefined();
  expect(parsePackageManagerField(null)).toBeUndefined();
});
