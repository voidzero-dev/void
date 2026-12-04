import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import spawn from 'cross-spawn';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { collectPrerenderWorkerModules } from '../../src/prerender.ts';

const packageRoot = join(import.meta.dirname, '../..');
const fixtures: Array<string> = [];
const { NODE_ENV: _nodeEnv, ...buildEnv } = process.env;

afterEach(() => {
  for (const root of fixtures.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createApp(files: Record<string, string>, target: 'cloudflare' | 'node' = 'cloudflare') {
  const root = createPackageFixtureDir(packageRoot, 'image-boundary-');
  fixtures.push(root);
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(
    packageRoot,
    join(root, 'node_modules/void'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  for (const [file, source] of Object.entries({
    'package.json': '{"private":true,"type":"module"}',
    'vite.config.ts':
      "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
    'void.config.ts': `export default { target: '${target}', cloudflare: { name: 'image-boundary', compatibility_date: '2026-07-01' } };`,
    ...files,
  })) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, source);
  }
  return root;
}

function build(root: string) {
  const result = spawn.sync('vp', ['build'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...buildEnv, VOID_INSPECTOR_PORT: 'false' },
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

function typecheckApp(root: string) {
  return spawn.sync(
    join(packageRoot, 'node_modules/.bin/tsc'),
    ['-p', 'tsconfig.json', '--listFiles'],
    { cwd: root, encoding: 'utf8', timeout: 30_000 },
  );
}

function builtFiles(root: string) {
  return readdirSync(join(root, 'dist/ssr'), { recursive: true, encoding: 'utf8' });
}

function builtRuntime(root: string) {
  const output = join(root, 'dist/ssr');
  const config = JSON.parse(readFileSync(join(output, 'wrangler.json'), 'utf8'));
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      modules: collectPrerenderWorkerModules(output, config.main),
      modulesRoot: output,
    }),
  );
  return { runtime };
}

it('publishes renderer-independent image declarations without React imports', () => {
  const declarations = readFileSync(join(packageRoot, 'dist/runtime/image/index.d.mts'), 'utf8');
  expect(declarations).not.toMatch(/from ["'](?:react)(?:\/|["'])/);
  for (const name of ['ImageFont', 'ImageInput']) {
    expect(declarations).toMatch(new RegExp(`\\b${name}\\b`));
  }
});

it('typechecks a public image consumer without loading renderer or React declarations', () => {
  const root = createApp({
    'input.ts': `import { ImageResponse, OgImageResponse, renderImage, renderOgImage, type BrowserRunFontData, type ImageFont, type ImageInput, type OgImageResponseOptions, type RenderOgImageOptions } from 'void/image';
import { jsx } from 'void/jsx';
import { html } from 'void/html';
const node = jsx('div', null, 'Hello');
const font: ImageFont<'Brand', BrowserRunFontData> = { name: 'Brand', data: new Uint8Array(), weight: 400 };
const inputs: ImageInput[] = [node, html\`<div>Hello</div>\`];
for (const input of inputs) {
  new ImageResponse(input, { width: 320, height: 168, fonts: [font] });
  new OgImageResponse(input);
  new Response(await renderImage(input, { width: 320, height: 168 }));
  new Response(await renderOgImage(input));
}
const renderOptions: RenderOgImageOptions = { width: 1200, height: 600 };
new Response(await renderOgImage(node, renderOptions));
new Response(await renderOgImage(node, { width: 600 }));
new Response(await renderOgImage(node, { height: 600 }));
const responseOptions: OgImageResponseOptions = { ...renderOptions, status: 201, headers: { 'x-image': 'card' } };
new OgImageResponse(node, responseOptions);
// @ts-expect-error Set dimensions explicitly instead of using a social preset.
renderOgImage(node, { preset: 'x' });
// @ts-expect-error Set dimensions explicitly instead of using a social preset.
new OgImageResponse(node, { preset: 'x' });
// @ts-expect-error HTTP options belong to the response wrapper.
renderOgImage(node, { headers: {} });
// @ts-expect-error HTTP options belong to the response wrapper.
renderImage(node, { width: 320, height: 168, status: 200 });
`,
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        lib: ['ES2022', 'DOM'],
        types: [],
        strict: true,
        skipLibCheck: false,
        noEmit: true,
      },
      files: ['input.ts'],
    }),
  });
  const result = typecheckApp(root);
  expect(result.status, `${result.stdout ?? ''}${result.stderr ?? ''}`).toBe(0);
  const files = result.stdout.replaceAll('\\', '/');
  expect(files).not.toMatch(/node_modules\/(?:@types\/react)\//);
});

it('fills in the assets module of a built Worker from the client output', async () => {
  const root = createApp({
    // The app's only use of the optimizer, so this call mounts the endpoint.
    'routes/api/url.ts': `import { getImageUrl } from 'void/image';
export const GET = (c) => c.text(getImageUrl({ src: '/logo.png', width: 64, base: c.req.url }));
`,
    'public/logo.png': 'logo',
    'public/robots.txt': 'robots',
  });
  build(root);
  const facts = `export default ${JSON.stringify({
    images: {
      immutableFiles: [],
      digests: { '/logo.png': createHash('sha256').update('logo').digest('hex').slice(0, 32) },
    },
  })};\n`;
  // The copy that deploys and the copy that previews and prerenders.
  for (const bundle of ['.cloudflare/output/v1/workers/default/bundle', 'dist/ssr']) {
    expect(readFileSync(join(root, bundle, '__void_assets.mjs'), 'utf8')).toBe(facts);
  }
  const output = JSON.parse(
    readFileSync(join(root, '.cloudflare/output/v1/workers/default/worker.config.json'), 'utf8'),
  ) as { manifest: { modules: Record<string, { type: string }> } };
  expect(output.manifest.modules['__void_assets.mjs']).toEqual({ type: 'esm' });
  expect(readdirSync(join(root, 'dist/client'))).not.toContain('__void_assets.mjs');

  // The prerender runner's module loader resolves the Worker's import of it.
  const { runtime } = builtRuntime(root);
  try {
    const response = await runtime.dispatchFetch('http://localhost/api/url');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('http://localhost/_void/image?url=%2Flogo.png&w=64&q=75');
  } finally {
    await runtime.dispose();
  }
});

describe.each(['cloudflare', 'node'] as const)(
  'a %s app with void/html but without image generation',
  (target) => {
    it('bundles no image renderer for escaped HTML', async () => {
      const root = createApp(
        {
          'routes/api/hello.ts': `import { defineHandler } from 'void';
import { html, raw } from 'void/html';
export const GET = defineHandler(async (c) => c.html(await html\`<h1>\${Promise.resolve('<Hello>')}</h1>\${raw('<strong>Trusted</strong>')}\`));
`,
        },
        target,
      );
      build(root);
      const files = builtFiles(root);
      expect(files.filter((file) => file.endsWith('.wasm'))).toEqual([]);
      expect(files).not.toContain('__void_assets.mjs');
      const code = files
        .filter((file) => file.endsWith('.js'))
        .map((file) => readFileSync(join(root, 'dist/ssr', file), 'utf8'))
        .join('\n');
      expect(code).not.toContain('Browser Run screenshot failed');
      if (target === 'node') {
        return;
      }
      const { runtime } = builtRuntime(root);
      try {
        const response = await runtime.dispatchFetch('http://localhost/api/hello');
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toMatch(/^text\/html;/);
        expect(await response.text()).toBe('<h1>&lt;Hello&gt;</h1><strong>Trusted</strong>');
      } finally {
        await runtime.dispose();
      }
    });
  },
);
