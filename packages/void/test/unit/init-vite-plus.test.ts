import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vite-plus/test';
import { parse } from 'yaml';
import { configureVitePlusScaffold, readVitePin } from '../../src/cli/init-vite-plus.ts';
import { SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES } from '../../src/cli/template.ts';

const roots: Array<string> = [];
async function temporaryProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-viteplus-config-'));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

it('preserves pnpm catalogs, build approvals, comments, and unrelated overrides', async () => {
  const root = await temporaryProject();
  const file = join(root, 'pnpm-workspace.yaml');
  await writeFile(
    file,
    '# Workspace policy\npackages: [apps/*]\ncatalog: { typescript: "^7.0.2" }\n' +
      'allowBuilds: { esbuild: false, workerd: true }\n' +
      'overrides: { vite: "^8.0.0", foo: "^2.0.0" }\n' +
      'peerDependencyRules: { allowedVersions: { react: "19" } }\n',
  );
  configureVitePlusScaffold(root, 'pnpm', {});
  const content = await readFile(file, 'utf8');
  expect(content).toContain('# Workspace policy');
  expect(parse(content)).toEqual({
    packages: ['apps/*'],
    catalog: { typescript: '^7.0.2' },
    allowBuilds: { esbuild: false, workerd: true },
    overrides: { foo: '^2.0.0', 'vite@*': SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES.vite },
    peerDependencyRules: { allowedVersions: { react: '19', vite: '*' } },
  });
});

it('preserves Yarn registry settings while selecting the supported node-modules linker', async () => {
  const root = await temporaryProject();
  await writeFile(join(root, '.yarnrc.yml'), 'npmRegistryServer: https://registry.npmjs.org\n');
  const pkg = { resolutions: { foo: '^2.0.0' } };
  configureVitePlusScaffold(root, 'yarn', pkg);
  expect(pkg.resolutions).toEqual({
    foo: '^2.0.0',
    vite: SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES.vite,
  });
  expect(parse(await readFile(join(root, '.yarnrc.yml'), 'utf8'))).toEqual({
    npmRegistryServer: 'https://registry.npmjs.org',
    nodeLinker: 'node-modules',
  });
});

it('fails before overwriting malformed workspace configuration', async () => {
  const root = await temporaryProject();
  const file = join(root, 'pnpm-workspace.yaml');
  const malformed = 'overrides: [unclosed\n';
  await writeFile(file, malformed);
  expect(() => configureVitePlusScaffold(root, 'pnpm', {})).toThrow(
    'Could not parse pnpm-workspace.yaml',
  );
  expect(await readFile(file, 'utf8')).toBe(malformed);
});

it.each([
  ['npm', { overrides: { vite: '^8.0.10' } }, '^8.0.10'],
  ['npm', { overrides: { vite: { '.': '^8.1.0', esbuild: '0.25.0' } } }, '^8.1.0'],
  ['npm', { overrides: { vite: '$vite' } }, undefined],
  ['bun', { overrides: { vite: SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES.vite } }, undefined],
  ['yarn', { resolutions: { vite: '8.4.4' } }, '8.4.4'],
  ['pnpm', { pnpm: { overrides: { 'vite@*': '^8.2.0' } } }, '^8.2.0'],
] as const)('reads the %s Vite pin from %j', async (packageManager, pkg, pin) => {
  expect(readVitePin(await temporaryProject(), packageManager, pkg)).toBe(pin);
});
