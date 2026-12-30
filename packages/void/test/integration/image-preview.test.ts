import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import type { spawn } from 'cross-spawn';
import { spawnSync } from 'cross-spawn';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { renderVoidConfig } from '../../src/config-write.ts';
import { readConfig } from '../../src/config.ts';

const repository = join(import.meta.dirname, '..', '..', '..', '..');

const fill = (color: string) =>
  `<div style={{ width: '100%', height: '100%', background: '${color}' }} />`;

/** Draws red after an await, optionally inside Suspense with a blue fallback. */
function route(suspense: boolean): string {
  const content = suspense ? `<Suspense fallback={${fill('blue')}}><Red /></Suspense>` : '<Red />';
  return `/** @jsxImportSource void/jsx */
import { defineHandler } from 'void';
import { ImageResponse } from 'void/image';
${suspense ? "import { Suspense } from 'void/jsx';\n" : ''}
async function Red() {
  await new Promise((resolve) => setTimeout(resolve, 50));
  return ${fill('red')};
}

export const GET = defineHandler(() => new ImageResponse(${content}, { width: 64, height: 64 }));
`;
}

/** Decodes an 8-bit, non-interlaced RGB or RGBA PNG. */
function decodePng(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let channels = 0;
  const data: Array<Uint8Array> = [];
  for (let offset = 8; offset < bytes.length;) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const chunk = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = view.getUint32(offset + 8);
      height = view.getUint32(offset + 12);
      const [depth, colorType, , , interlace] = chunk.subarray(8);
      if (depth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) {
        throw new Error(`Unsupported PNG format: depth ${depth}, color type ${colorType}`);
      }
      channels = colorType === 6 ? 4 : 3;
    } else if (type === 'IDAT') {
      data.push(chunk);
    }
    offset += 12 + length;
  }
  const compressed = new Uint8Array(data.reduce((size, chunk) => size + chunk.length, 0));
  let written = 0;
  for (const chunk of data) {
    compressed.set(chunk, written);
    written += chunk.length;
  }
  const raw = inflateSync(compressed);
  const stride = width * channels;
  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const value = raw[y * (stride + 1) + 1 + x];
      const left = x >= channels ? pixels[y * stride + x - channels] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const upLeft = x >= channels && y > 0 ? pixels[(y - 1) * stride + x - channels] : 0;
      const paeth = () => {
        const p = left + up - upLeft;
        const [a, b, c] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - upLeft)];
        return a <= b && a <= c ? left : b <= c ? up : upLeft;
      };
      const predictor = [0, left, up, (left + up) >> 1, paeth()][filter];
      pixels[y * stride + x] = (value + predictor) & 0xff;
    }
  }
  return {
    width,
    height,
    pixel(x: number, y: number) {
      const start = (y * width + x) * channels;
      return Array.from(pixels.subarray(start, start + 3));
    },
    rgba(x: number, y: number) {
      const start = (y * width + x) * channels;
      const rgb = Array.from(pixels.subarray(start, start + 3));
      return [...rgb, channels === 4 ? pixels[start + 3] : 255];
    },
  };
}

describe('image generation while prerendering', () => {
  let fixture: IsolatedPlayground | undefined;

  afterAll(async () => {
    await fixture?.cleanup();
  });

  it('renders an image through the local Browser Run binding during vp build', async () => {
    fixture = await createIsolatedPlayground(repository, 'playground/image-gen');
    await writeFile(
      join(fixture.root, 'void.config.ts'),
      renderVoidConfig({ ...readConfig(fixture.root), output: 'static' }),
    );
    await writeFile(
      join(fixture.root, 'pages/prerendered-image.server.ts'),
      `import { defineHandler } from 'void';
import { html } from 'void/html';
import { renderImage } from 'void/image';

export const prerender = true;

export const loader = defineHandler(async () => {
  const png = await renderImage(
    html\`<div style="width: 100%; height: 100%; background: red"></div>\`,
    { width: 4, height: 4, scale: 2 },
  );
  return { src: \`data:image/png;base64,\${btoa(String.fromCharCode(...png))}\` };
});
`,
    );
    await writeFile(
      join(fixture.root, 'pages/prerendered-image.tsx'),
      `export default function Page({ src }: { src: string }) {
  return <img id="prerendered" src={src} />;
}
`,
    );
    const result = spawnSync('vp', ['build'], {
      cwd: fixture.root,
      encoding: 'utf8',
      timeout: 120_000,
      env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);

    const clientDir = join(fixture.root, 'dist/client');
    const page = (await readdir(clientDir, { recursive: true, encoding: 'utf8' })).find((file) =>
      /(?:^|[\\/])prerendered-image(?:\.html|[\\/]index\.html)$/.test(file),
    );
    expect(page, 'prerendered HTML file').toBeDefined();
    const src = /id="prerendered" src="data:image\/png;base64,([^"]+)"/.exec(
      await readFile(join(clientDir, page!), 'utf8'),
    )?.[1];
    expect(src, 'image data URL in the prerendered page').toBeDefined();
    const image = decodePng(Uint8Array.from(atob(src!), (char) => char.charCodeAt(0)));
    expect([image.width, image.height]).toEqual([8, 8]);
    expect(image.pixel(4, 4)).toEqual([255, 0, 0]);
  }, 150_000);
});

describe('image generation in vp preview', () => {
  let fixture: IsolatedPlayground;
  let child: ReturnType<typeof spawn> | undefined;
  let base: string;

  beforeAll(async () => {
    fixture = await createIsolatedPlayground(repository, 'playground/image-gen');
    await writeFile(join(fixture.root, 'routes/async-red.tsx'), route(false));
    await writeFile(join(fixture.root, 'routes/suspense-red.tsx'), route(true));
    await writeFile(
      join(fixture.root, 'routes/styled-red.tsx'),
      `/** @jsxImportSource void/jsx */
import { css, Style } from ${JSON.stringify(fileURLToPath(import.meta.resolve('hono/css')))};
import { ImageResponse } from 'void/image';
const red = css\`width:100%; height:100%; background:red;\`;
function Box({ color }: { color: typeof red }) { return <div class={color} />; }
export const GET = (c) => new ImageResponse(<><Style />{c.req.query('prop') ? <Box color={red} /> : <div class={red} />}</>, { width: 64, height: 64 });
`,
    );
    await writeFile(
      join(fixture.root, 'routes/scaled-red.ts'),
      `import { html } from 'void/html';
import { ImageResponse } from 'void/image';
export const GET = () =>
  new ImageResponse(
    html\`<div style="width: 2px; height: 4px; background: red"></div>\`,
    { width: 4, height: 4, scale: 2 },
  );
`,
    );
    await writeFile(
      join(fixture.root, 'routes/scaled-fractional.ts'),
      `import { html } from 'void/html';
import { ImageResponse } from 'void/image';
export const GET = () =>
  new ImageResponse(
    html\`<div style="width: 100%; height: 100%; background: red"></div>\`,
    { width: 3, height: 3, scale: 1.5 },
  );
`,
    );
    await writeFile(
      join(fixture.root, 'routes/dpr-media.ts'),
      `import { html } from 'void/html';
import { ImageResponse } from 'void/image';
export const GET = () =>
  new ImageResponse(
    html\`<style>
      div { width: 100%; height: 100%; background: red; }
      @media (min-resolution: 2dppx) { div { background: rgb(0, 255, 0); } }
    </style><div></div>\`,
    { width: 4, height: 4, scale: 2 },
  );
`,
    );
    await execFileAsync('vp', ['build'], { cwd: fixture.root, stdio: 'pipe', timeout: 60_000 });
    const server = await startServer((port) => {
      child = spawnFixtureServer(fixture.root, 'preview', port);
      return child;
    }, 30_000);
    base = server.base;
  }, 120_000);

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
    await fixture?.cleanup();
  });

  it.each([
    ['an async component', '/async-red'],
    ['an async component inside Suspense', '/suspense-red'],
    ['a card styled with hono/css', '/styled-red'],
    ['a CSS class passed through a component prop', '/styled-red?prop=1'],
  ])(
    'draws the resolved content of %s',
    async (_name, path) => {
      const response = await fetch(`${base}${path}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/png');
      const image = decodePng(new Uint8Array(await response.arrayBuffer()));
      expect([image.width, image.height]).toEqual([64, 64]);
      expect(image.pixel(32, 32)).toEqual([255, 0, 0]);
    },
    60_000,
  );

  it('multiplies pixel dimensions with scale while preserving layout and transparency', async () => {
    const response = await fetch(`${base}/scaled-red`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    const image = decodePng(new Uint8Array(await response.arrayBuffer()));
    expect([image.width, image.height]).toEqual([8, 8]);
    // 2px CSS width at scale 2 paints physical x = 0..3 and leaves x = 4..7 transparent.
    expect(image.rgba(3, 4)).toEqual([255, 0, 0, 255]);
    expect(image.rgba(4, 4)).toEqual([0, 0, 0, 0]);
  }, 60_000);

  it('rounds fractional scaled dimensions to nearest whole pixels', async () => {
    const response = await fetch(`${base}/scaled-fractional`);
    expect(response.status).toBe(200);
    const image = decodePng(new Uint8Array(await response.arrayBuffer()));
    expect([image.width, image.height]).toEqual([5, 5]);
    expect(image.pixel(2, 2)).toEqual([255, 0, 0]);
  }, 60_000);

  it('renders the playground scale example across its select options', async () => {
    const page = await fetch(`${base}/examples/scale?scale=1.5`);
    expect(page.status).toBe(200);
    const markup = await page.text();
    expect(markup).toContain('name="scale"');
    expect(markup).toContain('/og/scale?scale=1.5');

    for (const [scale, expected] of [
      ['1', [320, 64]],
      ['1.5', [480, 96]],
      ['2', [640, 128]],
      ['3', [960, 192]],
      ['4', [1280, 256]],
    ] as const) {
      const response = await fetch(`${base}/og/scale?scale=${scale}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/png');
      const image = decodePng(new Uint8Array(await response.arrayBuffer()));
      expect([image.width, image.height]).toEqual(expected);
    }
  }, 60_000);

  it('matches resolution media queries for scaled images', async () => {
    const response = await fetch(`${base}/dpr-media`);
    expect(response.status).toBe(200);
    const image = decodePng(new Uint8Array(await response.arrayBuffer()));
    expect([image.width, image.height]).toEqual([8, 8]);
    expect(image.pixel(4, 4)).toEqual([0, 255, 0]);
  }, 60_000);
});
