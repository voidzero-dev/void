import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import type { Component } from 'svelte';
import { render } from 'svelte/server';
import { build } from 'vite';
import type { Rolldown } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { defineImageContractTests } from '../../../../test/image-contract.ts';
import { islandsPlugin } from '../../src/plugin-islands.ts';
import { createImageLoadEvent, getImageProps, parseStyle } from '../../src/runtime/image.ts';
import type { ImageProps } from '../../src/runtime/image.ts';

const PACKAGE_DIR = join(import.meta.dirname, '../..');
const TMP = packageFixturePath(import.meta.dirname, '__tmp_image__');
const RUNTIME = join(PACKAGE_DIR, 'src/runtime');
const IMAGE_SOURCE = join(RUNTIME, 'Image.svelte');

/** `Image`s in one render root with its preload context, as `App.svelte` provides it. */
const IMAGE_LIST = `<script>
  import { setContext } from "svelte";
  import Image from ${JSON.stringify(IMAGE_SOURCE)};
  import { IMAGE_PRELOADS_KEY } from ${JSON.stringify(join(RUNTIME, 'image-preloads.ts'))};
  let { images } = $props();
  setContext(IMAGE_PRELOADS_KEY, new Map());
</script>
{#each images as props}<Image {...props} />{/each}
`;

/** The same preloaded image three times (once with `priority`), another image, and two islands. */
const PRELOAD_PAGE = `<script>
  import Image from ${JSON.stringify(IMAGE_SOURCE)};
  import Island from "./island-wrapper.svelte";
</script>
<Image src="/logo.png" alt="" width={64} height={64} preload />
<Image src="/logo.png" alt="" width={64} height={64} preload />
<Image src="/logo.png" alt="" width={64} height={64} priority />
<Image src="/hero.png" alt="" width={64} height={64} preload />
<Island />
<Island />
`;

const ISLAND_IMAGES = `<script>
  import Image from ${JSON.stringify(IMAGE_SOURCE)};
</script>
<Image src="/logo.png" alt="" width={64} height={64} preload />
<Image src="/logo.png" alt="" width={64} height={64} preload />
`;

let Image: Component<ImageProps>;
let ImageList: Component<{ images: Array<Record<string, unknown>> }>;
let App: Component<Record<string, unknown>>;
let PreloadPage: Component;

/** The island wrapper `plugin-islands` generates for `islandFile`. */
function islandWrapper(islandFile: string): string {
  const plugin = islandsPlugin(join(TMP, 'pages'))[0];
  const load = plugin.load as { handler: (id: string) => string };
  return load.handler(
    `/@void-island-wrap/Island.svelte?src=${encodeURIComponent(islandFile)}&island=Island&hydrate=load`,
  );
}

beforeAll(async () => {
  mkdirSync(TMP, { recursive: true });
  const islandFile = join(TMP, 'IslandImages.svelte');
  writeFileSync(islandFile, ISLAND_IMAGES);
  writeFileSync(join(TMP, 'island-wrapper.svelte'), islandWrapper(islandFile));
  writeFileSync(join(TMP, 'PreloadPage.svelte'), PRELOAD_PAGE);
  writeFileSync(join(TMP, 'ImageList.svelte'), IMAGE_LIST);

  // The unit project has no Svelte plugin: compile the shipped components for
  // the server with Vite, keeping `svelte` and `void` external so the render
  // below shares their instances (and the image config registry).
  const output = (await build({
    root: PACKAGE_DIR,
    configFile: false,
    logLevel: 'silent',
    plugins: [svelte()],
    build: {
      ssr: true,
      write: false,
      rollupOptions: {
        input: {
          Image: IMAGE_SOURCE,
          ImageList: join(TMP, 'ImageList.svelte'),
          App: join(RUNTIME, 'App.svelte'),
          PreloadPage: join(TMP, 'PreloadPage.svelte'),
        },
        external: [/^svelte($|\/)/, /^void($|\/)/],
      },
    },
  })) as Rolldown.RolldownOutput;
  const out = join(TMP, 'out');
  const entries: Record<string, string> = {};
  for (const item of output.output) {
    if (item.type === 'chunk') {
      const file = join(out, item.fileName);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, item.code);
      if (item.isEntry) {
        entries[item.name] = pathToFileURL(file).href;
      }
    }
  }
  const load = async <T>(name: string) => ((await import(entries[name])) as { default: T }).default;
  Image = await load('Image');
  ImageList = await load('ImageList');
  App = await load('App');
  PreloadPage = await load('PreloadPage');
}, 60_000);

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

defineImageContractTests({
  render(images) {
    const { body, head } = render(ImageList, { props: { images } });
    return { html: body, head };
  },
  getImageProps: (props) => getImageProps(props as ImageProps),
});

describe('Image server rendering', () => {
  it('takes Svelte attribute names and a style string', () => {
    const { body, head } = render(Image, {
      props: {
        src: '/a.png',
        alt: 'A',
        fill: true,
        preload: true,
        class: ['cover', { hidden: false }],
        fetchpriority: 'high',
        placeholder: 'data:image/png;base64,AA',
        style: 'object-fit: contain; object-position: top',
      },
    });
    // Only the <img> and Svelte's hydration comments: no text nodes around it.
    expect(body.replaceAll(/<!--.*?-->/g, '')).toMatch(/^<img [^<]*\/>$/);
    expect(body).toContain(
      ' fetchpriority="high" decoding="async" data-nimg="fill" class="cover" style="position:absolute;height:100%;width:100%;left:0;top:0;right:0;bottom:0;object-fit:contain;object-position:top;color:transparent;background-size:contain;background-position:top;',
    );
    expect(head).toContain(' imagesizes="100vw" fetchpriority="high"/>');
  });

  it('emits one preload link per image in a page, and per island', () => {
    const { body, head } = render(App, {
      props: {
        page: PreloadPage,
        layouts: [],
        pageProps: {},
        shared: {},
        params: {},
        router: null,
        stores: null,
      },
    });
    expect(body.match(/<img /g)).toHaveLength(8);
    const links = [...head.matchAll(/imagesrcset="([^"]*)"/g)].map(([, srcset]) => srcset);
    const logo =
      '/_void/image?url=%2Flogo.png&amp;w=64&amp;q=75 1x, /_void/image?url=%2Flogo.png&amp;w=128&amp;q=75 2x';
    const hero =
      '/_void/image?url=%2Fhero.png&amp;w=64&amp;q=75 1x, /_void/image?url=%2Fhero.png&amp;w=128&amp;q=75 2x';
    // Islands hydrate on their own, so each keeps its own links.
    expect(links).toEqual([logo, hero, logo, logo]);
  });
});

describe('getImageProps', () => {
  it('keeps symbol-keyed props such as Svelte attachments', () => {
    const attachment = Symbol('attachment');
    const attach = () => {};
    const { props } = getImageProps({
      src: '/a.png',
      alt: 'A',
      width: 100,
      height: 50,
      [attachment]: attach,
    });
    expect((props as Record<symbol, unknown>)[attachment]).toBe(attach);
  });

  it('keeps event handlers other than onload, as next/image keeps onError', () => {
    const onerror = () => {};
    const { props } = getImageProps({
      src: '/a.png',
      alt: 'A',
      width: 100,
      height: 50,
      onload: () => {},
      onerror,
    });
    expect(props.onerror).toBe(onerror);
    expect('onload' in props).toBe(false);
  });
});

describe('parseStyle', () => {
  it('converts declarations to style object keys', () => {
    expect(
      parseStyle(
        'object-fit: cover; Object-Position: 10% 20%;-webkit-line-clamp:2;-ms-transform: none; --gap: 4px;;',
      ),
    ).toEqual({
      objectFit: 'cover',
      objectPosition: '10% 20%',
      WebkitLineClamp: '2',
      msTransform: 'none',
      '--gap': '4px',
    });
  });

  it('keeps semicolons and colons inside url() and strings', () => {
    expect(
      parseStyle(
        `background-image: url("data:image/png;base64,AA"); content: 'a;b'; mask: url(data:image/svg+xml;utf8,x)`,
      ),
    ).toEqual({
      backgroundImage: 'url("data:image/png;base64,AA")',
      content: "'a;b'",
      mask: 'url(data:image/svg+xml;utf8,x)',
    });
  });

  it('ignores declarations without a name or value', () => {
    expect(parseStyle(': red; color:; color: red !important')).toEqual({
      color: 'red !important',
    });
  });
});

describe('createImageLoadEvent', () => {
  it('creates a load event targeting the image', () => {
    const img = {} as HTMLImageElement;
    const event = createImageLoadEvent(img);
    expect(event.type).toBe('load');
    expect(event.target).toBe(img);
    expect(event.currentTarget).toBe(img);
  });
});
