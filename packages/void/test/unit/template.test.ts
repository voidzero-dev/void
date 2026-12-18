import { readFile } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { describe, expect, it } from 'vite-plus/test';
import { parseVersion, satisfiesRange } from '../../src/cli/runtime-support.ts';
import { createVinextStarterTemplate } from '../../src/cli/template-vinext.ts';
import { createPagesStarterTemplate, SCAFFOLD_FRAMEWORKS } from '../../src/cli/template.ts';

describe.each(['react', 'vue', 'svelte', 'solid'] as const)('%s starter toolchain', (framework) => {
  it('configures Vite+ with linting', () => {
    const template = createPagesStarterTemplate({
      framework,
      starterMode: 'static',
      voidPackageSpec: '^1.11.0',
      adapterPackageSpec: '^1.11.0',
    });
    const config = template.files['vite.config.ts'];
    expect(config).toContain('from "vite-plus"');
    expect(config).toContain(`from "${SCAFFOLD_FRAMEWORKS[framework].adapterPlugin}"`);
    expect(template.devDependencies['@cloudflare/oxlint-config']).toBe('^0.3.0');
    expect(template.devDependencies['vite-plus']).toBeDefined();
    expect(config).toContain('from "@cloudflare/oxlint-config/vite-plus"');
    expect(template.scripts).toMatchObject({
      dev: 'vp dev',
      build: 'vp build',
      preview: 'vp preview',
      check: 'vp check',
      lint: 'vp lint',
      format: 'vp fmt',
    });
    expect(config).toContain('options: { typeAware: true, typeCheck: true }');
    // drizzle-kit writes this metadata on every `void db generate`, not as the formatter would.
    expect(config).toContain('ignorePatterns: ["db/migrations/meta/**"]');
    expect(config).toContain('extends: [cloudflare]');
    expect(config).toContain('env: cloudflare.env');
    expect(config).toContain('...cloudflare.ignorePatterns');
    expect(config).toContain('"**/.void/**"');
  });
});

describe('React starter', () => {
  // The starter copies this range from the optional peer of the @vitejs/plugin-react that
  // @void/react installs, so a catalog bump that moves the peer must update the starter too.
  it("pins oxc-transform-react to @vitejs/plugin-react's peer range", async () => {
    const pluginReactManifest = findPackageJSON(
      '@vitejs/plugin-react',
      new URL('../../../react/package.json', import.meta.url),
    );
    expect(pluginReactManifest).toBeDefined();
    const pluginReact = JSON.parse(await readFile(pluginReactManifest!, 'utf8'));

    expect(SCAFFOLD_FRAMEWORKS.react.devDependencies?.['oxc-transform-react']).toBe(
      pluginReact.peerDependencies['oxc-transform-react'],
    );
  });
});

describe('vinext starter', () => {
  // The starter's ranges must allow the vinext release the playground tests and its peers.
  it("meets the peer ranges of the playground's vinext", async () => {
    const manifest = findPackageJSON(
      'vinext',
      new URL('../../../../playground/vinext-app/package.json', import.meta.url),
    );
    expect(manifest).toBeDefined();
    const vinext = JSON.parse(await readFile(manifest!, 'utf8'));
    const template = createVinextStarterTemplate({
      starterMode: 'static',
      voidPackageSpec: '^1.11.0',
    });
    const ranges: Record<string, string> = {
      ...template.dependencies,
      ...template.devDependencies,
    };

    expect(satisfiesRange(parseVersion(vinext.version)!, ranges.vinext)).toBe(true);
    for (const name of [
      'react',
      'react-dom',
      'react-server-dom-webpack',
      '@vitejs/plugin-rsc',
      '@vitejs/plugin-react',
    ]) {
      const floor = parseVersion(ranges[name].replace(/^\^/, ''));
      expect(satisfiesRange(floor!, vinext.peerDependencies[name]), name).toBe(true);
    }
  });
});
