import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { normalizePath } from 'vite';
import type { Plugin } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { createLazyRenderPlugin } from '../../src/pages/index.ts';
import { pagesRenderImportsPlugin } from '../../src/pages/render-imports-plugin.ts';

type TransformHandler = (
  this: { resolve: (specifier: string, importer: string) => Promise<{ id: string } | null> },
  code: string,
  id: string,
) => Promise<{ code: string } | undefined>;

/** Holds the app root beside a linked workspace package and a linked Void package. */
let workspace: string;
let root: string;
let pagesDir: string;

beforeAll(async () => {
  workspace = normalizePath(await mkdtemp(join(tmpdir(), 'void-render-imports-')));
  root = `${workspace}/app`;
  pagesDir = `${root}/pages`;
  await mkdir(pagesDir, { recursive: true });
  await mkdir(`${workspace}/ui/src`, { recursive: true });
  await writeFile(`${workspace}/ui/package.json`, JSON.stringify({ name: '@acme/ui' }));
  await mkdir(`${workspace}/void-react/src`, { recursive: true });
  await writeFile(`${workspace}/void-react/package.json`, JSON.stringify({ name: '@void/react' }));
});

afterAll(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function appliesTo(plugin: Plugin, consumer: 'client' | 'server'): boolean {
  const apply = plugin.applyToEnvironment as (environment: {
    config: { consumer: string };
  }) => boolean;
  return apply({ config: { consumer } });
}

/** Runs the plugin's transform on `importer`, resolving `./x` and `../x` beside it. */
async function transform(
  plugin: Plugin,
  code: string,
  importer = `${pagesDir}/index.tsx`,
): Promise<string | undefined> {
  const configResolved = plugin.configResolved as ((config: { root: string }) => void) | undefined;
  configResolved?.({ root });
  const { handler } = plugin.transform as { handler: TransformHandler };
  const result = await handler.call(
    {
      async resolve(specifier) {
        if (!specifier.startsWith('.')) {
          return { id: `${root}/node_modules/${specifier}/index.js` };
        }
        return { id: normalizePath(join(dirname(importer), specifier)) };
      },
    },
    code,
    importer,
  );
  return result?.code;
}

describe('the lazy() render plugin', () => {
  const plugin = createLazyRenderPlugin({
    name: 'test:lazy-render',
    pagesDir: '',
    source: 'react',
    recordFrom: '@void/react/pages-render',
  });

  it('runs in server environments only', () => {
    const scoped = createLazyRenderPlugin({
      name: 'test:lazy-render',
      pagesDir,
      source: 'react',
      recordFrom: '@void/react/pages-render',
    });
    expect(appliesTo(scoped, 'server')).toBe(true);
    expect(appliesTo(scoped, 'client')).toBe(false);
  });

  it('skips apps without a pages directory', () => {
    const scoped = createLazyRenderPlugin({
      name: 'test:lazy-render',
      pagesDir: `${root}/missing`,
      source: 'react',
      recordFrom: '@void/react/pages-render',
    });
    expect(appliesTo(scoped, 'server')).toBe(false);
  });

  it("wraps the framework's lazy()", async () => {
    const code = await transform(
      plugin,
      `import { lazy as load } from 'react';
const Chart = load(() => import('../src/Chart.tsx').then(({ Chart }) => ({ default: Chart })));
`,
    );
    expect(code).toContain(
      `import { recordLazy as __voidRecordLazy } from "@void/react/pages-render";`,
    );
    expect(code).toContain(
      `__voidRecordLazy(load, () => import('../src/Chart.tsx').then(({ Chart }) => ({ default: Chart })))`,
    );
  });

  it('wraps React.lazy from a default or namespace import', async () => {
    const code = await transform(
      plugin,
      `import React from 'react';
import * as R from 'react';
const A = React.lazy(() => import('./A.tsx'));
const B = R.lazy(() => import('./B.tsx'));
`,
    );
    expect(code).toContain(`__voidRecordLazy(React.lazy, () => import('./A.tsx'))`);
    expect(code).toContain(`__voidRecordLazy(R.lazy, () => import('./B.tsx'))`);
  });

  it('leaves lazy() from another module alone', async () => {
    const code = await transform(
      plugin,
      `import { lazy } from './my-lazy.ts';
const Chart = lazy(() => import('./Chart.tsx'));
`,
    );
    expect(code).toBeUndefined();
  });

  it('wraps lazy() whatever its factory looks like', async () => {
    const code = await transform(
      plugin,
      `import { lazy } from 'react';
import { load } from './load.ts';
const Glob = lazy(charts['./Chart.tsx']);
const Helper = lazy(() => load('./Chart.tsx'));
const Either = lazy((wide ? loadWide : loadNarrow));
function lazyWithRetry(factory) {
  return lazy( /* once */ () => retry(factory), );
}
`,
    );
    expect(code).toContain(`const Glob = __voidRecordLazy(lazy, charts['./Chart.tsx']);`);
    expect(code).toContain(`const Helper = __voidRecordLazy(lazy, () => load('./Chart.tsx'));`);
    expect(code).toContain(
      `const Either = __voidRecordLazy(lazy, (wide ? loadWide : loadNarrow));`,
    );
    expect(code).toContain(`return __voidRecordLazy(lazy, () => retry(factory), );`);
  });

  it('leaves a scope alone that declares its own binding with the name', async () => {
    const code = await transform(
      plugin,
      `import { lazy } from 'react';
const Chart = lazy(() => import('./Chart.tsx'));
function wrap() {
  const lazy = (load) => load;
  return lazy(() => import('./Other.tsx'));
}
const image = ({ lazy }) => lazy(() => import('./Image.tsx'));
{
  const lazy = (load) => load;
  lazy(() => import('./Block.tsx'));
}
`,
    );
    expect(code).toContain(`const Chart = __voidRecordLazy(lazy, () => import('./Chart.tsx'));`);
    expect(code).toContain(`return lazy(() => import('./Other.tsx'));`);
    expect(code).toContain(`=> lazy(() => import('./Image.tsx'));`);
    expect(code).toContain(`  lazy(() => import('./Block.tsx'));`);
  });

  it('wraps lazy() in a linked workspace package outside the app root', async () => {
    const code = await transform(
      plugin,
      `import { lazy } from 'react';
const Chart = lazy(() => import('./Chart.tsx'));
`,
      `${workspace}/ui/src/Panel.tsx`,
    );
    // The package may not depend on Void, so it imports the recording the app resolves.
    expect(code).toContain(
      `import { recordLazy as __voidRecordLazy } from "${root}/node_modules/@void/react/pages-render/index.js";`,
    );
    expect(code).toContain(`__voidRecordLazy(lazy, () => import('./Chart.tsx'))`);
  });

  it("leaves Void's own linked packages alone", async () => {
    const code = await transform(
      plugin,
      `import { lazy } from 'react';
const Chart = lazy(() => import('./Chart.tsx'));
`,
      `${workspace}/void-react/src/Panel.tsx`,
    );
    expect(code).toBeUndefined();
  });
});

describe('the import() render plugin', () => {
  it('runs in server environments only', () => {
    const plugin = pagesRenderImportsPlugin(root, pagesDir);
    expect(appliesTo(plugin, 'server')).toBe(true);
    expect(appliesTo(plugin, 'client')).toBe(false);
  });

  it('records app modules and returns the same promise', async () => {
    const plugin = pagesRenderImportsPlugin(root, pagesDir);
    const code = await transform(
      plugin,
      `const chart = import('../src/Chart.tsx');
const pkg = import('some-package');
const computed = import(name);
`,
    );
    expect(code).toContain(
      `import { recordRenderImport as __voidRecordRenderImport } from "void/_pages-render";`,
    );
    expect(code).toContain(`__voidRecordRenderImport("src/Chart.tsx", import('../src/Chart.tsx'))`);
    expect(code).toContain(`import('some-package');`);
    expect(code).toContain(`import(name);`);
  });
});
