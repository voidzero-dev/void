import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import type { Rolldown } from 'vite';
import solid from 'vite-plugin-solid';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { defineImageContractTests } from '../../../../test/image-contract.ts';
import { getImageProps } from '../../src/runtime/image-props.ts';
import type { ImageProps } from '../../src/runtime/image-props.ts';

const PACKAGE_ROOT = join(import.meta.dirname, '..', '..');
const TMP = packageFixturePath(import.meta.dirname, '__tmp_image_ssr__');

type ServerRenderer = {
  /** Render `Image`s inside an `ImagePreloadContext` provider, as the page renderer does. */
  render(images: Array<Record<string, unknown>>): { html: string; head: string };
  /** Render an `Image` without a preload collector, as the browser does. */
  renderWithoutCollector(props: ImageProps): string;
};

let renderer: ServerRenderer;

/**
 * Compile the Solid `Image` as `vite-plugin-solid` compiles it for the
 * server (hydratable SSR output) and load it with Solid's server renderer.
 */
async function compileServerRenderer(): Promise<ServerRenderer> {
  const runtime = join(PACKAGE_ROOT, 'src', 'runtime');
  // Inside the package, so `solid-js` and `void` resolve as for an app.
  mkdirSync(TMP, { recursive: true });
  const entry = join(TMP, 'entry.ts');
  writeFileSync(
    entry,
    `
import { createComponent } from "solid-js";
import { renderToString } from "solid-js/web";
import { createImagePreloadCollector } from "void/image";
import { ImagePreloadContext } from ${JSON.stringify(join(runtime, 'context.ts'))};
import { Image } from ${JSON.stringify(join(runtime, 'image.tsx'))};

export function render(images) {
  const preloads = createImagePreloadCollector();
  const html = renderToString(() =>
    createComponent(ImagePreloadContext.Provider, {
      value: preloads,
      get children() {
        return images.map((props) => createComponent(Image, props));
      },
    }),
  );
  return { html, head: preloads.render() };
}

export function renderWithoutCollector(props) {
  return renderToString(() => createComponent(Image, props));
}
`,
  );
  const output = (await build({
    root: PACKAGE_ROOT,
    configFile: false,
    logLevel: 'silent',
    plugins: [solid({ ssr: true })],
    build: {
      ssr: entry,
      write: false,
      minify: false,
      rollupOptions: { external: [/^solid-js(\/|$)/, /^void(\/|$)/] },
    },
  })) as Rolldown.RolldownOutput;
  const chunk = output.output.find((item) => item.type === 'chunk' && item.isEntry);
  if (!chunk || chunk.type !== 'chunk') {
    throw new Error('Expected an SSR entry chunk.');
  }
  const file = join(TMP, 'entry.mjs');
  writeFileSync(file, chunk.code);
  return (await import(pathToFileURL(file).href)) as ServerRenderer;
}

beforeAll(async () => {
  renderer = await compileServerRenderer();
}, 60_000);

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

defineImageContractTests({
  render: (images) => renderer.render(images),
  getImageProps: (props) => getImageProps(props as ImageProps),
});

/** Server markup without Solid's hydration keys. */
function withoutHydrationKeys(html: string): string {
  return html.replaceAll(/ data-hk="[^"]*"/g, '');
}

describe('Image server rendering', () => {
  it('takes Solid attribute names, a CSS string style and keeps handlers off the markup', () => {
    const { html } = renderer.render([
      {
        src: '/a.png',
        alt: 'A',
        width: 100,
        height: 100,
        class: 'rounded shadow',
        fetchpriority: 'low',
        referrerpolicy: 'no-referrer',
        style: 'border-radius: 8px; object-fit: cover',
        draggable: false,
        onLoad: () => {},
        onError: () => {},
      },
    ]);
    // Solid's server renderer ends a spread `class` with a space.
    expect(withoutHydrationKeys(html)).toBe(
      '<img alt="A" referrerpolicy="no-referrer" draggable="false" fetchpriority="low" loading="lazy" width="100" height="100" decoding="async" data-nimg="1" class="rounded shadow " style="color:transparent;border-radius:8px;object-fit:cover" srcset="/_void/image?url=%2Fa.png&amp;w=128&amp;q=75 1x, /_void/image?url=%2Fa.png&amp;w=256&amp;q=75 2x" src="/_void/image?url=%2Fa.png&amp;w=256&amp;q=75"/>',
    );
  });

  it('renders preloaded images without a collector, as in the browser', () => {
    const props: ImageProps = {
      src: '/lcp.jpg',
      alt: 'LCP',
      width: 800,
      height: 400,
      preload: true,
    };
    expect(withoutHydrationKeys(renderer.renderWithoutCollector(props))).toBe(
      withoutHydrationKeys(renderer.render([props]).html),
    );
  });
});
