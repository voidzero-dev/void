import type { ChildProcess } from 'node:child_process';
import { appendFile, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from './child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from './integration-helpers.ts';
import type { IsolatedPlayground, StartedServer } from './integration-helpers.ts';
import { launchPagesBrowser } from './pages-browser.ts';

const ROOT = join(import.meta.dirname, '..');

type StarterFramework = { adapterImport: string; adapterPlugin: string; pageExtension: string };
// Adapter packages typecheck their tests without Vite's client types, which the
// template's `?raw` import needs, so load it at runtime instead of importing its types.
const { SCAFFOLD_FRAMEWORKS, createPagesStarterTemplate } = (await import(
  join(ROOT, 'packages/void/src/cli/template.ts')
)) as {
  SCAFFOLD_FRAMEWORKS: Record<CspStarterFramework['framework'], StarterFramework>;
  createPagesStarterTemplate: (options: {
    framework: CspStarterFramework['framework'];
    starterMode: 'static';
    voidPackageSpec: string;
    adapterPackageSpec: string;
  }) => { files: Record<string, string> };
};

type CspTestWindow = Window & { __cspViolations?: Array<string> };

const STATIC_HTML = '<!doctype html><title>static</title><script>document.title = "ran"</script>';

export type CspStarterFramework = {
  framework: 'react' | 'vue' | 'svelte' | 'solid';
  /**
   * `pages/about.<extension>`: renders a `<style>` with `useNonce()` that colors
   * `.csp-about` rgb(0, 128, 0), and a `<Link href="/">` with test id `csp-home`.
   */
  aboutPage: string;
};

/**
 * The page `void init` scaffolds for a framework, served with `csp: true`. It must
 * render, hydrate, navigate and hot-reload CSS with no violation, and the report
 * endpoint must log a real browser's report for a blocked script, without its URL.
 */
export function defineCspStarterContract({ framework, aboutPage }: CspStarterFramework): void {
  const config = SCAFFOLD_FRAMEWORKS[framework];
  let fixture: IsolatedPlayground;
  let browser: Browser;

  beforeAll(async () => {
    // The playground's installed dependencies, with the starter's own files in place of its app.
    fixture = await createIsolatedPlayground(ROOT, `playground/${framework}-pages`);
    await Promise.all(
      (await readdir(fixture.root)).map(async (entry) => {
        if (entry !== 'node_modules' && entry !== 'package.json') {
          await rm(join(fixture.root, entry), { recursive: true, force: true });
        }
      }),
    );
    const starter = createPagesStarterTemplate({
      framework,
      starterMode: 'static',
      voidPackageSpec: 'workspace:*',
      adapterPackageSpec: 'workspace:*',
    });
    const files: Record<string, string> = {
      ...starter.files,
      'void.config.ts': `import { defineConfig } from 'void/config';\n\nexport default defineConfig({\n  routing: { typedRoutes: true },\n  csp: true,\n});\n`,
      // The starter's own config also turns on the React Compiler, which the playground doesn't install.
      'vite.config.ts': `import { ${config.adapterImport} } from '${config.adapterPlugin}';\nimport { defineConfig } from 'vite-plus';\nimport { voidPlugin } from 'void';\n\nexport default defineConfig({\n  plugins: [voidPlugin(), ${config.adapterImport}()],\n});\n`,
      [`pages/about.${config.pageExtension}`]: aboutPage,
      // An inline script without a nonce: the policy blocks it and the browser reports it.
      'routes/inline.ts': `import { defineHandler } from 'void';\n\nexport const GET = defineHandler((c) =>\n  c.html('<!doctype html><title>inline</title><script>document.title = "ran"</script>'),\n);\n`,
      'routes/api/ping.ts': `import { defineHandler } from 'void';\n\nexport const GET = defineHandler(() => ({ ok: true }));\n`,
      // A cached page, which renders on every request under a nonce, and `void build` says so.
      [`pages/about.server.ts`]: 'export const revalidate = 60;\n',
      // A second, secureHeaders policy on one path: an error in dev, a build warning.
      'middleware/01.legacy-csp.ts': `import { NONCE, secureHeaders } from 'hono/secure-headers';\nimport { defineMiddleware } from 'void';\n\nconst legacy = secureHeaders({ contentSecurityPolicy: { scriptSrc: ["'self'", NONCE] } });\n\nexport default defineMiddleware((c, next) => (c.req.path === '/legacy' ? legacy(c, next) : next()));\n`,
      // A file served unchanged from assets: it holds no nonce, so it must get no policy.
      'public/static.html': STATIC_HTML,
      'routes/legacy.ts': `import { defineHandler } from 'void';\n\nexport const GET = defineHandler((c) => c.html('<!doctype html><title>legacy</title>'));\n`,
    };
    await Promise.all(
      Object.entries(files).map(async ([path, content]) => {
        await mkdir(dirname(join(fixture.root, path)), { recursive: true });
        await writeFile(join(fixture.root, path), content);
      }),
    );
    browser = await launchPagesBrowser();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await fixture?.cleanup();
  });

  async function openPage(): Promise<{ page: Page; violations: () => Promise<Array<string>> }> {
    const page = await browser.newPage();
    const errors: Array<string> = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) {
        errors.push(message.text());
      }
    });
    await page.addInitScript(() => {
      const target = window as CspTestWindow;
      target.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', (event) => {
        target.__cspViolations?.push(`${event.effectiveDirective} ${event.blockedURI}`);
      });
    });
    return {
      page,
      violations: async () => [
        ...(await page.evaluate(() => (window as CspTestWindow).__cspViolations ?? [])),
        ...errors,
      ],
    };
  }

  describe.each(['dev', 'preview'] as const)('%s', (mode) => {
    let server: StartedServer;
    let child: ChildProcess | undefined;
    let buildOutput = '';

    beforeAll(async () => {
      if (mode === 'preview') {
        const build = await spawnAsync('vp', ['run', 'build'], {
          cwd: fixture.root,
          encoding: 'utf8',
        });
        buildOutput = `${build.stdout}${build.stderr}`;
        expect(build.status, buildOutput).toBe(0);
      }
      server = await startServer(
        (port) => (child = spawnFixtureServer(fixture.root, mode, port)),
        60_000,
        { expectBody: 'Welcome to Void' },
      );
    }, 180_000);

    afterAll(async () => {
      if (child) {
        await killChild(child);
      }
    });

    it('renders, hydrates and navigates the starter under the baseline with no violations', async () => {
      const { page, violations } = await openPage();
      try {
        const response = await page.goto(`${server.base}/about`, { waitUntil: 'networkidle' });
        const policy = response?.headers()['content-security-policy'] ?? '';
        const nonce = await page
          .locator('meta[property=csp-nonce]')
          .evaluate((meta) => (meta as HTMLMetaElement).nonce);
        expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
        expect(policy).toContain(`script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`);
        expect(policy).toContain(`style-src 'self' 'nonce-${nonce}'`);
        expect(policy).toContain("frame-ancestors 'self'; report-uri /_void/csp-report");
        expect(policy.includes('ws://localhost:*')).toBe(mode === 'dev');
        if (mode === 'dev') {
          expect(stripVTControlCharacters(server.output())).toContain(
            'CSP:     enforced · nonce on · reports → terminal',
          );
        }
        await expect
          .poll(() =>
            page.locator('.csp-about').evaluate((element) => getComputedStyle(element).color),
          )
          .toBe('rgb(0, 128, 0)');

        // A client navigation keeps the document's policy and nonce.
        await page.getByTestId('csp-home').click();
        await page.getByRole('heading', { name: 'Welcome to Void' }).waitFor();
        await page.waitForLoadState('networkidle');
        expect(
          await page
            .locator('meta[property=csp-nonce]')
            .evaluate((meta) => (meta as HTMLMetaElement).nonce),
        ).toBe(nonce);
        expect(await violations()).toEqual([]);
      } finally {
        await page.close();
      }
    });

    if (mode === 'dev') {
      it('applies a CSS hot update under the policy', async () => {
        const { page, violations } = await openPage();
        try {
          await page.goto(server.base, { waitUntil: 'networkidle' });
          await appendFile(
            join(fixture.root, 'pages/style.css'),
            '\n#welcome-title { color: rgb(1, 2, 3); }\n',
          );
          await expect
            .poll(
              () =>
                page
                  .locator('#welcome-title')
                  .evaluate((element) => getComputedStyle(element).color),
              {
                timeout: 15_000,
              },
            )
            .toBe('rgb(1, 2, 3)');
          expect(await violations()).toEqual([]);
        } finally {
          await page.close();
        }
      });
    }

    it('blocks an inline script without the nonce, and logs the report without its URL', async () => {
      const { page } = await openPage();
      try {
        await page.goto(`${server.base}/inline?email=person@example.com`);
        expect(await page.title()).toBe('inline');
        const line =
          mode === 'dev'
            ? 'CSP blocked script-src-elem inline on an unknown page'
            : 'CSP report: script-src-elem blocked inline on an unknown page';
        await expect.poll(() => server.output(), { timeout: 15_000 }).toContain(line);
        expect(server.output()).not.toContain('person@example.com');
      } finally {
        await page.close();
      }
    });

    it('sends no policy on a static HTML file, whose inline script has no nonce to match', async () => {
      const response = await fetch(`${server.base}/static.html`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(STATIC_HTML);
      expect(response.headers.get('content-security-policy')).toBeNull();
      expect(response.headers.get('content-security-policy-report-only')).toBeNull();
    });

    if (mode === 'preview') {
      it('warns at build about cached pages and a second secureHeaders policy', async () => {
        expect(buildOutput).toContain(
          '[void] csp: a nonce changes on every request, so these pages render on every request instead of from the ISR cache: /about.',
        );
        expect(buildOutput).toContain(
          "[void] csp: middleware/01.legacy-csp.ts sets secureHeaders' contentSecurityPolicy while csp is set in void.config.ts.",
        );
        // In production the page still renders; both policies carry the same nonce.
        const response = await fetch(`${server.base}/legacy`);
        expect(response.status).toBe(200);
        const [own, voids] = response.headers.get('content-security-policy')?.split(', ') ?? [];
        expect(/'nonce-([^']+)'/.exec(own ?? '')?.[1]).toBe(
          /'nonce-([^']+)'/.exec(voids ?? '')?.[1],
        );
      });
    } else {
      it("fails a request that sends secureHeaders' policy beside csp", async () => {
        const response = await fetch(`${server.base}/legacy`, { headers: { accept: 'text/html' } });
        expect(response.status).toBe(500);
        await expect
          .poll(() => server.output())
          .toContain("a second Content Security Policy built with the request's nonce");
      });
    }

    it('sends the policy only on HTML, and answers reports with 204', async () => {
      const json = await fetch(`${server.base}/api/ping`);
      expect(await json.json()).toEqual({ ok: true });
      expect(json.headers.get('content-security-policy')).toBeNull();
      const report = await fetch(`${server.base}/_void/csp-report`, {
        method: 'POST',
        headers: { 'content-type': 'application/csp-report' },
        body: 'not a report',
      });
      expect(report.status).toBe(204);
      expect(report.headers.get('content-security-policy')).toBeNull();
    });
  });
}
