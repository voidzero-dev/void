import { mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { spawnSync } from 'cross-spawn';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { collectPrerenderWorkerModules } from '../../src/prerender.ts';

const packageRoot = join(import.meta.dirname, '../..');
const fixtures: Array<string> = [];
const { NODE_ENV: _nodeEnv, ...buildEnv } = process.env;

afterEach(async () => {
  await Promise.all(
    fixtures.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

async function createApp(
  files: Record<string, string>,
  target: 'cloudflare' | 'node' = 'cloudflare',
) {
  const root = await createPackageFixtureDir(packageRoot, 'image-boundary-');
  fixtures.push(root);
  await mkdir(join(root, 'node_modules'));
  await symlink(
    packageRoot,
    join(root, 'node_modules/void'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  await Promise.all(
    Object.entries({
      'package.json': '{"private":true,"type":"module"}',
      'vite.config.ts':
        "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
      'void.config.ts': `export default { target: '${target}', cloudflare: { name: 'image-boundary', compatibility_date: '2026-07-01' } };`,
      ...files,
    }).map(async ([file, source]) => {
      const path = join(root, file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, source);
    }),
  );
  return root;
}

function build(root: string) {
  const result = spawnSync('vp', ['build'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...buildEnv, VOID_INSPECTOR_PORT: 'false' },
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

function typecheckApp(root: string) {
  return spawnSync(
    join(packageRoot, 'node_modules/.bin/tsc'),
    ['-p', 'tsconfig.json', '--listFiles'],
    { cwd: root, encoding: 'utf8', timeout: 30_000 },
  );
}

async function builtFiles(root: string) {
  return await readdir(join(root, 'dist/ssr'), { recursive: true, encoding: 'utf8' });
}

async function builtRuntime(root: string) {
  const output = join(root, 'dist/ssr');
  const config = JSON.parse(await readFile(join(output, 'wrangler.json'), 'utf8'));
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

it('publishes renderer-independent image declarations without React imports', async () => {
  const declarations = await readFile(join(packageRoot, 'dist/runtime/image/index.d.mts'), 'utf8');
  expect(declarations).not.toMatch(/from ["'](?:react)(?:\/|["'])/);
  for (const name of ['ImageFont', 'ImageInput']) {
    expect(declarations).toMatch(new RegExp(`\\b${name}\\b`));
  }
});

it('typechecks a public image consumer without loading renderer or React declarations', async () => {
  const root = await createApp({
    'input.ts': `import { ImageResponse, OgImageResponse, renderImage, renderOgImage, type BrowserRunFontData, type ImageFont, type ImageInput, type ImageResponseOptions, type OgImageResponseOptions, type RenderImageOptions, type RenderOgImageOptions } from 'void/image';
import { jsx } from 'void/jsx';
import { html } from 'void/html';
const node = jsx('div', null, 'Hello');
const font: ImageFont<'Brand', BrowserRunFontData> = { name: 'Brand', data: new Uint8Array(), weight: 400 };
const inputs: ImageInput[] = [node, html\`<div>Hello</div>\`];
const dynamicScale: number = 2;
for (const input of inputs) {
  new ImageResponse(input, { width: 320, height: 168, scale: 2, fonts: [font] });
  new OgImageResponse(input, { scale: dynamicScale });
  new Response(await renderImage(input, { width: 320, height: 168, scale: 1.5 }));
  new Response(await renderOgImage(input));
}
const imageOptions: RenderImageOptions = { width: 320, height: 64, scale: dynamicScale };
const imageResponseOptions: ImageResponseOptions = { ...imageOptions, status: 201 };
new ImageResponse(node, imageResponseOptions);
const renderOptions: RenderOgImageOptions = { width: 1200, height: 600, scale: 1.5 };
new Response(await renderOgImage(node, renderOptions));
new Response(await renderOgImage(node, { width: 600 }));
new Response(await renderOgImage(node, { height: 600 }));
const responseOptions: OgImageResponseOptions = { ...renderOptions, status: 201, headers: { 'x-image': 'card' } };
new OgImageResponse(node, responseOptions);
// @ts-expect-error scale must be a number.
renderImage(node, { width: 320, height: 64, scale: '2' });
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

describe.each(['cloudflare', 'node'] as const)(
  'a %s app with void/html but without image generation',
  (target) => {
    it('bundles no image renderer for escaped HTML', async () => {
      const root = await createApp(
        {
          'routes/api/hello.ts': `import { defineHandler } from 'void';
import { html, raw } from 'void/html';
export const GET = defineHandler(async (c) => c.html(await html\`<h1>\${Promise.resolve('<Hello>')}</h1>\${raw('<strong>Trusted</strong>')}\`));
`,
        },
        target,
      );
      build(root);
      const files = await builtFiles(root);
      expect(files.filter((file) => file.endsWith('.wasm'))).toEqual([]);
      const code = (
        await Promise.all(
          files
            .filter((file) => file.endsWith('.js'))
            .map((file) => readFile(join(root, 'dist/ssr', file), 'utf8')),
        )
      ).join('\n');
      expect(code).not.toContain('Browser Run screenshot failed');
      if (target === 'node') {
        return;
      }
      const { runtime } = await builtRuntime(root);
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
