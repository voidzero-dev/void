/**
 * Pages in a built Worker that loads void 1.21 before this version, as when a dependency brings it.
 * The first version to load creates what both share for a page: its nonce, and the modules it renders.
 */
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { createTestApp } from '../../src/testing/index.ts';
import type { TestApp } from '../../src/testing/index.ts';

const repoRoot = join(import.meta.dirname, '../../../..');

/** Reads the nonce through both versions in `beginRequest()`, and starts loading a component. */
const inRequestOfItsOwn = (panel: string) => `const nonces = beginRequest(() => {
  void import('../src/${panel}');
  return 'now=' + useNonce() + ' older=' + globalThis.olderVoid?.pageNonce();
});`;
const imports = (adapter: string) => `import { beginRequest } from 'void';
import { useNonce } from '@void/${adapter}';`;

const adapters: Array<{ adapter: string; plugin: string; files: Record<string, string> }> = [
  {
    adapter: 'react',
    plugin: 'voidReact',
    files: {
      'pages/index.tsx': `${imports('react')}
export default function Page() {
  ${inRequestOfItsOwn('Panel.tsx')}
  return <main>{nonces}</main>;
}
`,
      'src/Panel.tsx': `import './panel.css';
export default () => <p className="panel-marker">panel</p>;
`,
    },
  },
  {
    adapter: 'solid',
    plugin: 'voidSolid',
    files: {
      'pages/index.tsx': `${imports('solid')}
export default function Page() {
  ${inRequestOfItsOwn('Panel.tsx')}
  return <main>{nonces}</main>;
}
`,
      'src/Panel.tsx': `import './panel.css';
export default () => <p class="panel-marker">panel</p>;
`,
    },
  },
  {
    adapter: 'vue',
    plugin: 'voidVue',
    files: {
      'pages/index.vue': `<script setup lang="ts">
${imports('vue')}
${inRequestOfItsOwn('Panel.vue')}
</script>

<template><main>{{ nonces }}</main></template>
`,
      'src/Panel.vue': `<script setup lang="ts">
import './panel.css';
</script>

<template><p class="panel-marker">panel</p></template>
`,
    },
  },
  {
    adapter: 'svelte',
    plugin: 'voidSvelte',
    files: {
      'pages/index.svelte': `<script lang="ts">
${imports('svelte')}
${inRequestOfItsOwn('Panel.svelte')}
</script>

<main>{nonces}</main>
`,
      'src/Panel.svelte': `<script lang="ts">
  import './panel.css';
</script>

<p class="panel-marker">panel</p>
`,
    },
  },
];

describe.each(adapters)('a $adapter page after void 1.21 loaded', ({ adapter, plugin, files }) => {
  let root: string;
  let cleanup: () => Promise<void>;
  let app: TestApp;

  beforeAll(async () => {
    ({ root, cleanup } = await createIsolatedPlayground(repoRoot, `playground/${adapter}-pages`));
    await Promise.all(
      ['db', 'middleware', 'pages', 'public', 'routes', 'src', 'void.config.ts'].map((path) =>
        rm(join(root, path), { recursive: true, force: true }),
      ),
    );
    const allFiles: Record<string, string> = {
      ...files,
      'vite.config.ts': `import { join } from 'node:path';
import { ${plugin} } from '@void/${adapter}/plugin';
import { voidPlugin } from 'void';

// Void's own modules load before anything the app imports, so load the older version with them.
const olderVoidFirst = {
  name: 'older-void-first',
  enforce: 'pre',
  transform(code) {
    if (this.environment.name !== 'client' && /Symbol\\.for\\(["']void\\.page(Nonce|RenderModules)/.test(code) && !code.includes('How void 1.21')) {
      return 'import ' + JSON.stringify(join(import.meta.dirname, 'src/load-older-void.ts')) + ';' + code;
    }
  },
};
export default { plugins: [olderVoidFirst, voidPlugin(), ${plugin}()] };
`,
      'src/load-older-void.ts': `import * as olderVoid from './older-void.ts';
globalThis.olderVoid = olderVoid;
globalThis.olderVoidWasFirst = !globalThis[Symbol.for('void.requestServerApi.v1')];
`,
      'src/panel.css': '.panel-marker { color: rgb(1, 2, 3); }\n',
      'middleware/01.nonce.ts': `import { defineMiddleware } from 'void';
export default defineMiddleware(async (c, next) => {
  c.set('secureHeadersNonce', 'n1');
  await next();
});
`,
      'routes/first.ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => c.json(globalThis.olderVoidWasFirst));
`,
    };
    await Promise.all(
      Object.entries(allFiles).map(async ([path, contents]) => {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), contents);
      }),
    );
    await copyFile(
      join(import.meta.dirname, '../fixtures/void-1.21-request.ts'),
      join(root, 'src/older-void.ts'),
    );
    await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
    app = await createTestApp({ root });
  }, 120_000);

  afterAll(async () => {
    await app?.dispose();
    await cleanup?.();
  });

  it('keeps its nonce and its stylesheets in beginRequest()', async () => {
    expect(await (await app.fetch('/first')).json()).toBe(true);
    // The second request renders with the component already loaded.
    for (const _ of ['cold', 'warm']) {
      const html = await (await app.fetch('/')).text();
      expect(html).toContain('now=n1 older=n1');
      const head = html.slice(0, html.indexOf('</head>'));
      const hrefs = [...head.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)];
      const css = await Promise.all(hrefs.map(async ([, href]) => (await app.fetch(href)).text()));
      expect(css.join('')).toContain('.panel-marker');
    }
  });
});
