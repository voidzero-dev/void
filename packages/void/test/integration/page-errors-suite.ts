import { mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { spawn } from 'cross-spawn';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { collectBrowserDiagnostics } from '../../../../test/browser-helpers.ts';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground, StartedServer } from '../../../../test/integration-helpers.ts';
import { launchPagesBrowser } from '../../../../test/pages-browser.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { PAGES_PROTOCOL_VERSION } from '../../../edge/src/pages-protocol.ts';
import { deserializePageData } from '../../src/pages/serialize.ts';

const repository = join(import.meta.dirname, '../../../..');
export type PageErrorsFramework = 'react' | 'vue' | 'svelte' | 'solid';

/**
 * Each framework runs from its own test file, so the four fixtures build and serve in parallel
 * workers instead of one after another.
 */
export function describePageErrors(framework: PageErrorsFramework): void {
  describe(`Pages errors with ${framework}`, () => pageErrorsSuite(framework));
}

function pageErrorsSuite(framework: PageErrorsFramework): void {
  let fixture: IsolatedPlayground;
  let child: ReturnType<typeof spawn>;
  let server: StartedServer;
  let browser: Browser;
  let base: string;
  const extension = framework === 'vue' ? 'vue' : framework === 'svelte' ? 'svelte' : 'tsx';
  async function write(path: string, source: string) {
    const file = join(fixture.root, path);
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, source);
  }
  function component(content: string, script = '', layout = false) {
    if (framework === 'vue') {
      return `<script setup>import { Link, useShared, useParams, useRouter } from '@void/vue'; const shared = useShared(); const params = useParams(); defineProps(['error']); ${script}</script><template>${content}${layout ? '<slot />' : ''}</template>`;
    }
    if (framework === 'svelte') {
      return `<script>import { Link, useShared, useParams, useRouter } from '@void/svelte'; let { error, children } = $props(); const shared = useShared(); const params = useParams(); ${script}</script>${content}${layout ? '{@render children?.()}' : ''}`;
    }
    return `import { Link, useShared, useParams, useRouter } from '@void/${framework}'; export default function Component(props) { const shared = useShared(); const params = useParams(); const error = props.error; ${script} return <>${content}${layout ? '{props.children}' : ''}</>; }`;
  }
  beforeAll(async () => {
    fixture = await createIsolatedPlayground(
      repository,
      framework === 'react' ? 'playground/node-app' : `playground/${framework}-pages`,
    );
    const nodeServer = join(fixture.root, 'node_modules/@hono/node-server');
    if (!(await pathExists(nodeServer))) {
      await mkdir(join(nodeServer, '..'), { recursive: true });
      await symlink(
        await realpath(join(repository, 'playground/node-app/node_modules/@hono/node-server')),
        nodeServer,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    }
    await Promise.all(
      ['pages', 'routes', 'middleware', 'db'].map(async (dir) => {
        await rm(join(fixture.root, dir), { recursive: true, force: true });
      }),
    );
    await write(
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: {
          target: 'ESNext',
          module: 'ESNext',
          moduleResolution: 'bundler',
          jsx: 'preserve',
        },
      }),
    );
    await write(
      'void.config.ts',
      `import { defineConfig } from 'void/config'; export default defineConfig({target:'node',head:{titleTemplate:'%s | Error tests'}});`,
    );
    await write(
      'middleware/shared.ts',
      `import { defineMiddleware } from 'void/handler'; export default defineMiddleware(async (c,next)=>{c.set('shared',{viewer:'alice',...(c.req.header('X-Test-No-Root') ? { noRoot: true } : {}),...(c.req.header('X-Test-Broken-Error') ? { brokenError: true } : {})}); c.header('X-Security','retained'); const guard=c.req.header('X-Test-Guard'); if(guard==='not-found') return c.notFound(); if(guard==='explicit') return c.text('Hidden by guard',404); const page=c.isPageRequest(); await next(); if(guard==='after-not-found') c.res=await c.notFound(); c.header('X-Page-Request',String(page));});`,
    );
    await write('pages/style.css', 'nav { color: rgb(20, 80, 100); }');
    await write(
      'middleware/status.ts',
      `import { defineMiddleware } from 'void/handler';
import { HTTPException } from 'hono/http-exception';
export default defineMiddleware(async (c, next) => {
  const status = c.req.header('X-Test-Error-Status');
  if (status === 'plain') {
    throw new Error('SECRET_MIDDLEWARE_MARKER');
  }
  if (status === '403' || status === '503') {
    c.header('Retry-After', '120');
    throw new HTTPException(status === '403' ? 403 : 503, {
      message: status === '403' ? 'Your account is banned' : 'Down for maintenance',
    });
  }
  await next();
});`,
    );
    const nav =
      '<nav data-layout="root"><Link href="/">Home</Link><Link href="/items/returned">Returned</Link><Link href="/items/thrown">Thrown</Link><Link href="/items/unexpected">Unexpected</Link><Link href="/crash">Crash</Link><Link href="/nested/crash">Nested</Link><Link href="/nested/deep/crash">Deep</Link><Link href="/nested/layout">Layout</Link><Link href="/client-only">Client only</Link></nav>';
    let rootLayout = component(nav, '', true);
    if (framework === 'vue' || framework === 'svelte') {
      rootLayout = rootLayout

        .replace('import { Link,', "import './style.css'; import { Link,");
    } else {
      rootLayout = `import './style.css'; ${rootLayout}`;
    }
    await write(`pages/layout.${extension}`, rootLayout);
    await write(
      `pages/index.${extension}`,
      component(
        '<h1>Home page</h1>',
        "const router = useRouter(); if(typeof window!=='undefined') window.testRouter=router;",
      ),
    );
    await write(
      `pages/_not-found.${extension}`,
      component(
        '<h1>Missing page</h1><p>{error.message}</p>',
        "if(shared.noRoot) throw new Error('UNUSED_ROOT_BOUNDARY');",
      ),
    );
    await write(
      `pages/_error.${extension}`,
      component('<h1>Error page</h1><p>{error.message}</p>'),
    );
    await write(
      'pages/_not-found.server.ts',
      `import { defineHead } from 'void/handler';
export const head = defineHead<{ error: { status: number } }>((_c, { error }) => ({ title: error.status === 404 ? 'Page not found' : 'Unexpected status' }));`,
    );
    if (framework === 'vue') {
      await write(
        `pages/_not-found.${extension}`,
        component(
          '<h1>Missing page</h1><p>{{error.message}}</p>',
          "if(shared.noRoot) throw new Error('UNUSED_ROOT_BOUNDARY');",
        ),
      );
      await write(
        `pages/_error.${extension}`,
        component('<h1>Error page</h1><p>{{error.message}}</p>'),
      );
    }
    await write(`pages/items/[id].${extension}`, component('<h1>Item</h1>'));
    await write(`pages/status/[code].${extension}`, component('<h1>Status page</h1>'));
    await write(
      'pages/status/[code].server.ts',
      `import { defineHandler } from 'void/handler';
export const loader = defineHandler(c => {
  const status = Number(c.req.param('code'));
  if (status === 200) return c.json({});
  c.status(status);
  c.header('Retry-After', '120');
  return {};
});
export const actions = {
  save: defineHandler(() => {}),
  saveWithoutContent: defineHandler(c => {
    c.status(204);
    return c.body(null);
  }),
};`,
    );
    for (const name of ['falsy', 'island-falsy.island']) {
      await write(
        `pages/${name}.${extension}`,
        component('<h1>Broken view</h1>', 'throw undefined;'),
      );
    }
    await write(
      'pages/items/[id].server.ts',
      `import { defineHandler } from 'void/handler'; import { HTTPException } from 'hono/http-exception'; export const loader = defineHandler(c=>{const id=c.req.param('id'); if(id==='returned') return c.notFound(); if(id==='thrown') throw new HTTPException(404,{message:'Deleted item'}); if(id==='unexpected') throw Object.assign(new Error('SECRET_SERVER_MARKER'),{secret:'SECRET_CUSTOM_MARKER'}); return {};});`,
    );
    await write(
      `pages/crash.${extension}`,
      component(
        '<h1>Crash route</h1>',
        `if(typeof window!=='undefined') throw new Error('SECRET_CLIENT_MARKER');`,
      ),
    );
    await write(
      `pages/nested/layout.${extension}`,
      component(
        '<section data-layout="nested"></section>',
        "if(params.kind==='layout') throw new Error('SECRET_LAYOUT_MARKER');",
        true,
      ),
    );
    await write(`pages/nested/_error.${extension}`, component('<h1>Nested error</h1>'));
    await write(
      `pages/nested/deep/_error.${extension}`,
      component('<h1>Broken fallback</h1>', "throw new Error('SECRET_FALLBACK_MARKER');"),
    );
    for (const prefix of ['nested', 'nested/deep']) {
      await write(
        `pages/${prefix}/[kind].${extension}`,
        component(
          '<h1>Nested route</h1>',
          "if(params.kind==='server'||(params.kind!=='healthy'&&typeof window!=='undefined')) throw new Error('SECRET_RENDER_MARKER');",
        ),
      );
    }
    await write(
      `pages/client-only.${extension}`,
      component(
        '<h1>Client only</h1>',
        "if(typeof window==='undefined') throw new Error('SECRET_SSR_DISABLED');",
      ),
    );
    await write(
      'pages/client-only.server.ts',
      'export const ssr = false; export const loader = () => new Response(null,{status:404});',
    );
    await write(
      `pages/retry.${extension}`,
      component(
        '<h1>Recovered page</h1>',
        "if(typeof window!=='undefined'&&!window.recovered) throw new Error('SECRET_RETRY');",
      ),
    );
    await write(
      `pages/fatal/[kind].${extension}`,
      component(
        '<h1>Fatal route</h1>',
        "if(typeof window!=='undefined') throw new Error('SECRET_FATAL');",
      ),
    );
    await write(
      'routes/old-terminal.ts',
      "export default (c) => c.redirect('/fatal/terminal?from=old');",
    );
    const errorMeta = "error.origin + '|' + error.id + '|' + (error.stack ? 'stack' : 'no-stack')";
    await write(
      `pages/_error.${extension}`,
      component(
        framework === 'vue'
          ? `<h1>Error page</h1><p>{{error.message}}</p><p id="error-meta">{{${errorMeta}}}</p><p id="error-status">{{error.status}}</p>`
          : `<h1>Error page</h1><p>{error.message}</p><p id="error-meta">{${errorMeta}}</p><p id="error-status">{error.status}</p>`,
        "if(params.kind==='terminal'||shared.brokenError) throw new Error('SECRET_TERMINAL');",
      ),
    );
    await write(`pages/chunk-probe.${extension}`, component('<h1>Chunk probe</h1>'));
    await write(
      `pages/click-throws.${extension}`,
      framework === 'vue'
        ? component(
            '<h1>Click route</h1><input id="draft" /><button id="throw-click" @click="boom">Throw</button>',
            "function boom(){ throw new Error('SECRET_CLICK_MARKER'); }",
          )
        : framework === 'svelte'
          ? component(
              '<h1>Click route</h1><input id="draft" /><button id="throw-click" onclick={boom}>Throw</button>',
              "function boom(){ throw new Error('SECRET_CLICK_MARKER'); }",
            )
          : component(
              '<h1>Click route</h1><input id="draft" /><button id="throw-click" onClick={() => { throw new Error(\'SECRET_CLICK_MARKER\'); }}>Throw</button>',
            ),
    );
    if (framework === 'vue') {
      await write(
        'pages/mounted-throws.vue',
        component(
          '<h1>Mounted route</h1>',
          "import { onMounted } from 'vue'; onMounted(() => { throw new Error('SECRET_MOUNTED_MARKER'); });",
        ),
      );
      await write(
        'pages/before-update-throws.vue',
        component(
          '<h1>Before update route</h1><input id="draft" /><button id="bump" @click="count++">Bump {{count}}</button>',
          "import { ref, onBeforeUpdate } from 'vue'; const count = ref(0); onBeforeUpdate(() => { throw new Error('SECRET_BEFORE_UPDATE_MARKER'); });",
        ),
      );
      // A shared layout whose template fails only for the second page, and pages whose
      // template, or the update patching it, fails after a click.
      await write(
        'pages/proof/layout.vue',
        component(
          '<p id="proof-layout">{{ params.name === "two" ? boom() : "Proof layout" }}</p>',
          "function boom(){ throw new Error('SECRET_PROOF_MARKER'); }",
          true,
        ),
      );
      await write(
        'pages/proof/[name].vue',
        component('<h1>Proof page</h1><Link id="to-two" href="/proof/two">Two</Link>'),
      );
      await write(
        'pages/render-update-throws.vue',
        component(
          '<h1>Render update route</h1><input id="draft" /><button id="break" @click="broken = true">Break</button><p>{{ broken ? boom() : "Fine" }}</p>',
          "import { ref } from 'vue'; const broken = ref(false); function boom(){ throw new Error('SECRET_RENDER_UPDATE_MARKER'); }",
        ),
      );
      await write(
        'pages/patch-throws.vue',
        component(
          '<h1>Patch route</h1><button id="break" @click="attrs = { \'bad name\': 1 }">Break</button><p v-bind="attrs">Fine</p>',
          "import { ref } from 'vue'; const attrs = ref({});",
        ),
      );
      // A layout part that appears once the page is on screen, such as a menu.
      await write(
        'pages/menu/layout.vue',
        component(
          '<button id="open-menu" @click="show = true">Menu</button><Boom v-if="show" />',
          "import { ref } from 'vue'; const show = ref(false); const Boom = { setup() { throw new Error('SECRET_MENU_MARKER'); } };",
          true,
        ),
      );
      await write('pages/menu/draft.vue', component('<h1>Menu route</h1><input id="draft" />'));
      await write(
        'pages/directive-throws.vue',
        component(
          '<h1>Directive route</h1><input id="draft" /><p v-boom>{{count}}</p><button id="bump" @click="count++">Bump</button>',
          "import { ref } from 'vue'; const count = ref(0); const vBoom = { updated() { throw new Error('SECRET_DIRECTIVE_MARKER'); } };",
        ),
      );
    }
    await write(
      `pages/frozen.${extension}`,
      component(
        '<h1>Frozen route</h1>',
        `if(typeof window!=='undefined') throw Object.freeze(new Error('SECRET_FROZEN_MARKER'));`,
      ),
    );
    // Pages that fail the same way wherever they render, so both kinds of load can be compared.
    const httpFailure = component(
      '<h1>HTTP error route</h1>',
      `if(params.kind==='response') throw new HTTPException(503,{message:'SECRET_RESPONSE_MARKER',res:new Response('Custom response',{status:503})});
throw new HTTPException(params.kind==='missing'?404:503,params.kind==='unnamed'?{}:{message:params.kind==='missing'?'No such invoice':'Billing is down'});`,
    );
    const httpExceptionImport = "import { HTTPException } from 'hono/http-exception';\n";
    await write(
      `pages/http-error/[kind].${extension}`,
      framework === 'vue' || framework === 'svelte'
        ? httpFailure.replace('import { Link,', () => httpExceptionImport + 'import { Link,')
        : httpExceptionImport + httpFailure,
    );
    await write(
      'pages/deferred-error/[kind].server.ts',
      `import { defer, defineHandler } from 'void/handler';
${httpExceptionImport}export const loader = defineHandler((c) => ({
  usage: defer(async () => {
    const kind = c.req.param('kind');
    if (kind === 'plain') throw new Error('SECRET_DEFERRED_MARKER');
    if (kind === 'response') throw new HTTPException(503, { message: 'Read the response', res: new Response('Custom response', { status: 503 }) });
    throw new HTTPException(503, { message: 'Usage is down' });
  }),
}));`,
    );
    const usage = "usage.loading ? 'Loading' : usage.error ? fail(usage.error) : 'Loaded'";
    const fail = 'function fail(error){ throw error; }';
    // Navigations to the second page get the rejected prop from clientProps, not from the loader.
    await write(
      'pages/client-props-error.server.ts',
      `import { defer, defineHandler } from 'void/handler';
${httpExceptionImport}export const loader = defineHandler(() => ({ usage: defer(async () => { throw new HTTPException(503, { message: 'Usage is down' }); }) }));`,
    );
    const clientProps = `${httpExceptionImport}export const clientProps = () => ({ usage: Promise.reject(new HTTPException(503, { message: 'Usage is down' })) });`;
    for (const [name, exported] of [
      ['deferred-error/[kind]', ''],
      ['client-props-error', clientProps],
    ]) {
      await write(
        `pages/${name}.${extension}`,
        {
          react: `${exported} import { Suspense, use } from 'react'; function Usage({ usage }) { return <p>{use(usage)}</p>; } export default function DeferredError({ usage }) { return <><h1>Usage route</h1><Suspense fallback={<p>Loading</p>}><Usage usage={usage} /></Suspense></>; }`,
          vue: `${exported && `<script>${exported}</script>`}<script setup>defineProps(['usage']); ${fail}</script><template><h1>Usage route</h1><p>{{ ${usage} }}</p></template>`,
          svelte: `${exported && `<script module>${exported}</script>`}<script>let { usage } = $props(); ${fail}</script><h1>Usage route</h1><p>{${usage}}</p>`,
          solid: `${exported} ${fail} export default function DeferredError(props) { return <><h1>Usage route</h1><p>{${usage.replaceAll('usage.', 'props.usage.')}}</p></>; }`,
        }[framework],
      );
    }
    await write(`pages/nested/other.${extension}`, component('<h1>Other nested page</h1>'));
    await write(`pages/islands/index.island.${extension}`, component('<h1>Island document</h1>'));
    await write('pages/islands/index.server.ts', 'export const loader = c => c.notFound();');
    await write(`pages/islands/_not-found.${extension}`, component('<h1>Missing island page</h1>'));
    const counter =
      framework === 'react'
        ? "import {useState} from 'react'; export default function Counter(){const [n,setN]=useState(0);return <button onClick={()=>setN(n+1)}>Count: {n}</button>}"
        : framework === 'solid'
          ? "import {createSignal} from 'solid-js'; export default function Counter(){const [n,setN]=createSignal(0);return <button onClick={()=>setN(n()+1)}>Count: {n()}</button>}"
          : framework === 'vue'
            ? '<script setup>import {ref} from "vue"; const n=ref(0);</script><template><button @click="n++">Count: {{n}}</button></template>'
            : '<script>let n=$state(0);</script><button onclick={()=>n++}>Count: {n}</button>';
    await write(`pages/islands/_Counter.${extension}`, counter);
    let islandLayout = component('<Counter />', '', true);
    const counterImport = `import Counter from './_Counter.${extension}' with {island:'load'};`;
    islandLayout =
      framework === 'vue' || framework === 'svelte'
        ? islandLayout.replace('import { Link,', counterImport + '\n import { Link,')
        : counterImport + islandLayout;
    await write(`pages/islands/layout.island.${extension}`, islandLayout);
    for (const section of ['alpha', 'beta']) {
      await write(
        `pages/${section}/index.${extension}`,
        component(
          '<h1>Section page</h1>',
          "if(typeof window!=='undefined') throw new Error('SECRET_SECTION');",
        ),
      );
      await write(`pages/${section}/_error.${extension}`, component(`<h1>${section} error</h1>`));
    }
    await write(`pages/hmr/index.${extension}`, component('<h1>HMR route</h1>'));
    await write(
      'pages/hmr/index.server.ts',
      'export const loader = () => new Response(null,{status:404});',
    );
    await write('routes/api/missing.ts', `export const GET = c => c.text('API missing',404);`);
    await build();
    server = await startBuiltServer();
    base = server.base;
    browser = await launchPagesBrowser();
  }, 90_000);
  function startBuiltServer() {
    return startServer(
      (port) =>
        (child = spawnTestServer(process.execPath, ['dist/ssr/index.js'], {
          cwd: fixture.root,
          // Vue reads this at runtime. Its development build throws errors that production only logs.
          env: { ...process.env, NODE_ENV: 'production', PORT: String(port) },
        })),
      30_000,
    );
  }
  async function build() {
    await execFileAsync('vp', ['build'], {
      cwd: fixture.root,
      stdio: 'pipe',
      timeout: 60_000,
      env: { ...process.env, NODE_ENV: 'production' },
    });
  }
  /** The structured line the server logged for a request id. */
  function loggedError(id: string): Record<string, unknown> | undefined {
    const line = server
      .output()
      .split('\n')
      .find((entry) => entry.includes(`"id":"${id}"`) && entry.includes('"page request failed"'));
    return line
      ? (JSON.parse(line.slice(line.indexOf('{'))) as Record<string, unknown>)
      : undefined;
  }
  /** Records what boundaries pass to reportError(), before any app code runs. */
  async function recordReports(page: Page) {
    await page.addInitScript(() => {
      const reports: Array<{ message: string; id: unknown }> = [];
      Object.assign(window, { reports });
      const report = window.reportError.bind(window);
      window.reportError = (error: unknown) => {
        reports.push({
          message: error instanceof Error ? error.message : String(error),
          id: (error as { pageErrorId?: unknown } | null)?.pageErrorId,
        });
        report(error);
      };
    });
    return () =>
      page.evaluate(
        () => (window as unknown as { reports: Array<{ message: string; id: unknown }> }).reports,
      );
  }
  /**
   * Visits the chunk probe while its page module cannot load, and counts the document loads
   * that follow. The module keeps failing, so the one reload lands on the same failure.
   */
  async function visitWithFailingModule(page: Page, target: string) {
    // The document and page data for the URL still load; its page module never does.
    await page.route('**/*chunk-probe*.js', (route) => route.abort());
    await page.goto(target);
    await page.waitForSelector('#app[data-hydrated="true"]');
    let documentLoads = 0;
    page.on('load', () => documentLoads++);
    void page.evaluate(`window.testRouter.visit('/chunk-probe')`).catch(() => {});
    await page.waitForURL(target.replace(/\/$/, '') + '/chunk-probe');
    return () => documentLoads;
  }
  /** Checks a page stays as it was after an error that comes once it has rendered. */
  async function expectPageStays(page: Page, heading: string) {
    // Long enough for an error page or the fallback screen to have replaced it.
    await page.waitForTimeout(1000);
    expect(await page.locator('h1').textContent()).toBe(heading);
    expect(await page.locator('main[data-void-page-error], #error-meta').count()).toBe(0);
  }
  /**
   * Clicks a handler that throws, and checks the page and its typed input stay. With Vue, also
   * checks the page stays when a mounted hook, an update hook, a directive or a layout component
   * that appears later throws.
   */
  async function expectClickErrorKeepsPage(page: Page, origin: string) {
    await page.goto(origin + '/click-throws');
    await page.waitForSelector('#app[data-hydrated="true"]');
    await page.fill('#draft', 'kept draft');
    await page.click('#throw-click');
    await expectPageStays(page, 'Click route');
    expect(await page.inputValue('#draft')).toBe('kept draft');
    if (framework === 'vue') {
      // A mounted hook runs after the page rendered, so it stays too.
      await page.goto(origin + '/mounted-throws');
      await page.waitForSelector('#app[data-hydrated="true"]');
      await expectPageStays(page, 'Mounted route');
      // So does a failure while the rendered page updates, in a hook or a directive.
      for (const [path, heading] of [
        ['/before-update-throws', 'Before update route'],
        ['/directive-throws', 'Directive route'],
      ]) {
        await page.goto(origin + path);
        await page.waitForSelector('#app[data-hydrated="true"]');
        await page.fill('#draft', 'kept draft');
        await page.click('#bump');
        await expectPageStays(page, heading);
        expect(await page.inputValue('#draft')).toBe('kept draft');
      }
      // And a layout component that first renders, and fails, after the page mounted.
      await page.goto(origin + '/menu/draft');
      await page.waitForSelector('#app[data-hydrated="true"]');
      await page.fill('#draft', 'kept draft');
      await page.click('#open-menu');
      await expectPageStays(page, 'Menu route');
      expect(await page.inputValue('#draft')).toBe('kept draft');
    }
  }
  /**
   * With Vue, checks a render that fails after the page mounted still replaces it, since Vue
   * leaves nothing of the failed component: a shared layout on navigation, the page's own
   * template on an update, and an update that stops while patching.
   */
  async function expectVueRenderErrorReplacesPage(page: Page, origin: string, boundary: boolean) {
    const replaced = async () => {
      if (boundary) {
        await expect.poll(() => page.locator('h1').textContent()).toBe('Error page');
      } else {
        await page.locator('main[data-void-page-error]').waitFor();
      }
      expect(await page.locator('body').textContent()).not.toContain('SECRET_');
    };
    await page.goto(origin + '/proof/one');
    await page.waitForSelector('#app[data-hydrated="true"]');
    await page.click('#to-two');
    await page.waitForURL(origin + '/proof/two');
    await replaced();
    for (const path of ['/render-update-throws', '/patch-throws']) {
      await page.goto(origin + path);
      await page.waitForSelector('#app[data-hydrated="true"]');
      await page.click('#break');
      await replaced();
    }
  }
  afterAll(async () => {
    await browser?.close();
    if (child) {
      await killChild(child);
    }
    await fixture?.cleanup();
  });
  it.each(['not-found', 'after-not-found'])(
    'uses the root not-found for middleware guards (%s) and preserves explicit responses',
    async (guard) => {
      for (const pages of [false, true]) {
        const headers = {
          'X-Test-Guard': guard,
          ...(pages && { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION }),
        };
        const response = await fetch(base + '/islands', { headers });
        expect(response.status).toBe(404);
        expect(response.headers.get('X-Security')).toBe('retained');
        const body = await response.text();
        if (pages) {
          expect(response.headers.get('X-VoidPages')).toBe('true');
          const data = deserializePageData<{ component: string }>(body);
          expect(data.component).toContain('_void:boundary:root-not-found:');
          expect(data).toMatchObject({
            props: { error: { status: 404, message: 'Not Found' } },
            shared: { viewer: 'alice' },
          });
        } else {
          expect(body).toContain('Missing page');
          expect(body).toContain('data-layout="root"');
          expect(body).not.toContain('Missing island page');
        }
        const explicit = await fetch(base + '/islands', {
          headers: { ...headers, 'X-Test-Guard': 'explicit' },
        });
        expect(explicit.status).toBe(404);
        expect(explicit.headers.has('X-VoidPages')).toBe(false);
        expect(await explicit.text()).toBe('Hidden by guard');
      }
    },
  );

  it('tells global middleware when the root not-found page answers', async () => {
    for (const [path, status, page] of [
      ['/no-such-page', 404, 'true'],
      ['/items/returned', 404, 'true'],
      ['/no-such-page/', 301, 'false'],
      ['/no-such-file.png', 404, 'false'],
      ['/api/missing', 404, 'false'],
    ] as const) {
      const response = await fetch(base + path, {
        headers: { Accept: 'text/html' },
        redirect: 'manual',
      });
      expect(response.status, path).toBe(status);
      expect(response.headers.get('X-Page-Request'), path).toBe(page);
      if (path === '/no-such-page') {
        expect(await response.text()).toContain('Missing page');
      }
    }
  });
  it('renders a loader not-found without attempting an unused root boundary', async () => {
    const response = await fetch(base + '/islands', { headers: { 'X-Test-No-Root': 'true' } });
    expect(response.status).toBe(404);
    expect(await response.text()).toContain('Missing island page');
  });

  it.each(
    ([403, 503] as const).flatMap((status) =>
      (['HTML', 'Pages JSON'] as const).map((format) => ({ status, format })),
    ),
  )(
    'renders middleware errors through the root page boundary with HTTP $status ($format)',
    async ({ status, format }) => {
      const message = status === 403 ? 'Your account is banned' : 'Down for maintenance';
      // This route throws a different error if its loader is reached.
      const response = await fetch(base + '/items/unexpected', {
        headers: {
          'X-Test-Error-Status': String(status),
          ...(format === 'Pages JSON'
            ? { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION }
            : { Accept: 'text/html' }),
        },
      });
      const body = await response.text();
      expect(response.status).toBe(status);
      expect(body).not.toContain('SECRET_');
      if (format === 'Pages JSON') {
        expect(response.headers.get('X-VoidPages')).toBe('true');
        expect(deserializePageData(body)).toMatchObject({
          props: { error: { status, message } },
          shared: { viewer: 'alice' },
          url: '/items/unexpected',
        });
      } else {
        expect(response.headers.get('Content-Type')).toContain('text/html');
        expect(body).toContain('Error page');
        expect(body).toContain(message);
        expect(body).toContain('data-layout="root"');
        expect(body).toContain('stylesheet');
      }
      expect(response.headers.get('Retry-After')).toBe('120');
      expect(response.headers.get('X-Security')).toBe('retained');
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    },
  );

  it.each(['HTML', 'Pages JSON'] as const)(
    'renders a plain middleware throw through the root page boundary (%s)',
    async (format) => {
      const ray = `${format === 'HTML' ? '8a1b2c3d4e5f6789' : '9b2c3d4e5f6789a0'}-SJC`;
      // This route throws a different error if its loader is reached.
      const response = await fetch(base + '/items/unexpected', {
        headers: {
          'X-Test-Error-Status': 'plain',
          'cf-ray': ray,
          ...(format === 'Pages JSON'
            ? { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION }
            : { Accept: 'text/html' }),
        },
      });
      const body = await response.text();
      expect(response.status).toBe(500);
      expect(body).not.toContain('SECRET_');
      if (format === 'Pages JSON') {
        expect(response.headers.get('X-VoidPages')).toBe('true');
        const data = deserializePageData<{ props: { error: Record<string, unknown> } }>(body);
        expect(data).toMatchObject({
          props: {
            error: { status: 500, message: 'Internal Server Error', id: ray, origin: 'server' },
          },
          shared: { viewer: 'alice' },
          url: '/items/unexpected',
        });
        expect(data.props.error).not.toHaveProperty('stack');
      } else {
        expect(response.headers.get('Content-Type')).toContain('text/html');
        expect(body).toContain('Error page');
        expect(body).toContain('data-layout="root"');
        expect(body).toContain(`server|${ray}|no-stack`);
      }
      // One structured line carries the id the page shows.
      await expect
        .poll(() => loggedError(ray))
        .toMatchObject({
          id: ray,
          origin: 'server',
          status: 500,
          path: '/items/unexpected',
          error: { message: 'SECRET_MIDDLEWARE_MARKER' },
        });
    },
  );

  it('gives each server error a random id off Cloudflare', async () => {
    const ids: Array<unknown> = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch(base + '/items/unexpected', {
        headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
      });
      ids.push(
        deserializePageData<{ props: { error: { id: string } } }>(await response.text()).props.error
          .id,
      );
    }
    expect(ids[0]).toMatch(/^[0-9a-f]{16}$/);
    expect(ids[1]).toMatch(/^[0-9a-f]{16}$/);
    expect(ids[1]).not.toBe(ids[0]);
  });

  it('renders the fallback screen when the root _error fails too', async () => {
    const ray = '7c3d4e5f6789a0b1-LHR';
    const response = await fetch(base + '/items/unexpected', {
      headers: {
        'X-Test-Error-Status': 'plain',
        'X-Test-Broken-Error': 'true',
        'cf-ray': ray,
        Accept: 'text/html',
      },
    });
    expect(response.status).toBe(500);
    const html = await response.text();
    expect(html).toContain('data-void-page-error');
    expect(html).toContain("This page couldn't load");
    expect(html).toContain(`<code>${ray}</code>`);
    expect(html).not.toContain('SECRET_');
    expect(html).not.toContain('dev only');
  });

  it('reports client render errors with the id the boundary shows', async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const reports = await recordReports(page);
    try {
      await page.goto(base);
      await page.waitForSelector('#app[data-hydrated="true"]');
      await page.getByRole('link', { name: 'Crash', exact: true }).click();
      await expect.poll(() => page.locator('h1').textContent()).toBe('Error page');
      const meta = await page.locator('#error-meta').textContent();
      expect(meta).toMatch(/^browser\|[0-9a-f]{16}\|no-stack$/);
      expect(await reports()).toEqual([
        { message: 'SECRET_CLIENT_MARKER', id: meta?.split('|')[1] },
      ]);
      // A server failure keeps the server's label.
      await page.getByRole('link', { name: 'Unexpected', exact: true }).click();
      await expect
        .poll(() => page.locator('#error-meta').textContent())
        .toMatch(/^server\|[0-9a-f]{16}\|no-stack$/);
    } finally {
      await page.close();
    }
  });

  it.skipIf(framework !== 'vue')(
    'replaces the page when a Vue render fails after it mounted',
    async () => {
      const page = await browser.newPage();
      page.setDefaultTimeout(8000);
      try {
        await expectVueRenderErrorReplacesPage(page, base, true);
      } finally {
        await page.close();
      }
    },
  );
  it('keeps the page when an event handler or a Vue mounted hook throws', async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    try {
      await expectClickErrorKeepsPage(page, base);
    } finally {
      await page.close();
    }
  });

  /** Opens a path that fails, and checks what `_error` shows and what `reportError()` got. */
  async function expectErrorPage(
    load: 'document load' | 'navigation' | 'prefetched navigation',
    path: string,
    expected: { status: string; message: string; origin: string },
  ) {
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const reports = await recordReports(page);
    try {
      if (load === 'document load') {
        await page.goto(base + path);
      } else {
        await page.goto(base);
        await page.waitForSelector('#app[data-hydrated="true"]');
        if (load === 'prefetched navigation') {
          await page.evaluate(`window.testRouter.prefetch('${path}')`);
        }
        void page.evaluate(`window.testRouter.visit('${path}')`).catch(() => {});
      }
      // Not expect.poll(): React can take more than its one second to replace a hydrating page.
      await page.getByRole('heading', { name: 'Error page' }).waitFor();
      const meta = (await page.locator('#error-meta').textContent()) ?? '';
      const [origin, id, stack] = meta.split('|');
      expect({
        status: await page.locator('#error-status').textContent(),
        message: await page.locator('h1 + p').textContent(),
        origin,
      }).toEqual(expected);
      expect(stack).toBe('no-stack');
      expect(await page.locator('body').textContent()).not.toContain('SECRET_');
      expect((await reports()).map((report) => report.id)).toEqual(
        origin === 'browser' ? [id] : [],
      );
    } finally {
      await page.close();
    }
  }

  describe.each(['navigation', 'prefetched navigation'] as const)(
    'an error thrown while rendering, on a %s',
    (load) => {
      it.each([
        ['/http-error/billing', '503', 'Billing is down'],
        ['/http-error/unnamed', '503', 'HTTP Error'],
        // The server shows _not-found; the browser can only reach the page's _error.
        ['/http-error/missing', '404', 'No such invoice'],
        // An exception with its own response has no message for _error.
        ['/http-error/response', '500', 'Internal Server Error'],
      ])('renders _error for %s with status %s and "%s"', async (path, status, message) => {
        await expectErrorPage(load, path, { status, message, origin: 'browser' });
      });
    },
  );

  describe.each(['document load', 'navigation', 'prefetched navigation'] as const)(
    'a rejected deferred prop the page throws, on a %s',
    (load) => {
      it.each([
        ['/deferred-error/http', '503', 'Usage is down'],
        ['/client-props-error', '503', 'Usage is down'],
        ['/deferred-error/plain', '500', 'Internal Server Error'],
        ['/deferred-error/response', '500', 'Internal Server Error'],
      ])('renders _error for %s with status %s and "%s"', async (path, status, message) => {
        await expectErrorPage(load, path, { status, message, origin: 'browser' });
      });
    },
  );

  it('renders _error for a frozen error and reports it wrapped, with the id', async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const reports = await recordReports(page);
    try {
      await page.goto(base);
      await page.waitForSelector('#app[data-hydrated="true"]');
      void page.evaluate(`window.testRouter.visit('/frozen')`).catch(() => {});
      await expect.poll(() => page.locator('h1').textContent()).toBe('Error page');
      const meta = await page.locator('#error-meta').textContent();
      expect(meta).toMatch(/^browser\|[0-9a-f]{16}\|no-stack$/);
      expect(await reports()).toEqual([
        { message: 'SECRET_FROZEN_MARKER', id: meta?.split('|')[1] },
      ]);
    } finally {
      await page.close();
    }
  });

  it('renders _error with an id over plain HTTP away from localhost', async () => {
    // crypto.randomUUID() only exists in secure contexts; this host is not one.
    const insecure = await chromium.launch({
      args: ['--host-resolver-rules=MAP insecure.test 127.0.0.1'],
    });
    try {
      const page = await insecure.newPage();
      page.setDefaultTimeout(8000);
      await page.goto(base.replace(/\/\/[^:/]+/, '//insecure.test'));
      await page.waitForSelector('#app[data-hydrated="true"]');
      expect(await page.evaluate(() => window.isSecureContext)).toBe(false);
      await page.getByRole('link', { name: 'Crash', exact: true }).click();
      await expect.poll(() => page.locator('h1').textContent()).toBe('Error page');
      expect(await page.locator('#error-meta').textContent()).toMatch(
        /^browser\|[0-9a-f]{16}\|no-stack$/,
      );

      // Without a clipboard API, Copy selects the reference on both fallback screens.
      const failures: Array<string> = [];
      page.on('pageerror', (error) => failures.push(error.message));
      const expectCopySelects = async () => {
        const screen = page.locator('main[data-void-page-error]');
        await screen.waitFor();
        await screen.getByRole('button', { name: 'Copy' }).click();
        await expect
          .poll(() => screen.locator('[data-void-copy-label]').textContent())
          .toBe('Selected');
        expect(await page.evaluate(() => getSelection()?.toString())).toBe(
          await screen.locator('.vpf-reference code').textContent(),
        );
      };
      const origin = base.replace(/\/\/[^:/]+/, '//insecure.test');
      void page.evaluate(`window.testRouter.visit('/fatal/terminal')`).catch(() => {});
      await expectCopySelects();
      await page.setExtraHTTPHeaders({
        'X-Test-Error-Status': 'plain',
        'X-Test-Broken-Error': 'true',
      });
      await page.goto(origin + '/items/unexpected');
      await expectCopySelects();
      expect(failures.filter((message) => !message.includes('SECRET_'))).toEqual([]);
    } finally {
      await insecure.close();
    }
  });

  it('renders _error without reloading when the reload cannot be recorded', async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    // Storage is full: the next document could not tell it already reloaded.
    await page.addInitScript(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException('Storage is full', 'QuotaExceededError');
      };
    });
    await page.route('**/*chunk-probe*.js', (route) => route.abort());
    let documentLoads = 0;
    page.on('load', () => documentLoads++);
    try {
      await page.goto(base + '/chunk-probe');
      await expect.poll(() => page.locator('h1').textContent()).toBe('Error page');
      // Long enough for a reload to have started.
      await page.waitForTimeout(1000);
      expect(documentLoads).toBe(1);
    } finally {
      await page.close();
    }
  });

  it('loads the document once when a page module fails to load, then renders _error', async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const reports = await recordReports(page);
    try {
      const documentLoads = await visitWithFailingModule(page, base + '/');
      await expect.poll(() => page.locator('h1').textContent()).toBe('Error page');
      const meta = await page.locator('#error-meta').textContent();
      expect(meta).toMatch(/^browser\|[0-9a-f]{16}\|no-stack$/);
      expect(documentLoads()).toBe(1);
      expect((await reports()).map((report) => report.id)).toEqual([meta?.split('|')[1]]);
    } finally {
      await page.close();
    }
  });

  it('returns status-correct documents and marked error payloads without exposing secrets', async () => {
    for (const [path, status] of [
      ['/unknown', 404],
      ['/items/returned', 404],
      ['/items/thrown', 404],
      ['/items/unexpected', 500],
    ] as const) {
      for (const pages of [false, true]) {
        const response = await fetch(base + path, {
          headers: pages
            ? { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION }
            : { Accept: 'text/html' },
        });
        expect(response.status, path).toBe(status);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        expect(response.headers.get('X-Security')).toBe('retained');
        const text = await response.text();
        expect(text).not.toContain('SECRET_');
        const title = `${status === 404 ? 'Page not found' : 'Internal Server Error'} | Error tests`;
        if (pages) {
          expect(response.headers.get('X-VoidPages')).toBe('true');
          expect(deserializePageData(text)).toMatchObject({
            url: path,
            shared: { viewer: 'alice' },
            props: { error: { status } },
            head: { title },
          });
        } else {
          expect(text).toContain('data-layout="root"');
          expect(text).toContain(`<title>${title}</title>`);
        }
      }
    }
    for (const path of [
      '/nested/server',
      '/nested/deep/server',
      '/nested/layout',
      '/falsy',
      '/island-falsy',
    ]) {
      const document = await fetch(base + path);
      expect(document.status, path).toBe(500);
      const html = await document.text();
      expect(html).toContain(
        path.endsWith('/layout') || path.includes('falsy') ? 'Error page' : 'Nested error',
      );
      expect(html).not.toContain('SECRET_');
    }
    const response = await fetch(base + '/api/missing');
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('API missing');
  });
  it('renders application-defined error statuses on document loads and client visits', async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    try {
      for (const status of [403, 503]) {
        const path = `/status/${status}`;
        const documentResponse = await fetch(base + path);
        expect(documentResponse.status).toBe(status);
        expect(documentResponse.headers.get('Retry-After')).toBe('120');
        expect(await documentResponse.text()).toContain('Status page');

        await page.goto(base);
        await page.waitForSelector('#app[data-hydrated="true"]');
        await page.locator('nav').evaluate((nav) => nav.setAttribute('data-retained', 'yes'));
        const navigation = page.waitForResponse(
          (response) =>
            response.url() === base + path &&
            response.request().headers()['x-voidpages'] === 'true',
        );
        await page.evaluate(`window.testRouter.visit(${JSON.stringify(path)})`);
        const response = await navigation;
        expect(response.status()).toBe(status);
        expect(response.headers()['x-voidpages']).toBe('true');
        await expect.poll(() => page.locator('h1').textContent()).toBe('Status page');
        expect(await page.locator('nav').getAttribute('data-retained')).toBe('yes');
      }
    } finally {
      await page.close();
    }
  });

  it('answers the router with the page after an action, whatever status the page has', async () => {
    for (const path of [
      '/status/403?save',
      '/status/503?save',
      '/status/503?saveWithoutContent',
      '/status/200?saveWithoutContent',
    ]) {
      const response = await fetch(base + path, {
        method: 'POST',
        headers: {
          Origin: base,
          'X-VoidPages': 'true',
          'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
        },
      });
      expect(response.status, path).toBe(200);
      expect(deserializePageData(await response.text()), path).toMatchObject({
        component: 'status/[code]',
        errors: null,
      });
    }
  });

  it('keeps the app and outer layout mounted across 404s and client errors', async () => {
    const page = await browser.newPage();
    const errors: Array<string> = [];
    page.on('pageerror', (e) => errors.push(e.stack ?? e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') {
        errors.push(m.text());
      }
    });
    page.setDefaultTimeout(8000);
    try {
      await page.goto(base);
      await page.waitForSelector('#app[data-hydrated="true"]');
      await page.evaluate(() => {
        (window as unknown as { marker: boolean }).marker = true;
      });
      await page.locator('nav').evaluate((nav) => nav.setAttribute('data-retained', 'yes'));
      for (const name of ['Returned', 'Thrown', 'Unexpected', 'Crash']) {
        await page.getByRole('link', { name, exact: true }).click();
        await expect
          .poll(() => page.locator('h1').textContent())
          .toBe(name === 'Returned' || name === 'Thrown' ? 'Missing page' : 'Error page');
        if (name !== 'Crash') {
          await expect
            .poll(() => page.title())
            .toBe(
              `${name === 'Unexpected' ? 'Internal Server Error' : 'Page not found'} | Error tests`,
            );
        }
        expect(await page.evaluate(() => (window as unknown as { marker: boolean }).marker)).toBe(
          true,
        );
        expect(await page.locator('nav').getAttribute('data-retained')).toBe('yes');
        expect(await page.locator('body').textContent()).not.toContain('SECRET_');
      }
    } catch (error) {
      console.error(framework, page.url(), errors);
      throw error;
    } finally {
      await page.close();
    }
  });
  it('escalates failed fallbacks and layouts while retaining healthy ancestors', async () => {
    const page = await browser.newPage();
    const errors: Array<string> = [];
    page.on('pageerror', (e) => errors.push(e.stack ?? e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') {
        errors.push(m.text());
      }
    });
    page.setDefaultTimeout(8000);
    try {
      await page.goto(base);
      await page.waitForSelector('#app[data-hydrated="true"]');
      await page.locator('nav').evaluate((nav) => nav.setAttribute('data-retained', 'yes'));
      for (const [link, expected] of [
        ['Nested', 'Nested error'],
        ['Deep', 'Nested error'],
        ['Layout', 'Error page'],
        ['Client only', 'Missing page'],
      ]) {
        await page.getByRole('link', { name: link, exact: true }).click();
        await expect.poll(() => page.locator('h1').textContent()).toBe(expected);
        expect(await page.locator('nav').getAttribute('data-retained')).toBe('yes');
        expect(await page.locator('body').textContent()).not.toContain('SECRET_');
        await page.getByRole('link', { name: 'Home', exact: true }).click();
        await expect.poll(() => page.locator('h1').textContent()).toBe('Home page');
      }
      await page.goto(base + '/nested/deep/server');
      await page.waitForSelector('#app[data-hydrated="true"]');
      expect(await page.locator('h1').textContent()).toBe('Nested error');
      expect(await page.locator('body').textContent()).not.toContain('SECRET_');
    } catch (error) {
      console.error(framework, page.url(), errors);
      throw error;
    } finally {
      await page.close();
    }
  });

  it('refreshes a failed client page, preserves a common nested layout, and settles terminal navigation', async () => {
    const page = await browser.newPage();
    const diagnostics = collectBrowserDiagnostics(page);
    const reports = await recordReports(page);
    page.setDefaultTimeout(8000);
    try {
      await page.goto(base);
      await page.waitForSelector('#app[data-hydrated="true"]');
      const visit = (url: string) =>
        page.evaluate(
          `window.testRouter.visit(${JSON.stringify(url)}).then(() => 'resolved', () => 'rejected')`,
        );
      await visit('/retry');
      await expect.poll(() => page.locator('h1').textContent()).toBe('Error page');
      await page.evaluate('window.recovered=true; window.testRouter.refresh()');
      await expect.poll(() => page.locator('h1').textContent()).toBe('Recovered page');
      for (const section of ['alpha', 'beta']) {
        await visit('/' + section);
        await expect.poll(() => page.locator('h1').textContent()).toBe(section + ' error');
      }
      await visit('/nested/healthy');
      await page
        .locator('section[data-layout="nested"]')
        .evaluate((el) => el.setAttribute('data-retained', 'yes'));
      await visit('/nested/other');
      expect(
        await page.locator('section[data-layout="nested"]').getAttribute('data-retained'),
      ).toBe('yes');
      await visit('/old-terminal');
      await page
        .getByRole('heading', { level: 1, name: "This page couldn't load", exact: true })
        .waitFor();
      expect(new URL(page.url()).pathname).toBe('/fatal/terminal');
      expect(new URL(page.url()).search).toBe('?from=old');
      expect(
        await page.getByRole('link', { name: 'Try again', exact: true }).getAttribute('href'),
      ).toBe(base + '/fatal/terminal?from=old');
      // The adapters' error hooks replace framework logging, so the screen reports the
      // failure, with the reference it shows.
      const terminal = (await reports()).find((report) => report.message === 'SECRET_TERMINAL');
      expect(await page.locator('main[data-void-page-error] code').textContent()).toBe(
        terminal?.id,
      );
      expect(await page.locator('body').textContent()).not.toContain('SECRET_');
    } catch (error) {
      throw new Error(`Terminal navigation failed at ${page.url()}\n${diagnostics()}`, {
        cause: error,
      });
    } finally {
      await page.close();
    }
  });
  it('hydrates retained layout islands in a server-only boundary document', async () => {
    const response = await fetch(base + '/islands');
    expect(response.status).toBe(404);
    const html = await response.text();
    expect(html).toContain('Missing island page');
    expect(html).not.toContain('__VOID_PAGE_DATA__');
    const page = await browser.newPage();
    try {
      await page.goto(base + '/islands');
      await page.waitForSelector('[data-island][data-hydrated="true"]');
      await page.getByRole('button', { name: 'Count: 0', exact: true }).click();
      await expect.poll(() => page.getByRole('button').textContent()).toBe('Count: 1');
    } finally {
      await page.close();
    }
  });

  // Last of the tests that share the built server: Solid's renderToStringAsync() leaves a timer
  // when a render throws, which stops a Node server 30 seconds later.
  it.each([
    ['/http-error/billing', '503', 'Billing is down'],
    ['/http-error/unnamed', '503', 'HTTP Error'],
  ])('renders the same _error for %s on a document load', async (path, status, message) => {
    await expectErrorPage('document load', path, { status, message, origin: 'server' });
  });

  it('refreshes boundary metadata when files are added and removed during development', async () => {
    await killChild(child);
    await write('public/download', 'Download bytes');
    const dev = await startServer(
      (port) =>
        (child = spawnTestServer(
          'vp',
          ['dev', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
          {
            cwd: fixture.root,
            env: { ...process.env, NODE_ENV: 'development' },
          },
        )),
      30_000,
    );
    try {
      const download = await fetch(dev.base + '/download');
      expect(download.status).toBe(200);
      expect(await download.text()).toBe('Download bytes');
      const missing = await fetch(dev.base + '/hmr');
      expect(missing.status).toBe(404);
      expect(await missing.text()).toContain('Missing page');
      const file = `pages/hmr/_not-found.${extension}`;
      await write(file, component('<h1>HMR missing page</h1>'));
      await expect
        .poll(async () => (await fetch(dev.base + '/hmr')).text(), { timeout: 10_000 })
        .toContain('HMR missing page');
      await rm(join(fixture.root, file));
      await expect
        .poll(async () => (await fetch(dev.base + '/hmr')).text(), { timeout: 10_000 })
        .not.toContain('HMR missing page');
      const updated = await fetch(dev.base + '/hmr');
      expect(updated.status).toBe(404);
      expect(await updated.text()).toContain('Missing page');

      const page = await browser.newPage();
      try {
        page.setDefaultTimeout(15_000);
        await page.goto(dev.base);
        await page.waitForSelector('#app[data-hydrated="true"]');
        await page.evaluate(
          `window.testRouter.visit('/fatal/terminal').then(() => 'resolved', () => 'rejected')`,
        );
        const screen = page.locator('main[data-void-page-error]');
        await screen.waitFor();
        expect(await screen.textContent()).toContain('SECRET_TERMINAL');
        expect(await screen.textContent()).toContain('dev only');

        // Dev sends the stack, from the server and from the browser.
        const serverError = await fetch(dev.base + '/items/unexpected', {
          headers: { 'X-VoidPages': 'true', 'X-VoidPages-Version': PAGES_PROTOCOL_VERSION },
        });
        expect(
          deserializePageData<{ props: { error: { stack?: string } } }>(await serverError.text())
            .props.error.stack,
        ).toContain('SECRET_SERVER_MARKER');
        await page.goto(dev.base);
        await page.waitForSelector('#app[data-hydrated="true"]');
        await page.getByRole('link', { name: 'Crash', exact: true }).click();
        await expect
          .poll(() => page.locator('#error-meta').textContent())
          .toMatch(/^browser\|[0-9a-f]{16}\|stack$/);
      } finally {
        await page.close();
      }
    } finally {
      await killChild(child);
      await rm(join(fixture.root, 'public/download'));
    }

    await write('public/404.html', '<h1>Static fallback</h1>');
    await write(
      'void.config.ts',
      "import { defineConfig } from 'void/config'; export default defineConfig({target:'node',routing:{trailingSlash:true}});",
    );
    const trailing = await startServer(
      (port) =>
        (child = spawnTestServer(
          'vp',
          ['dev', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
          {
            cwd: fixture.root,
            env: { ...process.env, NODE_ENV: 'development' },
          },
        )),
      30_000,
    );
    const page = await browser.newPage();
    try {
      const module = await fetch(trailing.base + '/pages/index.' + extension);
      expect(module.status).toBe(200);
      expect(await module.text()).not.toContain('Static fallback');
      await page.goto(trailing.base);
      await page.waitForSelector('#app[data-hydrated="true"]');
      await page.getByRole('link', { name: 'Returned', exact: true }).click();
      await expect.poll(() => page.locator('h1').textContent()).toBe('Missing page');
    } finally {
      await page.close();
      await killChild(child);
      await rm(join(fixture.root, 'public/404.html'));
    }
  });
  it('reloads once then shows the fallback without boundaries, and serves public/500.html', async () => {
    await killChild(child);
    const removed = new Map<string, string>();
    await Promise.all(
      (await readdir(join(fixture.root, 'pages'), { recursive: true })).map(async (path) => {
        if (/(?:^|[\\/])_(?:error|not-found)\./.test(path)) {
          removed.set(path, await readFile(join(fixture.root, 'pages', path), 'utf8'));
          await rm(join(fixture.root, 'pages', path));
        }
      }),
    );
    expect(removed.size).toBeGreaterThan(0);
    await write(
      'void.config.ts',
      `import { defineConfig } from 'void/config'; export default defineConfig({target:'node'});`,
    );
    await write(
      'public/500.html',
      '<!doctype html><title>Custom</title><h1>Custom server error</h1>',
    );
    await build();
    server = await startBuiltServer();
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    try {
      const response = await fetch(server.base + '/items/unexpected', {
        headers: { Accept: 'text/html', 'X-Test-Error-Status': 'plain' },
      });
      expect(response.status).toBe(500);
      expect(await response.text()).toContain('Custom server error');

      // These pages throw while rendering.
      for (const path of ['/falsy', '/island-falsy']) {
        const failed = await fetch(server.base + path, { headers: { Accept: 'text/html' } });
        expect(failed.status, path).toBe(500);
        expect(await failed.text(), path).toContain('Custom server error');
      }

      const reports = await recordReports(page);
      const documentLoads = await visitWithFailingModule(page, server.base + '/');
      const screen = page.locator('main[data-void-page-error]');
      await screen.waitFor();
      expect(documentLoads()).toBe(1);
      const text = await screen.textContent();
      expect(text).toContain("This page couldn't load");
      expect(text).toContain('browser');
      const [report] = await reports();
      expect(text).toContain(`Reference ${String(report.id)}`);
      expect(text).not.toContain('dev only');

      // A render failure shows the same screen, though no boundary exists to catch it.
      const crash = await browser.newPage();
      try {
        await crash.goto(server.base + '/');
        await crash.waitForSelector('#app[data-hydrated="true"]');
        void crash.evaluate(`window.testRouter.visit('/crash')`).catch(() => {});
        const crashScreen = crash.locator('main[data-void-page-error]');
        await crashScreen.waitFor({ timeout: 8000 });
        expect(await crashScreen.textContent()).toContain('browser');
        await expectClickErrorKeepsPage(crash, server.base);
        if (framework === 'vue') {
          await expectVueRenderErrorReplacesPage(crash, server.base, false);
        }
      } finally {
        await crash.close();
      }
    } finally {
      await page.close();
      await killChild(child);
      await rm(join(fixture.root, 'public/500.html'));
      for (const [path, source] of removed) {
        await write(join('pages', path), source);
      }
    }
  });

  it('generates a server-only static 404 without request middleware or hydration data', async () => {
    await killChild(child);
    await Promise.all(
      [
        'pages/hmr',
        'pages/alpha',
        'pages/beta',
        'pages/fatal',
        'pages/retry.' + extension,
        'pages/islands',
        'pages/nested',
        'pages/crash.' + extension,
        'pages/client-only.' + extension,
        'pages/client-only.server.ts',
        'pages/items',
        'pages/falsy.' + extension,
        'pages/island-falsy.island.' + extension,
      ].map(async (path) => {
        await rm(join(fixture.root, path), { recursive: true, force: true });
      }),
    );
    await write(
      'void.config.ts',
      "import { defineConfig } from 'void/config'; export default defineConfig({target:'node',output:'static'});",
    );
    await execFileAsync('vp', ['build'], {
      cwd: fixture.root,
      stdio: 'pipe',
      timeout: 60_000,
      env: { ...process.env, NODE_ENV: 'production' },
    });
    const html = await readFile(join(fixture.root, 'dist/client/404.html'), 'utf8');
    expect(html).toContain('Missing page');
    expect(html).toContain('data-layout="root"');
    expect(html).toContain('stylesheet');
    expect(html).not.toContain('__VOID_PAGE_DATA__');
    expect(html).not.toContain('type="module"');
    expect(html).not.toContain('alice');
    expect(await pathExists(join(fixture.root, 'dist/client/_void/pages/404.json'))).toBe(false);
    if (framework === 'react') {
      await rm(join(fixture.root, 'pages/index.tsx'));
      await write(
        'void.config.ts',
        "import { defineConfig } from 'void/config'; export default defineConfig({target:'cloudflare',output:'static'});",
      );
      await execFileAsync('vp', ['build'], {
        cwd: fixture.root,
        stdio: 'pipe',
        timeout: 60_000,
        env: { ...process.env, NODE_ENV: 'production' },
      });
      const native404 = await readFile(join(fixture.root, 'dist/client/404.html'), 'utf8');
      expect(native404).toContain('Missing page');
      expect(native404).not.toContain('__VOID_PAGE_DATA__');
      expect(native404).not.toContain('type="module"');
    }
  });
}
