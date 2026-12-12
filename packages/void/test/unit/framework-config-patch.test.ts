import { describe, expect, it } from 'vite-plus/test';
import { patchAstroConfig } from '../../src/cli/framework-config-patch.ts';

/** The patched source. Also checks that a second run finds nothing to add. */
function patched(source: string, file = 'astro.config.mjs'): string {
  const result = patchAstroConfig(file, source);
  if ('conflicts' in result) {
    throw new Error(`Unexpected conflicts: ${result.conflicts.join(' ')}`);
  }
  expect(patchAstroConfig(file, result.code)).toEqual({ code: result.code, added: [] });
  return result.code;
}

function conflicts(source: string, file = 'astro.config.mjs'): Array<string> {
  const result = patchAstroConfig(file, source);
  return 'conflicts' in result ? result.conflicts : [];
}

describe('Astro config patching', () => {
  it('adds the Cloudflare adapter and voidPlugin() to a new Astro app', () => {
    const source = `// @ts-check
import { defineConfig } from 'astro/config';

// https://astro.build/config
export default defineConfig({});
`;
    expect(patchAstroConfig('astro.config.mjs', source)).toEqual({
      code: `// @ts-check
import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import { voidPlugin } from 'void';

// https://astro.build/config
export default defineConfig({
  adapter: cloudflare({ configPath: './.void-wrangler.jsonc' }),
  vite: { plugins: [voidPlugin()] },
});
`,
      added: ['the Cloudflare adapter', 'voidPlugin()'],
    });
  });

  it('adds keys ahead of the existing ones, in their indentation', () => {
    const source = `import { defineConfig } from 'astro/config';

export default defineConfig({
\tsite: 'https://example.com',
\tvite: {
\t\tserver: { port: 3000 },
\t},
});
`;
    expect(patched(source)).toBe(`import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import { voidPlugin } from 'void';

export default defineConfig({
\tadapter: cloudflare({ configPath: './.void-wrangler.jsonc' }),
\tsite: 'https://example.com',
\tvite: {
\t\tplugins: [voidPlugin()],
\t\tserver: { port: 3000 },
\t},
});
`);
  });

  it('edits a config that fits on one line', () => {
    const source = `import { defineConfig } from 'astro/config';
export default defineConfig({ site: 'https://example.com', vite: {} });
`;
    expect(patched(source)).toBe(`import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import { voidPlugin } from 'void';
export default defineConfig({ adapter: cloudflare({ configPath: './.void-wrangler.jsonc' }), site: 'https://example.com', vite: { plugins: [voidPlugin()] } });
`);
  });

  it.each([
    ['a multiline comment', ' /*\n  Keep the site static\n*/', '\n'],
    ['a line comment', ' // Astro configuration', '\r\n'],
    ['the export on the same line', '', ' '],
  ])('inserts imports at a statement boundary with %s', (_, comment, separator) => {
    const declaration = `import { defineConfig } from 'astro/config';${comment}`;
    const source = `${declaration}${separator}export default defineConfig({
  site: 'https://example.com',
});
`;
    const eol = separator === '\r\n' ? separator : '\n';
    expect(patched(source)).toContain(
      [
        declaration,
        "import cloudflare from '@astrojs/cloudflare';",
        "import { voidPlugin } from 'void';",
        'export default defineConfig({',
      ].join(eol),
    );
  });

  it('keeps imports outside an export that starts on the same line as a pragma', () => {
    expect(
      patched('/* @ts-check */ export default {\n  site: "https://example.com",\n};'),
    ).toContain("/* @ts-check */\nimport cloudflare from '@astrojs/cloudflare';");
  });

  it('keeps a leading @ts-check comment first in a config without imports', () => {
    const source = `// @ts-check

/** @type {import('astro').AstroUserConfig} */
export default {
  site: 'https://example.com',
};
`;
    expect(patched(source)).toBe(`// @ts-check
import cloudflare from '@astrojs/cloudflare';
import { voidPlugin } from 'void';

/** @type {import('astro').AstroUserConfig} */
export default {
  adapter: cloudflare({ configPath: './.void-wrangler.jsonc' }),
  vite: { plugins: [voidPlugin()] },
  site: 'https://example.com',
};
`);
  });

  it('separates new imports from the code of a config without imports', () => {
    expect(patched('export default {}\n')).toBe(`import cloudflare from '@astrojs/cloudflare'
import { voidPlugin } from 'void'

export default {
  adapter: cloudflare({ configPath: './.void-wrangler.jsonc' }),
  vite: { plugins: [voidPlugin()] },
}
`);
  });

  it('finds the config object under type assertions and parentheses', () => {
    const source = `import type { AstroUserConfig } from 'astro';

export default ({ site: 'https://example.com' }) satisfies AstroUserConfig;
`;
    expect(patched(source, 'astro.config.ts')).toContain(
      `export default ({ adapter: cloudflare({ configPath: './.void-wrangler.jsonc' }), vite: { plugins: [voidPlugin()] }, site: 'https://example.com' }) satisfies AstroUserConfig;`,
    );
  });

  it('follows the quotes, semicolons and line endings of the source', () => {
    const source = `import { defineConfig } from "astro/config"\r\n\r\nexport default defineConfig({\r\n  site: "https://example.com",\r\n})\r\n`;
    expect(patched(source)).toBe(
      `import { defineConfig } from "astro/config"\r\nimport cloudflare from "@astrojs/cloudflare"\r\nimport { voidPlugin } from "void"\r\n\r\nexport default defineConfig({\r\n  adapter: cloudflare({ configPath: "./.void-wrangler.jsonc" }),\r\n  vite: { plugins: [voidPlugin()] },\r\n  site: "https://example.com",\r\n})\r\n`,
    );
  });

  it.each([
    ['cloudflare()', `cloudflare({ configPath: './.void-wrangler.jsonc' })`],
    ['cloudflare({})', `cloudflare({ configPath: './.void-wrangler.jsonc' })`],
    [
      `cloudflare({ imageService: 'compile' })`,
      `cloudflare({ configPath: './.void-wrangler.jsonc', imageService: 'compile' })`,
    ],
    [
      `cloudflare({\n    imageService: 'compile',\n  })`,
      `cloudflare({\n    configPath: './.void-wrangler.jsonc',\n    imageService: 'compile',\n  })`,
    ],
  ])('points the existing adapter %s at the generated Cloudflare config', (before, after) => {
    const source = (adapter: string): string => `import cloudflare from '@astrojs/cloudflare';
import { defineConfig } from 'astro/config';
import { voidPlugin } from 'void';

export default defineConfig({
  adapter: ${adapter},
  vite: { plugins: [voidPlugin()] },
});
`;
    expect(patchAstroConfig('astro.config.mjs', source(before))).toEqual({
      code: source(after),
      added: ["the adapter's configPath"],
    });
  });

  it.each([
    ['plugins: [tailwind()]', 'plugins: [voidPlugin(), tailwind()]'],
    ['plugins: []', 'plugins: [voidPlugin()]'],
    [
      'plugins: [\n      tailwind(),\n    ]',
      'plugins: [\n      voidPlugin(),\n      tailwind(),\n    ]',
    ],
  ])('adds voidPlugin() to the existing %s', (before, after) => {
    const source = (plugins: string, imports = ''): string =>
      `import cloudflare from '@astrojs/cloudflare';
import tailwind from '@tailwindcss/vite';
${imports}
export default {
  adapter: cloudflare({ configPath: './.void-wrangler.jsonc' }),
  vite: {
    ${plugins},
  },
};
`;
    expect(patched(source(before))).toBe(source(after, `import { voidPlugin } from 'void';\n`));
  });

  it('reuses the names that the config imports the adapter and the plugin under', () => {
    const source = `import cf from '@astrojs/cloudflare';
import { voidPlugin as voidVite } from 'void';

export default { vite: { plugins: [] } };
`;
    expect(patched(source)).toBe(`import cf from '@astrojs/cloudflare';
import { voidPlugin as voidVite } from 'void';

export default { adapter: cf({ configPath: './.void-wrangler.jsonc' }), vite: { plugins: [voidVite()] } };
`);
  });

  it.each([
    `adapter: cloudflare({ configPath: './.void-wrangler.jsonc' }),\n  vite: { plugins: [voidPlugin()] },`,
    // The same file without the leading `./`, and the plugin's array spread into the list.
    `adapter: cloudflare({ configPath: '.void-wrangler.jsonc' }),\n  vite: { plugins: [...voidPlugin(), other()] },`,
    `adapter: (cloudflare({ configPath: './.void-wrangler.jsonc' })),\n  vite: { plugins: [voidPlugin() as PluginOption] },`,
  ])('leaves a complete config as it is: %s', (keys) => {
    const source = `import cloudflare from '@astrojs/cloudflare';
import { defineConfig } from 'astro/config';
import { voidPlugin } from 'void';

export default defineConfig({
  ${keys}
});
`;
    expect(patchAstroConfig('astro.config.ts', source)).toEqual({ code: source, added: [] });
  });

  it.each(['Void.voidPlugin()', '...Void.voidPlugin()', "Void['voidPlugin']()"])(
    'recognizes the namespace import in %s',
    (plugin) => {
      const source = `import cloudflare from '@astrojs/cloudflare';
import * as Void from 'void';
export default {
  adapter: cloudflare({ configPath: './.void-wrangler.jsonc' }),
  vite: { plugins: [${plugin}] },
};`;
      expect(patched(source)).toBe(source);
    },
  );

  it.each([
    ['', 'tailwindcss(), ...(process.env.ANALYZE ? [visualizer()] : [])'],
    ['const base = [tailwind()];', '...base'],
    ['import { plugins } from "./shared.js";', '...plugins'],
    ['import { plugins } from "./shared.js";', 'plugins'],
    ['import { makePlugins } from "./shared.js";', 'makePlugins()'],
  ])('adds Void alongside unrelated plugins: %s [%s]', (setup, plugins) => {
    const source = `${setup}\nexport default { vite: { plugins: [${plugins}] } };`;
    expect(patched(source)).toContain(`plugins: [voidPlugin(), ${plugins}]`);
  });

  it.each([
    ['import { voidPlugin } from "void";', 'enabled && voidPlugin()'],
    ['import { voidPlugin as plugin } from "void";', 'enabled ? plugin() : false'],
    ['import * as Void from "void";', 'enabled && Void.voidPlugin()'],
    ['import { voidPlugin } from "void"; const plugins = [voidPlugin()];', '...plugins'],
    ['import { voidPlugin } from "void"; const plugins = voidPlugin();', 'plugins'],
    ['import { voidPlugin } from "void"; const plugin = voidPlugin();', 'enabled && plugin'],
    ['import { voidPlugin } from "void"; const alias = voidPlugin;', 'alias()'],
    ['import { voidPlugin } from "void";', 'wrap(voidPlugin())'],
  ])('leaves an indirect plugin registration for manual setup: %s [%s]', (imports, plugin) => {
    const source = `${imports}\nexport default { vite: { plugins: [${plugin}] } };`;
    expect(conflicts(source)).toEqual(['`vite.plugins` may already include `voidPlugin()`.']);
  });

  it.each([
    ['let extra; if (enabled) extra = voidPlugin();', 'extra'],
    ['const extra = []; if (enabled) extra.push(voidPlugin());', 'extra'],
    ['class Options { static plugins = [voidPlugin()]; }', 'Options.plugins'],
    ['function plugins(extra = voidPlugin()) { return extra; }', 'plugins()'],
    ['const options = {}; options.plugins = [voidPlugin()];', 'options.plugins'],
  ])('detects indirect plugin registration through %s', (setup, plugin) => {
    const source = `import { voidPlugin } from 'void';
${setup}
export default { vite: { plugins: [${plugin}] } };`;
    expect(conflicts(source)).toEqual(['`vite.plugins` may already include `voidPlugin()`.']);
  });

  it.each(['', 'vite: {},', 'vite: { plugins: [] },'])(
    'respects plugins registered by an Astro integration with %s',
    (vite) => {
      const source = `import { voidPlugin } from 'void';
export default {
  ${vite}
  integrations: [{
    name: 'local',
    hooks: {
      'astro:config:setup'({ updateConfig }) {
        updateConfig({ vite: { plugins: [voidPlugin()] } });
      },
    },
  }],
};`;
      expect(conflicts(source)).toEqual(['`vite.plugins` may already include `voidPlugin()`.']);
    },
  );

  it('does not mistake a different function for the plugin from void', () => {
    const source = `const voidPlugin = () => ({ name: 'other' });
export default { vite: { plugins: [voidPlugin()] } };`;
    expect(conflicts(source)).toEqual(['The name `voidPlugin` is already in use.']);
  });

  it('still adds Void alongside unrelated plugins and plugin options', () => {
    const source = `import { voidPlugin } from 'void';
import tailwind from '@tailwindcss/vite';
function other(voidPlugin) { return voidPlugin(); }
const custom = { name: 'custom' };
export default { vite: { plugins: [custom, enabled && tailwind({ voidPlugin: false })] } };`;
    expect(patched(source)).toContain('plugins: [voidPlugin(), custom, enabled && tailwind(');
  });

  it('ignores config text in comments and strings', () => {
    const source = `import { defineConfig } from 'astro/config';
// adapter: cloudflare({ configPath: './.void-wrangler.jsonc' })
const note = 'vite: { plugins: [voidPlugin()] }';
export default defineConfig({ site: note });
`;
    const updated = patched(source);
    expect(updated).toContain(
      `defineConfig({ adapter: cloudflare({ configPath: './.void-wrangler.jsonc' }), vite: { plugins: [voidPlugin()] }, site: note })`,
    );
    expect(updated).toContain(`const note = 'vite: { plugins: [voidPlugin()] }';`);
  });

  it.each([
    [
      `import node from '@astrojs/node';\nexport default { adapter: node({ mode: 'standalone' }) };`,
      '`adapter` is set to something other than the Cloudflare adapter.',
    ],
    [
      `import cloudflare from '@astrojs/cloudflare';\nexport default { adapter: process.env.CI ? cloudflare() : undefined };`,
      '`adapter` is set to something other than the Cloudflare adapter.',
    ],
    [
      `import cloudflare from '@astrojs/cloudflare';\nconst options = {};\nexport default { adapter: cloudflare(options) };`,
      "The Cloudflare adapter's options are not an object literal.",
    ],
    [
      `import cloudflare from '@astrojs/cloudflare';\nexport default { adapter: cloudflare({ configPath: './wrangler.custom.jsonc' }) };`,
      "The Cloudflare adapter's `configPath` is not `./.void-wrangler.jsonc`.",
    ],
    [
      `import cloudflare from '@astrojs/cloudflare';\nexport default { adapter: cloudflare({ configPath: process.env.CONFIG }) };`,
      "The Cloudflare adapter's `configPath` is not `./.void-wrangler.jsonc`.",
    ],
    [
      `import cloudflare from '@astrojs/cloudflare';\nconst shared = {};\nexport default { adapter: cloudflare({ ...shared }) };`,
      "A spread or computed key may already set the Cloudflare adapter's `configPath`.",
    ],
    [
      `import { voidPlugin } from 'void';\nconst shared = {};\nexport default { ...shared, vite: { plugins: [voidPlugin()] } };`,
      'A spread or computed key may already set `adapter`.',
    ],
    [
      `import cloudflare from '@astrojs/cloudflare';\nconst key = 'vite';\nexport default { [key]: {}, adapter: cloudflare() };`,
      'A spread or computed key may already set `vite`.',
    ],
    [
      `import cloudflare from '@astrojs/cloudflare';\nexport default { adapter: cloudflare(), adapter: cloudflare() };`,
      'The config sets `adapter` more than once.',
    ],
    [
      `import cloudflare from '@astrojs/cloudflare';\nconst vite = {};\nexport default { adapter: cloudflare(), vite };`,
      '`vite` is not an object literal.',
    ],
    [
      `import cloudflare from '@astrojs/cloudflare';\nexport default { adapter: cloudflare(), get vite() { return {}; } };`,
      '`vite` is not an object literal.',
    ],
    [
      `import cloudflare from '@astrojs/cloudflare';\nconst shared = {};\nexport default { adapter: cloudflare(), vite: { ...shared } };`,
      'A spread or computed key may already set `vite.plugins`.',
    ],
    [
      `import cloudflare from '@astrojs/cloudflare';\nexport default { adapter: cloudflare(), vite: { plugins: getPlugins() } };`,
      '`vite.plugins` is not an array literal.',
    ],
    [
      `import cloudflare from '@astrojs/cloudflare';\nimport { overrides } from './overrides.js';\nexport default { adapter: cloudflare(), ...overrides, vite: { plugins: [] } };`,
      'A spread or computed key after `adapter` may replace it.',
    ],
    [
      `import cloudflare from '@astrojs/cloudflare';\nconst key = 'adapter';\nexport default { adapter: cloudflare(), [key]: undefined, vite: { plugins: [] } };`,
      'A spread or computed key after `adapter` may replace it.',
    ],
    [
      `import cloudflare from '@astrojs/cloudflare';\nimport { options } from './options.js';\nexport default { adapter: cloudflare({ configPath: './.void-wrangler.jsonc', ...options }), vite: { plugins: [] } };`,
      "A spread or computed key after the Cloudflare adapter's `configPath` may replace it.",
    ],
    [
      `import cloudflare from '@astrojs/cloudflare';\nimport { voidPlugin } from 'void';\nimport { shared } from './vite.shared.js';\nexport default { adapter: cloudflare(), vite: { plugins: [voidPlugin()], ...shared } };`,
      'A spread or computed key after `vite.plugins` may replace it.',
    ],
    [
      `import { cloudflare } from '@cloudflare/vite-plugin';\nexport default { vite: { plugins: [cloudflare()] } };`,
      'The name `cloudflare` is already in use.',
    ],
    [
      `import cloudflare from '@astrojs/cloudflare';\nconst { voidPlugin } = await import('./plugins.js');\nexport default { adapter: cloudflare(), vite: { plugins: [] } };`,
      'The name `voidPlugin` is already in use.',
    ],
    [`export default defineConfig();`, 'Void could not find the exported config object.'],
    [
      `const config = { site: 'https://example.com' };\nexport default config;`,
      'Void could not find the exported config object.',
    ],
    [`module.exports = {};`, 'Void could not find the exported config object.'],
    [`export default {`, 'The file has a syntax error.'],
  ])('reports a config that it cannot edit safely: %s', (source, reason) => {
    expect(patchAstroConfig('astro.config.mjs', source)).toEqual({ conflicts: [reason] });
  });

  it('edits keys that follow a spread, which cannot replace them', () => {
    const source = `import cloudflare from '@astrojs/cloudflare';
import { base, viteBase } from './base.js';

export default {
  ...base,
  adapter: cloudflare({ ...base.adapter, imageService: 'compile' }),
  vite: { ...viteBase, plugins: [] },
};
`;
    // The options spread comes before any `configPath`, so it may set one already.
    expect(conflicts(source)).toEqual([
      "A spread or computed key may already set the Cloudflare adapter's `configPath`.",
    ]);
    expect(patched(source.replace('...base.adapter, ', '')))
      .toBe(`import cloudflare from '@astrojs/cloudflare';
import { base, viteBase } from './base.js';
import { voidPlugin } from 'void';

export default {
  ...base,
  adapter: cloudflare({ configPath: './.void-wrangler.jsonc', imageService: 'compile' }),
  vite: { ...viteBase, plugins: [voidPlugin()] },
};
`);
  });

  it('adds nothing to keys that a later spread may replace', () => {
    const source = `import cloudflare from '@astrojs/cloudflare';
import { voidPlugin } from 'void';
import { overrides } from './overrides.js';

export default {
  adapter: cloudflare({ configPath: './.void-wrangler.jsonc' }),
  vite: { plugins: [voidPlugin()] },
  ...overrides,
};
`;
    // The config needs no edit, so it may work as it is.
    expect(patchAstroConfig('astro.config.mjs', source)).toEqual({ code: source, added: [] });
    // With the adapter replaced, a new voidPlugin() would fail every request.
    expect(conflicts(source.replace('[voidPlugin()]', '[]'))).toEqual([
      'A spread or computed key after `adapter` may replace it.',
      'A spread or computed key after `vite` may replace it.',
    ]);
  });

  it('reports every conflict of a config', () => {
    const source = `import node from '@astrojs/node';
import { defineConfig } from 'astro/config';
import { sharedVite } from './vite.shared.js';

export default defineConfig({ adapter: node({ mode: 'standalone' }), vite: sharedVite });
`;
    expect(conflicts(source)).toEqual([
      '`adapter` is set to something other than the Cloudflare adapter.',
      '`vite` is not an object literal.',
    ]);
  });
});
