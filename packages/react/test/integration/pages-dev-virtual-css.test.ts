import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';

const files = {
  // The plugin keeps its id as it is, without the `\0` that Vite's docs recommend.
  'vite.config.ts': `import { voidReact } from '@void/react/plugin';
import { voidPlugin } from 'void';

const theme = {
  name: 'theme',
  resolveId: (id) => (id === 'virtual:theme' ? id : undefined),
  load: (id) =>
    id === 'virtual:theme'
      ? "import '/src/theme.css'; import css from '/src/widget.css?inline'; " +
        "export const theme = css.includes('.widget-only') ? 'dark' : 'missing';"
      : undefined,
};

export default { plugins: [theme, voidPlugin(), voidReact()] };
`,
  'src/widget.css': '.widget-only { display: none; }\n',
  'src/theme.css': '.theme-marker { color: rgb(1, 2, 3); }\n',
  'pages/index.tsx': `import { theme } from 'virtual:theme';
import { fetch } from 'void/client';

export default function IndexPage() {
  return <button className="theme-marker" onClick={() => fetch('/api/hello')}>{theme}</button>;
}
`,
};

it('inlines the CSS of virtual modules without a null byte in vp dev', async () => {
  const { root, cleanup } = await createIsolatedPlayground(
    fileURLToPath(new URL('../../../..', import.meta.url)),
    'playground/react-pages',
  );
  let child: ReturnType<typeof spawnFixtureServer> | undefined;
  try {
    await Promise.all(
      ['db', 'middleware', 'pages', 'public', 'routes', 'src', 'void.config.ts'].map(
        async (path) => {
          await rm(join(root, path), { recursive: true, force: true });
        },
      ),
    );
    for (const [path, contents] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), contents);
    }
    const server = await startServer(
      (port) => (child = spawnFixtureServer(root, 'dev', port)),
      60_000,
    );

    const html = await (await fetch(server.base)).text();

    expect(html).toContain('dark</button>');
    const head = html.slice(0, html.indexOf('</head>'));
    expect(head).toMatch(/<style[^>]*>\s*\.theme-marker\s*\{/);
    expect(head).not.toContain('.widget-only');
    expect(server.output()).not.toContain('Skipping dev CSS traversal');
  } finally {
    if (child) {
      await killChild(child);
    }
    await cleanup();
  }
}, 90_000);
