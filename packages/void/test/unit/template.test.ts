import { readFile } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { describe, expect, it } from 'vite-plus/test';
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
    expect(config).toContain('jsPlugins: ["void/oxlint-plugin"]');
    expect(config).toContain('"void/import-cloudflare-types": "error"');
    expect(config).toContain('"void/no-shared-request-state": "warn"');
    expect(config).toContain('"void/no-server-import-in-page": "warn"');
    expect(config).toContain('"void/no-internals": "warn"');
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
