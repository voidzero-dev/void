import type { ChildProcess } from 'node:child_process';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getWorkerAssetsDir, getWorkerConfigPath } from '@cloudflare/build-output-utils';
import type { Manifest } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  requestWebSocketUpgrade,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { GENERATED_ASSET_HEADERS_MARKER } from '../../src/asset-worker-bypass.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
let fixture: IsolatedPlayground;
let DEV_BASE: string;
let PREVIEW_BASE: string;

// The dev and the build + preview groups share one copy, as they shared the source directory.
beforeAll(async () => {
  fixture = await createIsolatedPlayground(ROOT, 'playground/ssr');
});

afterAll(async () => {
  await fixture?.cleanup();
});

async function clientEntryFile(): Promise<string> {
  const manifest = JSON.parse(
    await readFile(join(fixture.root, 'dist/client/.vite/manifest.json'), 'utf8'),
  ) as Record<string, { file: string; isEntry?: boolean }>;
  return Object.values(manifest).find((entry) => entry.isEntry)!.file;
}

describe('playground/ssr dev', () => {
  let child: ChildProcess;

  beforeAll(async () => {
    const server = await startServer((port) => {
      child = spawnFixtureServer(fixture.root, 'dev', port);
      return child;
    }, 20_000);
    DEV_BASE = server.base;
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
  });

  it('serves SSR output for / and non-root paths', async () => {
    const rootResponse = await fetch(`${DEV_BASE}/`);
    expect(rootResponse.status).toBe(200);
    const rootHtml = await rootResponse.text();
    expect(rootHtml).toContain('Void SSR Playground');
    expect(rootHtml).toContain('Rendered URL: <!-- -->/');
    expect(rootHtml).toContain('<script type="module" src="/@vite/client"></script>');
    expect(rootHtml).toContain('<script type="module" src="/src/main.client.tsx"></script>');
    expect(rootHtml).toContain('__vite_plugin_react_preamble_installed__ = true');

    const nestedResponse = await fetch(`${DEV_BASE}/dashboard`);
    expect(nestedResponse.status).toBe(200);
    const nestedHtml = await nestedResponse.text();
    expect(nestedHtml).toContain('Rendered URL: <!-- -->/dashboard');

    const clientEntryResponse = await fetch(`${DEV_BASE}/src/main.client.tsx`);
    expect(clientEntryResponse.status).toBe(200);
    const contentType = clientEntryResponse.headers.get('content-type') ?? '';
    expect(contentType).toContain('javascript');
  });

  it('answers a browser WebSocket to an unknown path with 404 and keeps serving', async () => {
    // Browsers send `Sec-Fetch-Dest: websocket`, which the SSR fallback looks up as an asset.
    const status = await requestWebSocketUpgrade(`${DEV_BASE}/no-such-socket`, {
      'Sec-Fetch-Dest': 'websocket',
    });
    expect(status).toBe(404);
    expect((await fetch(`${DEV_BASE}/dashboard`)).status).toBe(200);
  });
});

describe('playground/ssr build + preview', () => {
  let child: ChildProcess;

  beforeAll(async () => {
    await mkdir(join(fixture.root, 'public'), { recursive: true });
    await writeFile(join(fixture.root, 'public/favicon.ico'), 'icon');
    await writeFile(join(fixture.root, 'public/about'), 'shadow');
    await appendFile(join(fixture.root, 'src/main.client.tsx'), "\nimport './test.css';\n");
    await writeFile(
      join(fixture.root, 'src/test.css'),
      `@font-face { font-family: Test; src: url("./test.woff2"); }
body { background-image: url("./withdrawn.svg?no-inline"), url("./intact.svg"), url("./removed.svg?no-inline"); }`,
    );
    await writeFile(join(fixture.root, 'src/test.woff2'), new Uint8Array(4097));
    await writeFile(join(fixture.root, 'src/withdrawn.svg'), '<svg/>');
    await writeFile(join(fixture.root, 'src/removed.svg'), '<svg><desc>removed</desc></svg>');
    await writeFile(
      join(fixture.root, 'src/intact.svg'),
      `<svg xmlns="http://www.w3.org/2000/svg"><desc>${'x'.repeat(4096)}</desc></svg>`,
    );
    await writeFile(
      join(fixture.root, 'late-output.config.ts'),
      `
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mergeConfig } from 'vite';
import config from './vite.config.ts';

export default mergeConfig(config, {
  plugins: [{
    name: 'late-output',
    writeBundle: {
      order: 'post',
      handler() {
        if (this.environment.name !== 'client') return;
        const dir = this.environment.config.build.outDir;
        const path = join(dir, '.vite/manifest.json');
        const manifest = JSON.parse(readFileSync(path, 'utf8'));
        rmSync(join(dir, manifest['src/removed.svg'].file));
        const withdrawn = manifest['src/withdrawn.svg'].file;
        if (!Object.values(manifest).some((entry) => entry.immutableFiles?.includes(withdrawn))) {
          throw new Error('Expected the emitted SVG to have immutable provenance');
        }
        for (const entry of Object.values(manifest)) {
          if (entry.immutableFiles) {
            entry.immutableFiles = entry.immutableFiles.filter((file) => file !== withdrawn);
          }
        }
        const late = 'assets/late-abcdefgh.svg';
        writeFileSync(join(dir, late), '<svg/>');
        manifest.late = { file: late, immutableFiles: [late] };
        writeFileSync(path, JSON.stringify(manifest));
      },
    },
  }],
});
`,
    );
    await execFileAsync('vp', ['build', '--config', 'late-output.config.ts'], {
      cwd: fixture.root,
      stdio: 'pipe',
    });

    const server = await startServer((port) => {
      child = spawnFixtureServer(fixture.root, 'preview', port);
      return child;
    }, 20_000);
    PREVIEW_BASE = server.base;
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
  });

  it('emits worker entry and client manifest', async () => {
    const workerEntry = join(fixture.root, 'dist/ssr/index.js');
    const clientManifest = join(fixture.root, 'dist/client/.vite/manifest.json');

    expect(await pathExists(workerEntry)).toBe(true);
    expect(await pathExists(clientManifest)).toBe(true);
    expect(await pathExists(join(fixture.root, 'cloudflare.config.ts'))).toBe(false);

    const code = await readFile(workerEntry, 'utf8');
    // String literals survive minification; function names may be mangled
    expect(code).toContain('/.vite/manifest.json');
    expect(code).toContain('src/main.client.tsx');

    const wranglerConfig = JSON.parse(
      await readFile(join(fixture.root, 'dist/ssr/wrangler.json'), 'utf8'),
    ) as {
      assets?: {
        not_found_handling?: string;
        run_worker_first?: boolean | Array<string>;
      };
      kv_namespaces?: Array<{ binding: string }>;
    };
    // No middleware or routing rules: Cloudflare serves the hashed bundles itself.
    const runWorkerFirst = wranglerConfig.assets?.run_worker_first as Array<string>;
    expect(runWorkerFirst).toContain('!/favicon.ico');
    expect(runWorkerFirst[0]).toBe('/**');
    expect(runWorkerFirst).toContain(`!/${await clientEntryFile()}`);
    expect(wranglerConfig.assets?.not_found_handling).toBe('none');
    expect(wranglerConfig.kv_namespaces?.some((b) => b.binding === 'KV')).toBe(true);

    const headers = await readFile(join(fixture.root, 'dist/client/_headers'), 'utf8');
    expect(headers.split('\n')[0]).toBe(GENERATED_ASSET_HEADERS_MARKER);
    expect(headers).toContain(
      `/${await clientEntryFile()}\n  Cache-Control: public, max-age=31536000, immutable\n`,
    );
    // Preview and direct deploy use the native asset routing and headers.
    const nativeRoot = fixture.root;
    const native = JSON.parse(await readFile(getWorkerConfigPath(nativeRoot), 'utf8'));
    expect(native.assets.runWorkerFirst).toEqual(runWorkerFirst);
    expect(await readFile(join(getWorkerAssetsDir(nativeRoot), '_headers'), 'utf8')).toBe(headers);
  });

  it('bypasses fingerprinted CSS, fonts and images with final manifest provenance', async () => {
    const assetsDir = getWorkerAssetsDir(fixture.root);
    const manifest = JSON.parse(
      await readFile(join(assetsDir, '.vite/manifest.json'), 'utf8'),
    ) as Manifest;
    const files = [
      manifest['src/main.client.tsx'].css![0],
      manifest['src/test.woff2'].file,
      manifest['src/intact.svg'].file,
    ];
    const config = JSON.parse(await readFile(getWorkerConfigPath(fixture.root), 'utf8'));
    const headers = await readFile(join(assetsDir, '_headers'), 'utf8');
    for (const file of files) {
      expect.soft(config.assets.runWorkerFirst).toContain(`!/${file}`);
      const response = await fetch(`${PREVIEW_BASE}/${file}`, { headers: { cookie: 'a=b' } });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      await response.arrayBuffer();
      expect
        .soft(headers)
        .toContain(`/${file}\n  Cache-Control: public, max-age=31536000, immutable\n`);
    }
    for (const { file } of [
      manifest['src/withdrawn.svg'],
      manifest['src/removed.svg'],
      manifest.late,
    ]) {
      expect(config.assets.runWorkerFirst).not.toContain(`!/${file}`);
      expect(headers).not.toContain(`/${file}\n`);
    }
    const missing = await fetch(`${PREVIEW_BASE}/assets/unlisted-abcdefgh.css`);
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe('Not Found');
  });

  it('preview serves the hashed client entry immutable with and without cookies', async () => {
    for (const headers of [{}, { cookie: 'a=b' }] as Array<Record<string, string>>) {
      const response = await fetch(`${PREVIEW_BASE}/${await clientEntryFile()}`, { headers });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      await response.arrayBuffer();
    }
  });

  it('preview serves SSR pages', async () => {
    const rootFirst = await (await fetch(`${PREVIEW_BASE}/`)).text();
    const rootSecond = await (await fetch(`${PREVIEW_BASE}/`)).text();
    expect(rootFirst).toContain('Rendered URL: <!-- -->/');
    expect(rootSecond).toContain('Rendered URL: <!-- -->/');

    const previewTeamHtml = await (await fetch(`${PREVIEW_BASE}/team`)).text();
    expect(previewTeamHtml).toContain('Rendered URL: <!-- -->/team');
    // A file answers before the app renders its URL.
    expect(await (await fetch(`${PREVIEW_BASE}/about`)).text()).toBe('shadow');
  });
});
