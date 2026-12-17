import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vite-plus/test';
import { parse } from 'yaml';
import { configureVitePlusScaffold, readVitePin } from '../../src/cli/init-vite-plus.ts';
import { SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES } from '../../src/cli/template.ts';

const roots: Array<string> = [];
function temporaryProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'void-viteplus-config-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

it('preserves pnpm catalogs, build approvals, comments, and unrelated overrides', () => {
  const root = temporaryProject();
  const file = join(root, 'pnpm-workspace.yaml');
  writeFileSync(
    file,
    '# Workspace policy\npackages: [apps/*]\ncatalog: { typescript: "^7.0.2" }\n' +
      'allowBuilds: { esbuild: false, workerd: true }\n' +
      'overrides: { vite: "npm:@voidzero-dev/vite-plus-core@8.4.1000", foo: "^2.0.0" }\n' +
      'peerDependencyRules: { allowedVersions: { react: "19" } }\n',
  );
  configureVitePlusScaffold(root, 'pnpm', {});
  const content = readFileSync(file, 'utf8');
  expect(content).toContain('# Workspace policy');
  expect(parse(content)).toEqual({
    packages: ['apps/*'],
    catalog: { typescript: '^7.0.2' },
    allowBuilds: { esbuild: false, workerd: true },
    overrides: { foo: '^2.0.0', 'vite@*': SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES.vite },
    peerDependencyRules: { allowedVersions: { react: '19', vite: '*' } },
  });
});

it('preserves Yarn registry settings while selecting the supported node-modules linker', () => {
  const root = temporaryProject();
  writeFileSync(join(root, '.yarnrc.yml'), 'npmRegistryServer: https://registry.npmjs.org\n');
  const pkg = { resolutions: { foo: '^2.0.0' } };
  configureVitePlusScaffold(root, 'yarn', pkg);
  expect(pkg.resolutions).toEqual({
    foo: '^2.0.0',
    vite: SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES.vite,
  });
  expect(parse(readFileSync(join(root, '.yarnrc.yml'), 'utf8'))).toEqual({
    npmRegistryServer: 'https://registry.npmjs.org',
    nodeLinker: 'node-modules',
  });
});

it('writes nothing and reports explicit settings that conflict with Vite+', () => {
  const root = temporaryProject();
  const yarnrc = join(root, '.yarnrc.yml');
  writeFileSync(yarnrc, 'nodeLinker: pnp\n');
  const pkg = { resolutions: { vite: '7.3.0', foo: '^2.0.0' } };
  expect(configureVitePlusScaffold(root, 'yarn', pkg)).toBe(
    `Vite+ needs \`resolutions.vite: ${SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES.vite}\` in package.json and ` +
      '`nodeLinker: node-modules` in .yarnrc.yml. ' +
      'Void kept your `resolutions.vite: 7.3.0` and `nodeLinker: pnp`; update them to use Vite+',
  );
  expect(pkg.resolutions).toEqual({ vite: '7.3.0', foo: '^2.0.0' });
  expect(readFileSync(yarnrc, 'utf8')).toBe('nodeLinker: pnp\n');
});

it('fails before overwriting malformed workspace configuration', () => {
  const root = temporaryProject();
  const file = join(root, 'pnpm-workspace.yaml');
  const malformed = 'overrides: [unclosed\n';
  writeFileSync(file, malformed);
  expect(() => configureVitePlusScaffold(root, 'pnpm', {})).toThrow(
    'Could not parse pnpm-workspace.yaml',
  );
  expect(readFileSync(file, 'utf8')).toBe(malformed);
});

it.each([
  ['npm', { overrides: { vite: '^8.0.10' } }, '^8.0.10'],
  ['npm', { overrides: { vite: { '.': '^8.1.0', esbuild: '0.25.0' } } }, '^8.1.0'],
  ['npm', { overrides: { vite: '$vite' } }, undefined],
  ['bun', { overrides: { vite: SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES.vite } }, undefined],
  ['yarn', { resolutions: { vite: '8.4.4' } }, '8.4.4'],
  ['pnpm', { pnpm: { overrides: { 'vite@*': '^8.2.0' } } }, '^8.2.0'],
] as const)('reads the %s Vite pin from %j', (packageManager, pkg, pin) => {
  expect(readVitePin(temporaryProject(), packageManager, pkg)).toBe(pin);
});
