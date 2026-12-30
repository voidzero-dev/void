import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as bundle } from 'esbuild';
import type { Browser } from 'playwright';
import { build, createServer } from 'vite';
import type { Plugin, ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { collectBrowserDiagnostics } from '../../../../test/browser-helpers.ts';
import { launchPagesBrowser } from '../../../../test/pages-browser.ts';

// Page code shares its imports with server code: a page module imports `defer` beside its
// loader. The browser bundle must load without server-only modules such as node:async_hooks.
// Expand Windows short names like RUNNER~1 so Vite sees the same root for both HTML inputs.
const root = await realpath(await mkdtemp(join(tmpdir(), 'void-browser-imports-')));
const handlerFile = fileURLToPath(new URL('../../dist/runtime/handler/index.mjs', import.meta.url));

/** The Void plugin points bare `void` at the handler entry, in the browser as on the server. */
const voidRedirect: Plugin = {
  name: 'void-redirect',
  enforce: 'pre',
  resolveId(id) {
    return id === 'void' ? handlerFile : undefined;
  },
};

const pages = {
  void: `import { defer, requestLocal, waitUntil } from 'void';\ndocument.body.dataset.loaded = [defer, requestLocal, waitUntil].map((helper) => typeof helper).join(' ');\n`,
  'void/handler': `import { defer, requestLocal, waitUntil } from 'void/handler';\ndocument.body.dataset.loaded = [defer, requestLocal, waitUntil].map((helper) => typeof helper).join(' ');\n`,
  // A package that bundles and minifies its own copy.
  books: `import { defer, requestLocal, waitUntil } from 'books';\ndocument.body.dataset.loaded = [defer, requestLocal, waitUntil].map((helper) => typeof helper).join(' ');\n`,
};

async function writeApp(): Promise<void> {
  await mkdir(join(root, 'node_modules'), { recursive: true });
  await symlink(
    join(import.meta.dirname, '..', '..'),
    join(root, 'node_modules', 'void'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const books = join(root, 'node_modules/books');
  await bundle({
    stdin: {
      contents: "export { defer, requestLocal, waitUntil } from 'void/handler';",
      resolveDir: join(import.meta.dirname, '../..'),
    },
    bundle: true,
    minify: true,
    format: 'esm',
    platform: 'neutral',
    outfile: join(books, 'index.js'),
  });
  await writeFile(
    join(books, 'package.json'),
    JSON.stringify({ name: 'books', type: 'module', exports: './index.js' }),
  );
  await Promise.all(
    Array.from(Object.entries(pages).entries(), async ([index, [specifier, source]]) => {
      await writeFile(join(root, `page${index}.ts`), source);
      await writeFile(
        join(root, `page${index}.html`),
        `<!doctype html><title>${specifier}</title><script type="module" src="./page${index}.ts"></script>`,
      );
    }),
  );
}

const input = Object.keys(pages).map((_specifier, index) => join(root, `page${index}.html`));

let browser: Browser;

beforeAll(async () => {
  await writeApp();
  browser = await launchPagesBrowser();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await rm(root, { recursive: true, force: true });
});

async function expectPagesToLoad(origin: string): Promise<void> {
  for (const [index, specifier] of Object.keys(pages).entries()) {
    const page = await browser.newPage();
    const diagnostics = collectBrowserDiagnostics(page);
    const errors: Array<string> = [];
    page.on('pageerror', (error) => errors.push(error.message));
    try {
      await page.goto(`${origin}/page${index}.html`);
      await page.waitForFunction(() => document.body.dataset.loaded !== undefined, undefined, {
        timeout: 10_000,
      });
      expect(await page.evaluate(() => document.body.dataset.loaded), specifier).toBe(
        'function function function',
      );
      expect(errors, `${specifier}\n${diagnostics()}`).toEqual([]);
    } catch (error) {
      throw new Error(`${specifier}: ${String(error)}\n${diagnostics()}`, { cause: error });
    } finally {
      await page.close();
    }
  }
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
};

describe('void and void/handler in the browser', () => {
  it('load in a built app', async () => {
    const outDir = join(root, 'dist');
    await build({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [voidRedirect],
      build: { outDir, rollupOptions: { input } },
    });
    const server: Server = createHttpServer(async (request, response) => {
      const path = new URL(request.url ?? '/', 'http://localhost').pathname;
      try {
        const body = await readFile(join(outDir, path));
        response.writeHead(200, { 'content-type': CONTENT_TYPES[extname(path)] ?? 'text/plain' });
        response.end(body);
      } catch {
        response.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      await expectPagesToLoad(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    } finally {
      server.close();
    }
  }, 60_000);

  it('load from the dev server', async () => {
    const server: ViteDevServer = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [voidRedirect],
      server: { host: '127.0.0.1', port: 0, ws: false },
      optimizeDeps: { noDiscovery: true },
    });
    await server.listen();
    try {
      await expectPagesToLoad(server.resolvedUrls!.local[0].replace(/\/$/, ''));
    } finally {
      await server.close();
    }
  }, 60_000);
});
