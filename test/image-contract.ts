import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { styleToString } from '../packages/void/src/runtime/image/optimize/html.ts';
import type { ImageStyle } from '../packages/void/src/runtime/image/optimize/types.ts';
import { registerImageConfig, setImageRegistration } from './image-helpers.ts';

export type ImageContractProps = Record<string, unknown> & { src: unknown; alt: string };

export type ImageContractAdapter = {
  /**
   * Server-render `images` in one render root, as a page does. `html` holds
   * the `<img>` tags and `head` the `<head>` content; preload links are read
   * from both.
   */
  render(
    images: Array<ImageContractProps>,
  ): { html: string; head?: string } | Promise<{ html: string; head?: string }>;
  getImageProps(props: ImageContractProps): { props: Record<string, unknown> };
};

type Attributes = Array<[string, string]>;

function decode(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&#x27;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

/**
 * The attributes of every `<tag>` in `html`, in source order, with the
 * spelling differences of the frameworks removed: names are lowercase (React's
 * `srcSet`, `imageSrcSet`), `crossorigin=""` is `anonymous`, `class` is
 * trimmed (Solid ends a spread class with a space), and Solid's `data-hk`
 * and Svelte's inline event capture are dropped.
 */
function parseTags(html: string, tag: string): Array<Attributes> {
  const pattern = new RegExp(`<${tag}((?:\\s+[^\\s=/>]+(?:="[^"]*")?)*)\\s*/?>`, 'g');
  return [...html.matchAll(pattern)].map(([, source]) => {
    const attributes: Attributes = [];
    for (const [, rawName, raw = ''] of source.matchAll(/\s+([^\s=/>]+)(?:="([^"]*)")?/g)) {
      const name = rawName.toLowerCase();
      let value = decode(raw);
      if (name === 'data-hk' || (/^on(load|error)$/.test(name) && value === 'this.__e=event')) {
        continue;
      }
      if (name === 'crossorigin' && value === '') {
        value = 'anonymous';
      }
      attributes.push([name, name === 'class' ? value.trim() : value]);
    }
    return attributes;
  });
}

/** `getImageProps` results with HTML names and a CSS string `style`. */
function normalizeProps(props: Record<string, unknown>): Attributes {
  return Object.entries(props).map(([name, value]) => [
    name === 'className' ? 'class' : name.toLowerCase(),
    name === 'style' && typeof value === 'object'
      ? styleToString(value as ImageStyle)
      : String(value),
  ]);
}

const url = (src: string, w: number, q = 75) =>
  `/_void/image?url=${encodeURIComponent(src)}&w=${w}&q=${q}`;

function srcset(src: string, widths: Array<number>, kind: 'x' | 'w'): string {
  return widths.map((w, i) => `${url(src, w)} ${kind === 'w' ? w : i + 1}${kind}`).join(', ');
}

const ALL = [32, 48, 64, 96, 128, 256, 384, 640, 750, 828, 1080, 1200, 1920, 2048, 3840];
const from = (min: number) => ALL.filter((w) => w >= min);
const FILL_STYLE = 'position:absolute;height:100%;width:100%;left:0;top:0;right:0;bottom:0';

const IMG_ORDER = ['fetchpriority', 'loading', 'width', 'height', 'decoding', 'data-nimg'];
const IMG_ORDER_END = ['class', 'style', 'sizes', 'srcset', 'src'];

/** `next/image` markup: `alt` and other attributes first, then `Image`'s own, `src` last. */
function img(
  alt: string,
  own: Record<string, string | number | undefined>,
  passthrough: Attributes = [],
): Attributes {
  const values: Record<string, string | number | undefined> = {
    loading: 'lazy',
    decoding: 'async',
    'data-nimg': '1',
    style: 'color:transparent',
    ...own,
  };
  return [
    ['alt', alt],
    ...passthrough,
    ...[...IMG_ORDER, ...IMG_ORDER_END].flatMap((name): Attributes => {
      const value = values[name];
      return value === undefined ? [] : [[name, String(value)]];
    }),
  ];
}

const fixed = (src: string, width: number, height: number, widths: Array<number>) => ({
  width,
  height,
  srcset: srcset(src, widths, 'x'),
  src: url(src, Math.max(...widths)),
});

const BLUR_DATA_URL = 'data:image/png;base64,iVBORw0KGgo=';
const BLUR_STYLE = `color:transparent;background-size:cover;background-position:50% 50%;background-repeat:no-repeat;background-image:url("data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 400 300'%3E%3Cfilter id='b' color-interpolation-filters='sRGB'%3E%3CfeGaussianBlur stdDeviation='20'/%3E%3CfeColorMatrix values='1 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 100 -1' result='s'/%3E%3CfeFlood x='0' y='0' width='100%25' height='100%25'/%3E%3CfeComposite operator='out' in='s'/%3E%3CfeComposite in2='SourceGraphic'/%3E%3CfeGaussianBlur stdDeviation='20'/%3E%3C/filter%3E%3Cimage width='100%25' height='100%25' x='0' y='0' preserveAspectRatio='none' style='filter: url(%23b);' href='${BLUR_DATA_URL}'/%3E%3C/svg%3E")`;

const cdnLoader = ({ src, width, quality }: { src: string; width: number; quality?: number }) =>
  `https://cdn.example.com${src}?w=${width}&q=${quality ?? 'auto'}`;

const lcp = { src: '/lcp.jpg', alt: 'LCP', width: 800, height: 400, preload: true };
const lcpSrcSet = srcset('/lcp.jpg', [828, 1920], 'x');

type MarkupCase = {
  name: string;
  props: ImageContractProps;
  img: Attributes;
  preload?: Record<string, string>;
  register?: () => void;
};

const markupCases: Array<MarkupCase> = [
  {
    name: 'a fixed width with 1x and 2x candidates',
    props: { src: '/avatars/ada.png', alt: 'Ada', width: 64, height: 64 },
    img: img('Ada', fixed('/avatars/ada.png', 64, 64, [64, 128])),
  },
  {
    name: 'responsive widths from sizes',
    props: {
      src: '/hero.jpg',
      alt: 'Hero',
      width: 1200,
      height: 600,
      sizes: '(max-width: 768px) 100vw, 50vw',
    },
    img: img('Hero', {
      width: 1200,
      height: 600,
      sizes: '(max-width: 768px) 100vw, 50vw',
      srcset: srcset('/hero.jpg', from(384), 'w'),
      src: url('/hero.jpg', 3840),
    }),
  },
  {
    name: 'fill with objectFit',
    props: {
      src: '/cover.jpg',
      alt: 'Cover',
      fill: true,
      sizes: '33vw',
      style: { objectFit: 'cover' },
    },
    img: img('Cover', {
      'data-nimg': 'fill',
      style: `${FILL_STYLE};object-fit:cover;color:transparent`,
      sizes: '33vw',
      srcset: srcset('/cover.jpg', from(256), 'w'),
      src: url('/cover.jpg', 3840),
    }),
  },
  {
    name: 'a static import',
    props: { src: { src: '/assets/hero-abc.jpg', width: 1600, height: 900 }, alt: 'Hero' },
    img: img('Hero', fixed('/assets/hero-abc.jpg', 1600, 900, [1920, 3840])),
  },
  {
    name: 'unoptimized',
    props: { src: '/a.png', alt: 'A', width: 100, height: 100, unoptimized: true },
    img: img('A', { width: 100, height: 100, src: '/a.png' }),
  },
  {
    name: 'a blur placeholder',
    props: {
      src: '/photo.jpg',
      alt: 'Photo',
      width: 400,
      height: 300,
      placeholder: 'blur',
      blurDataURL: BLUR_DATA_URL,
    },
    img: img('Photo', { ...fixed('/photo.jpg', 400, 300, [640, 828]), style: BLUR_STYLE }),
  },
  {
    name: 'a loader prop',
    props: { src: '/a.png', alt: 'A', width: 100, height: 100, quality: 60, loader: cdnLoader },
    img: img('A', {
      width: 100,
      height: 100,
      srcset:
        'https://cdn.example.com/a.png?w=128&q=60 1x, https://cdn.example.com/a.png?w=256&q=60 2x',
      src: 'https://cdn.example.com/a.png?w=256&q=60',
    }),
  },
  {
    name: 'the registered sizes and loader file',
    register: () => registerImageConfig({ deviceSizes: [400, 800], imageSizes: [100] }, cdnLoader),
    props: { src: '/a.png', alt: 'A', width: 90, height: 90 },
    img: img('A', {
      width: 90,
      height: 90,
      srcset:
        'https://cdn.example.com/a.png?w=100&q=auto 1x, https://cdn.example.com/a.png?w=400&q=auto 2x',
      src: 'https://cdn.example.com/a.png?w=400&q=auto',
    }),
  },
  {
    name: 'other attributes, class and style',
    props: {
      src: '/a.png',
      alt: 'A',
      width: 100,
      height: 100,
      id: 'avatar',
      'data-testid': 'avatar',
      crossOrigin: 'anonymous',
      className: 'rounded',
      style: { borderRadius: 8, maxWidth: '100%' },
      decoding: 'sync',
      fetchPriority: 'low',
    },
    img: img(
      'A',
      {
        fetchpriority: 'low',
        decoding: 'sync',
        class: 'rounded',
        style: 'color:transparent;border-radius:8px;max-width:100%',
        ...fixed('/a.png', 100, 100, [128, 256]),
      },
      [
        ['id', 'avatar'],
        ['data-testid', 'avatar'],
        ['crossorigin', 'anonymous'],
      ],
    ),
  },
  {
    name: 'preload with fetchPriority',
    props: { ...lcp, fetchPriority: 'high' },
    img: img('LCP', {
      loading: undefined,
      fetchpriority: 'high',
      ...fixed('/lcp.jpg', 800, 400, [828, 1920]),
    }),
    // As in Next.js, `href` is omitted when the image has a `srcset`.
    preload: { rel: 'preload', as: 'image', imagesrcset: lcpSrcSet, fetchpriority: 'high' },
  },
  {
    name: 'priority on an unoptimized image with CORS attributes',
    props: {
      ...lcp,
      preload: undefined,
      priority: true,
      unoptimized: true,
      crossOrigin: 'anonymous',
      referrerPolicy: 'no-referrer',
    },
    img: img('LCP', { loading: undefined, width: 800, height: 400, src: '/lcp.jpg' }, [
      ['crossorigin', 'anonymous'],
      ['referrerpolicy', 'no-referrer'],
    ]),
    preload: {
      rel: 'preload',
      as: 'image',
      href: '/lcp.jpg',
      crossorigin: 'anonymous',
      referrerpolicy: 'no-referrer',
    },
  },
];

const getImagePropsCases: Array<[string, ImageContractProps, Attributes]> = [
  [
    'defaults',
    { src: '/a.png', alt: 'A', width: 100, height: 100 },
    img('A', fixed('/a.png', 100, 100, [128, 256])).filter(([name]) => name !== 'data-nimg'),
  ],
  [
    'fill with sizes and class',
    { src: '/a.png', alt: 'A', fill: true, sizes: '50vw', className: 'c' },
    [
      ['alt', 'A'],
      ['loading', 'lazy'],
      ['decoding', 'async'],
      ['class', 'c'],
      ['style', `${FILL_STYLE};color:transparent`],
      ['sizes', '50vw'],
      ['srcset', srcset('/a.png', from(384), 'w')],
      ['src', url('/a.png', 3840)],
    ],
  ],
  [
    'preload',
    { src: '/a.png', alt: 'A', width: 100, height: 50, preload: true, fetchPriority: 'high' },
    img('A', {
      loading: undefined,
      fetchpriority: 'high',
      ...fixed('/a.png', 100, 50, [128, 256]),
    }).filter(([name]) => name !== 'data-nimg'),
  ],
  [
    'unoptimized',
    { src: '/a.png', alt: 'A', width: 100, height: 50, unoptimized: true },
    img('A', { width: 100, height: 50, src: '/a.png' }).filter(([name]) => name !== 'data-nimg'),
  ],
];

/** The `Image` and `getImageProps` behavior every Pages adapter shares with `next/image`. */
export function defineImageContractTests(adapter: ImageContractAdapter): void {
  async function render(images: Array<ImageContractProps>) {
    const { html, head = '' } = await adapter.render(images);
    const links = parseTags(`${head}${html}`, 'link')
      .map((attributes) => Object.fromEntries(attributes))
      .filter((link) => link.rel === 'preload' && link.as === 'image');
    return { images: parseTags(html, 'img'), links };
  }

  describe('Image contract', () => {
    afterEach(() => {
      setImageRegistration(undefined);
      vi.restoreAllMocks();
    });

    it.each(markupCases)('renders $name like next/image', async (c) => {
      c.register?.();
      const { images, links } = await render([c.props]);
      expect(images).toEqual([c.img]);
      expect(links).toEqual(c.preload ? [c.preload] : []);
    });

    it('renders one preload link per image source', async () => {
      const { images, links } = await render([
        lcp,
        { ...lcp, alt: 'LCP again' },
        { ...lcp, src: '/other.jpg' },
        { ...lcp, preload: false, src: '/lazy.jpg' },
      ]);
      expect(images).toHaveLength(4);
      expect(links.map((link) => link.imagesrcset)).toEqual([
        lcpSrcSet,
        srcset('/other.jpg', [828, 1920], 'x'),
      ]);
    });

    it('throws the development errors of next/image', async () => {
      registerImageConfig({ dev: true });
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await expect(
        (async () => adapter.render([{ src: '/a.png', alt: 'A', height: 10 }]))(),
      ).rejects.toThrow('Image with src "/a.png" is missing required "width" property.');
    });

    it.each(getImagePropsCases)(
      'getImageProps returns the attributes for %s',
      (_name, props, expected) => {
        expect(normalizeProps(adapter.getImageProps(props).props)).toEqual(expected);
      },
    );
  });
}
