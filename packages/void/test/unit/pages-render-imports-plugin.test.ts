import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

let root: string;
let pagesDir: string;

beforeAll(() => {
  root = normalizePath(mkdtempSync(join(tmpdir(), 'void-render-imports-')));
  pagesDir = `${root}/pages`;
  mkdirSync(pagesDir);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function appliesTo(plugin: Plugin, consumer: 'client' | 'server'): boolean {
  const apply = plugin.applyToEnvironment as (environment: {
    config: { consumer: string };
  }) => boolean;
  return apply({ config: { consumer } });
}

/** Runs the plugin's transform on `pages/index.tsx`, resolving `./x` and `../x` beside it. */
async function transform(plugin: Plugin, code: string): Promise<string | undefined> {
  const configResolved = plugin.configResolved as ((config: { root: string }) => void) | undefined;
  configResolved?.({ root });
  const { handler } = plugin.transform as { handler: TransformHandler };
  const result = await handler.call(
    {
      async resolve(specifier) {
        if (!specifier.startsWith('.')) {
          return { id: `${root}/node_modules/${specifier}/index.js` };
        }
        return { id: normalizePath(join(pagesDir, specifier)) };
      },
    },
    code,
    `${pagesDir}/index.tsx`,
  );
  return result?.code;
}

describe('the lazy() render plugin', () => {
  const plugin = createLazyRenderPlugin({
    name: 'test:lazy-render',
    pagesDir: '',
    source: 'react',
    recordFrom: '@void/react/pages-server',
  });

  it('runs in server environments only', () => {
    const scoped = createLazyRenderPlugin({
      name: 'test:lazy-render',
      pagesDir,
      source: 'react',
      recordFrom: '@void/react/pages-server',
    });
    expect(appliesTo(scoped, 'server')).toBe(true);
    expect(appliesTo(scoped, 'client')).toBe(false);
  });

  it('skips apps without a pages directory', () => {
    const scoped = createLazyRenderPlugin({
      name: 'test:lazy-render',
      pagesDir: `${root}/missing`,
      source: 'react',
      recordFrom: '@void/react/pages-server',
    });
    expect(appliesTo(scoped, 'server')).toBe(false);
  });

  it("wraps the framework's lazy() with the modules its factory imports", async () => {
    const code = await transform(
      plugin,
      `import { lazy as load } from 'react';
const Chart = load(() => import('../src/Chart.tsx').then(({ Chart }) => ({ default: Chart })));
`,
    );
    expect(code).toContain(
      `import { recordLazy as __voidRecordLazy } from "@void/react/pages-server";`,
    );
    expect(code).toContain(
      `__voidRecordLazy(load(() => import('../src/Chart.tsx').then(({ Chart }) => ({ default: Chart }))), ["src/Chart.tsx"])`,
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
    expect(code).toContain(
      `__voidRecordLazy(React.lazy(() => import('./A.tsx')), ["pages/A.tsx"])`,
    );
    expect(code).toContain(`__voidRecordLazy(R.lazy(() => import('./B.tsx')), ["pages/B.tsx"])`);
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

  it('leaves factories without exactly one app import() alone', async () => {
    const code = await transform(
      plugin,
      `import { lazy } from 'react';
import { load } from './load.ts';
const Chart = lazy(() => load('./Chart.tsx'));
const Map = lazy(() => import(\`./\${name}.tsx\`));
const Package = lazy(() => import('some-package'));
const Either = lazy(() => (wide ? import('./Wide.tsx') : import('./Narrow.tsx')));
`,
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
