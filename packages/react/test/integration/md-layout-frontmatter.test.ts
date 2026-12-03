// The Markdown plugin source needs its ambient module declarations in this package's typecheck.
// eslint-disable-next-line typescript/triple-slash-reference -- env.d.ts has no exports to import.
/// <reference path="../../../md/src/env.d.ts" />
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';
import { expect, it } from 'vite-plus/test';
import { waitForIslandsHydrated } from '../../../../test/browser-helpers.ts';
import { createPackageFixtureDir } from '../../../../test/integration-helpers.ts';
import { openIslandPage } from '../../../../test/island-page-browser.ts';
import type { IslandPageVisit } from '../../../../test/island-page-browser.ts';
import { voidMarkdown } from '../../../md/src/plugin.ts';
import { islandFrontmatterScript } from '../../../void/src/pages/serialize.ts';
import { imagePlugin } from '../../../void/src/plugin-image.ts';
import { islandsPlugin } from '../../src/plugin-islands.ts';
import { pagesPlugin } from '../../src/plugin-pages.ts';

const ISLAND_FRONTMATTER_SCRIPT = islandFrontmatterScript({ title: 'Hello from frontmatter' });

type IslandRenderer = {
  renderIslandPage(
    page: { component: string; props: Record<string, unknown> },
    assetTags: { css: string; preloads: string; body: string },
  ): Promise<string>;
};

it('a layout reads the frontmatter of the Markdown page it wraps', async () => {
  const root = createPackageFixtureDir(join(import.meta.dirname, '../..'), '__tmp_md_frontmatter_');
  const pages = join(root, 'pages');
  mkdirSync(pages);
  writeFileSync(
    join(pages, 'layout.tsx'),
    `import { useFrontmatter } from "@void/md";
export default function Layout({ children }) {
  return <div><p id="fm">{useFrontmatter().title}</p>{children}</div>;
}`,
  );
  writeFileSync(join(pages, 'index.md'), '---\ntitle: Hello from frontmatter\n---\n\n# Body\n');

  const server = await createServer({
    root,
    configFile: false,
    cacheDir: join(root, '.vite'),
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, ws: false },
    resolve: { alias: { '@void/react': join(import.meta.dirname, '../../src/runtime/index.ts') } },
    // The Markdown plugin picks its output from the adapter's pages plugin name.
    plugins: [...voidMarkdown(), { name: 'void-react:pages' }, ...islandsPlugin(pages)],
  });
  try {
    const renderer = (await server.ssrLoadModule(
      'virtual:void-islands-renderer',
    )) as IslandRenderer;
    const html = await renderer.renderIslandPage(
      { component: 'index', props: {} },
      { css: '', preloads: '', body: '' },
    );
    expect(html).toContain('<p id="fm">Hello from frontmatter</p>');
    expect(html).toContain('Body</h1>');
    // No island on the page, so the frontmatter stays on the server.
    expect(html).not.toContain('__void_frontmatter');
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('an island reads the same frontmatter in the browser as on the server', async () => {
  const root = createPackageFixtureDir(
    join(import.meta.dirname, '../..'),
    '__tmp_md_island_frontmatter_',
  );
  mkdirSync(join(root, 'pages'));
  mkdirSync(join(root, 'components'));
  writeFileSync(
    join(root, 'pages', 'layout.island.tsx'),
    `import Title from "../components/Title" with { island: "load" };
export default function Layout({ children }) {
  return <div><Title />{children}</div>;
}`,
  );
  writeFileSync(
    join(root, 'components', 'Title.tsx'),
    `import { createElement } from "react";
import { useFrontmatter } from "@void/md";
export default function Title() {
  return createElement("p", { id: "island-fm" }, String(useFrontmatter().title));
}`,
  );
  writeFileSync(
    join(root, 'pages', 'index.md'),
    '---\ntitle: Hello from frontmatter\n---\n\n# Body\n',
  );

  let visit: IslandPageVisit | undefined;
  try {
    visit = await openIslandPage(root, {
      alias: { '@void/react': join(import.meta.dirname, '../../src/runtime/index.ts') },
      plugins: [
        ...react(),
        ...voidMarkdown(),
        pagesPlugin(join(root, 'pages')),
        ...islandsPlugin(join(root, 'pages')),
        // As `voidPlugin()` does: the browser gets the client entry of `void/image`.
        imagePlugin(root, { images: undefined, configFile: 'void.config.ts' }),
      ],
    });
    expect(visit.html).toContain(ISLAND_FRONTMATTER_SCRIPT);
    await waitForIslandsHydrated(visit.page);
    expect(await visit.page.textContent('#island-fm')).toBe('Hello from frontmatter');
    // A server/browser mismatch makes React log a hydration error and re-render the island.
    expect(visit.diagnostics().toLowerCase()).not.toContain('hydrat');
    expect(visit.diagnostics()).not.toContain('pageerror');
  } finally {
    await visit?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('an island that only the Markdown page imports hydrates', async () => {
  const root = createPackageFixtureDir(join(import.meta.dirname, '../..'), '__tmp_md_page_island_');
  mkdirSync(join(root, 'pages'));
  mkdirSync(join(root, 'components'));
  writeFileSync(
    join(root, 'components', 'Title.tsx'),
    `import { createElement } from "react";
import { useFrontmatter } from "@void/md";
export default function Title() {
  return createElement("p", { id: "island-fm" }, String(useFrontmatter().title));
}`,
  );
  writeFileSync(
    join(root, 'pages', 'index.md'),
    `<script>
import Title from "../components/Title" with { island: "load" };
</script>

---
title: Hello from frontmatter
---

<Title />
`,
  );

  let visit: IslandPageVisit | undefined;
  try {
    visit = await openIslandPage(root, {
      alias: { '@void/react': join(import.meta.dirname, '../../src/runtime/index.ts') },
      plugins: [
        ...react(),
        ...voidMarkdown(),
        pagesPlugin(join(root, 'pages')),
        ...islandsPlugin(join(root, 'pages')),
        // As `voidPlugin()` does: the browser gets the client entry of `void/image`.
        imagePlugin(root, { images: undefined, configFile: 'void.config.ts' }),
      ],
    });
    expect(visit.html).toContain(ISLAND_FRONTMATTER_SCRIPT);
    await waitForIslandsHydrated(visit.page);
    expect(await visit.page.textContent('#island-fm')).toBe('Hello from frontmatter');
    expect(visit.diagnostics().toLowerCase()).not.toContain('hydrat');
    expect(visit.diagnostics()).not.toContain('pageerror');
  } finally {
    await visit?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
