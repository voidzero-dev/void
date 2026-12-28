import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type spawn from 'cross-spawn';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { isGeneratedAssetHeaders } from '../../src/asset-worker-bypass.ts';
import { renderVoidConfig } from '../../src/config-write.ts';
import { readConfig } from '../../src/config.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const SOURCE_PLAYGROUND = 'playground/spa';
let playground: IsolatedPlayground;
let authMiddleware = '';
let documentRoute = '';
let middlewareDir = '';
let middlewareBackupDir = '';
let publicDir = '';
let protectedAsset = '';
let protectedPage = '';
let edgeHeaderAsset = '';
let edgeRedirectAsset = '';
let voidConfig = '';
let dist = '';
const AUTH_HEADER = 'Basic Z3Vlc3Q6d2VkZGluZw==';

const middlewareSource = `import { basicAuth } from 'void';

export default basicAuth({
  username: 'guest',
  password: 'wedding',
  realm: 'Preview',
});
`;

const documentRouteSource = `export const GET = () =>
  new Response('document route response', {
    headers: { 'Content-Type': 'text/plain' },
  });
`;

const staleCloudflareAssets = {
  binding: 'ASSETS',
  not_found_handling: 'none',
} as const;

let child: ReturnType<typeof spawn> | undefined;
let previousVoidConfig: string | undefined;
let middlewareBackedUp = false;
let publicDirCreated = false;

async function saveVoidConfig(): Promise<void> {
  previousVoidConfig = await readFile(voidConfig, 'utf8');
}

async function writeStaleCloudflareConfig(): Promise<void> {
  const config = readConfig(playground.root);
  await writeFile(
    voidConfig,
    renderVoidConfig({
      ...config,
      cloudflare: {
        ...config.cloudflare,
        assets: { ...staleCloudflareAssets },
      },
    }),
  );
}

async function restoreVoidConfig(): Promise<void> {
  if (previousVoidConfig !== undefined) {
    await writeFile(voidConfig, previousVoidConfig);
    previousVoidConfig = undefined;
  }
}

async function disableMiddlewareDir(): Promise<void> {
  await rm(middlewareBackupDir, { recursive: true, force: true });
  if (await pathExists(middlewareDir)) {
    await rename(middlewareDir, middlewareBackupDir);
    middlewareBackedUp = true;
  }
}

async function restoreMiddlewareDir(): Promise<void> {
  if (!middlewareBackedUp) {
    return;
  }
  await rm(middlewareDir, { recursive: true, force: true });
  if (await pathExists(middlewareBackupDir)) {
    await rename(middlewareBackupDir, middlewareDir);
  }
  middlewareBackedUp = false;
}

async function writeProtectedAsset(): Promise<void> {
  if (!(await pathExists(publicDir))) {
    await mkdir(publicDir);
    publicDirCreated = true;
  }
  await writeFile(protectedAsset, 'protected static asset');
}

async function startSpaDevServer(): Promise<string> {
  const server = await startServer((port) => {
    child = spawnTestServer(
      'vp',
      ['dev', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
      {
        cwd: playground.root,
        env: {
          ...process.env,
          VOID_INSPECTOR_PORT: 'false',
        },
      },
    );
    return child;
  }, 30_000);
  return server.base;
}

async function startSpaPreviewServer(): Promise<string> {
  const server = await startServer((port) => {
    child = spawnTestServer(
      'vp',
      ['preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
      {
        cwd: playground.root,
        env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
      },
    );
    return child;
  }, 30_000);
  return server.base;
}

async function readBuiltAssetConfig(): Promise<{
  not_found_handling?: string;
  run_worker_first?: boolean | Array<string>;
}> {
  const emittedWrangler = JSON.parse(await readFile(join(dist, 'ssr/wrangler.json'), 'utf8')) as {
    assets?: {
      not_found_handling?: string;
      run_worker_first?: boolean | Array<string>;
    };
  };
  return emittedWrangler.assets ?? {};
}

/** Apps that keep the Worker in front of their assets get no generated `_headers`. */
async function expectNoGeneratedAssetHeaders(): Promise<void> {
  const headers = join(dist, 'client/_headers');
  if (await pathExists(headers)) {
    expect(isGeneratedAssetHeaders(await readFile(headers, 'utf8'))).toBe(false);
  }
}

beforeAll(async () => {
  playground = await createIsolatedPlayground(ROOT, SOURCE_PLAYGROUND);
  authMiddleware = join(playground.root, 'middleware/00.basic-auth-regression.ts');
  documentRoute = join(playground.root, 'routes/dashboard.ts');
  middlewareDir = join(playground.root, 'middleware');
  middlewareBackupDir = join(playground.root, `.middleware.e2e-backup-${process.pid}`);
  publicDir = join(playground.root, 'public');
  protectedAsset = join(publicDir, 'void-basic-auth-regression.txt');
  protectedPage = join(publicDir, 'protected-page.html');
  edgeHeaderAsset = join(publicDir, 'void-native-header-regression.txt');
  edgeRedirectAsset = join(publicDir, 'void-native-redirect-regression.txt');
  voidConfig = join(playground.root, 'void.config.ts');
  dist = join(playground.root, 'dist');
});

afterAll(async () => {
  await playground?.cleanup();
});

afterEach(async () => {
  if (child) {
    await killChild(child);
    child = undefined;
  }
  await rm(documentRoute, { force: true });
  await rm(join(playground.root, 'routes/api/missing.ts'), { force: true });
  await restoreMiddlewareDir();
  await rm(authMiddleware, { force: true });
  await rm(protectedAsset, { force: true });
  await rm(protectedPage, { force: true });
  await rm(edgeHeaderAsset, { force: true });
  await rm(edgeRedirectAsset, { force: true });
  if (publicDirCreated) {
    await rm(publicDir, { recursive: true, force: true });
    publicDirCreated = false;
  }
  await restoreVoidConfig();
});

describe('SPA asset routing policy', () => {
  it('keeps API-only projects on static SPA fallback while routing API requests to the worker', async () => {
    await saveVoidConfig();
    await disableMiddlewareDir();
    await writeStaleCloudflareConfig();
    await rm(dist, { recursive: true, force: true });

    await execAsync('vp build', { cwd: playground.root, stdio: 'pipe' });

    const assetConfig = await readBuiltAssetConfig();
    expect(assetConfig.not_found_handling).toBe('single-page-application');
    expect(assetConfig.run_worker_first).toEqual(['/api', '/api/*', '/__void', '/__void/*']);
    await expectNoGeneratedAssetHeaders();
  });

  it("keeps an API route's 404 in a build for a Void platform", async () => {
    await disableMiddlewareDir();
    await writeFile(
      join(playground.root, 'routes/api/missing.ts'),
      "export const GET = () => Response.json({ error: 'missing' }, { status: 404 });\n",
    );
    await rm(dist, { recursive: true, force: true });
    await execAsync('vp build', {
      cwd: playground.root,
      stdio: 'pipe',
      env: { ...process.env, VOID_DEPLOY_PROJECT_ID: 'project' },
    });

    const base = await startSpaPreviewServer();
    const missing = await fetch(`${base}/api/missing`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'missing' });
    expect((await fetch(`${base}/client/route`)).status).toBe(200);
  });

  it('keeps the SPA fallback after custom fallback rules in a build for a Void platform', async () => {
    await saveVoidConfig();
    await disableMiddlewareDir();
    await writeFile(
      voidConfig,
      renderVoidConfig({
        ...readConfig(playground.root),
        routing: { fallbacks: { '/old/*': '/api/hello' } },
      }),
    );
    await rm(dist, { recursive: true, force: true });
    await execAsync('vp build', {
      cwd: playground.root,
      stdio: 'pipe',
      env: { ...process.env, VOID_DEPLOY_PROJECT_ID: 'project' },
    });
    // The asset setting that the platform applies to an SPA with fallback rules.
    const workerConfigPath = join(
      playground.root,
      '.cloudflare/output/v1/workers/default/worker.config.json',
    );
    const workerConfig = JSON.parse(await readFile(workerConfigPath, 'utf8')) as {
      assets: { notFoundHandling: string };
    };
    workerConfig.assets.notFoundHandling = 'none';
    await writeFile(workerConfigPath, JSON.stringify(workerConfig));

    const base = await startSpaPreviewServer();
    const page = await fetch(`${base}/client/route`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<title>Vite Cloud Playground</title>');
  });

  it.each([
    ['Cloudflare', undefined],
    ['a Void platform', 'project'],
  ])('runs middleware for a page asked at another path on %s', async (_, project) => {
    await writeProtectedAsset();
    await writeFile(protectedPage, '<!doctype html><title>Protected page</title>');
    await writeFile(
      authMiddleware,
      `import { defineMiddleware } from 'void';

export default defineMiddleware(async (c, next) => {
  if (c.req.path === '/protected-page' && !c.req.header('x-user')) {
    return c.text('denied', 401);
  }
  await next();
});
`,
    );
    await rm(dist, { recursive: true, force: true });
    await execAsync('vp build', {
      cwd: playground.root,
      stdio: 'pipe',
      env: { ...process.env, VOID_DEPLOY_PROJECT_ID: project },
    });

    const base = await startSpaPreviewServer();
    for (const path of [
      '/protected-page',
      '/protected-page/',
      '/protected-page.html',
      '//protected-page',
      '/%2Fprotected-page',
    ]) {
      const get = (headers: Record<string, string>) =>
        fetch(`${base}${path}`, { redirect: 'manual', headers });
      expect((await get({})).status, path).toBe(401);
      const allowed = await get({ 'x-user': '1' });
      expect(allowed.status, path).toBe(200);
      expect(await allowed.text()).toContain('Protected page');
    }
  });

  it('applies native production routing rules before existing static assets', async () => {
    await saveVoidConfig();
    await disableMiddlewareDir();
    await writeStaleCloudflareConfig();
    await mkdir(publicDir, { recursive: true });
    await writeFile(edgeHeaderAsset, 'header asset');
    await writeFile(edgeRedirectAsset, 'redirect asset must not win');
    const config = readConfig(playground.root);
    const routing = {
      headers: {
        '/void-native-header-regression.txt': ['X-Void-Native-Rule: applied'],
      },
      redirects: {
        '/void-native-redirect-regression.txt': { to: '/redirect-target', status: 302 as const },
      },
    };
    await writeFile(voidConfig, renderVoidConfig({ ...config, routing }));
    await rm(dist, { recursive: true, force: true });
    const buildEnv = { ...process.env };
    delete buildEnv.VOID_DEPLOY_PROJECT_ID;
    delete buildEnv.VOID_DEPLOY_BUILD;
    await execAsync('vp build', {
      cwd: playground.root,
      stdio: 'pipe',
      env: buildEnv,
    });

    expect((await readBuiltAssetConfig()).run_worker_first).toEqual(['/**']);
    await expectNoGeneratedAssetHeaders();
    const base = await startSpaPreviewServer();
    const headerResponse = await fetch(`${base}/void-native-header-regression.txt`);
    expect(headerResponse.status).toBe(200);
    expect(await headerResponse.text()).toBe('header asset');
    expect(headerResponse.headers.get('x-void-native-rule')).toBe('applied');

    const redirectResponse = await fetch(`${base}/void-native-redirect-regression.txt`, {
      redirect: 'manual',
    });
    expect(redirectResponse.status).toBe(302);
    expect(redirectResponse.headers.get('location')).toContain('/redirect-target');
    expect(await redirectResponse.text()).not.toContain('redirect asset must not win');
  });

  it('routes document routes through the worker before SPA fallback HTML', async () => {
    await saveVoidConfig();
    await disableMiddlewareDir();
    await writeStaleCloudflareConfig();
    await writeFile(documentRoute, documentRouteSource);

    const base = await startSpaDevServer();
    const response = await fetch(`${base}/dashboard`, {
      headers: { Accept: 'text/html' },
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('document route response');
  });

  it('runs middleware before serving SPA fallback HTML on nested navigations', async () => {
    await saveVoidConfig();
    await writeFile(authMiddleware, middlewareSource);
    await writeStaleCloudflareConfig();
    await writeProtectedAsset();

    const base = await startSpaDevServer();
    const unauthenticatedAsset = await fetch(`${base}/void-basic-auth-regression.txt`);
    expect(unauthenticatedAsset.status).toBe(401);
    expect(await unauthenticatedAsset.text()).toBe('Authentication required');

    const authenticatedAsset = await fetch(`${base}/void-basic-auth-regression.txt`, {
      headers: { Authorization: AUTH_HEADER },
    });
    expect(authenticatedAsset.status).toBe(200);
    expect(await authenticatedAsset.text()).toBe('protected static asset');

    const unauthenticated = await fetch(`${base}/nested/spa/path`, {
      headers: { Accept: 'text/html' },
    });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get('www-authenticate')).toBe(
      'Basic realm="Preview", charset="UTF-8"',
    );
    expect(await unauthenticated.text()).toBe('Authentication required');

    const authenticated = await fetch(`${base}/nested/spa/path`, {
      headers: {
        Accept: 'text/html',
        Authorization: AUTH_HEADER,
      },
    });
    expect(authenticated.status).toBe(200);
    expect(authenticated.headers.get('content-type')).toContain('text/html');
    expect(await authenticated.text()).toContain('<title>Vite Cloud Playground</title>');
  });

  it('applies header rules to SPA fallback HTML when the app has middleware', async () => {
    await saveVoidConfig();
    await writeFile(
      voidConfig,
      renderVoidConfig({
        ...readConfig(playground.root),
        routing: { headers: { '/nested/*': ['X-Frame-Options: DENY'] } },
      }),
    );

    const base = await startSpaDevServer();
    const response = await fetch(`${base}/nested/spa/path`, { headers: { Accept: 'text/html' } });

    expect(response.status).toBe(200);
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(await response.text()).toContain('<title>Vite Cloud Playground</title>');
  });

  it('serves the SPA page for a fallback rule to /index.html', async () => {
    await saveVoidConfig();
    await disableMiddlewareDir();
    await writeFile(
      voidConfig,
      renderVoidConfig({
        ...readConfig(playground.root),
        routing: { fallbacks: { '/nested/*': '/index.html' } },
      }),
    );

    const base = await startSpaDevServer();
    for (const path of ['/nested/spa/path', '/other/spa/path']) {
      const response = await fetch(base + path, {
        headers: { Accept: 'text/html' },
        redirect: 'manual',
      });
      expect(response.status, path).toBe(200);
      expect(await response.text()).toContain('<title>Vite Cloud Playground</title>');
    }
  });
});
