import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { setImageRegistration } from '../../../../test/image-helpers.ts';
import { resolveImageConfig, toClientImageConfig } from '../../src/image-config.ts';
import {
  IMAGE_DOCS_URL,
  cloudflareLoader,
  defaultLoader,
  getDefaultImageLoader,
  getImageConfig,
  getImageProps,
  getImageUrl,
  getImgProps,
  resolveImageProps,
} from '../../src/runtime/image/optimize/index.ts';
import type {
  ImageConfig,
  ImageConfigRegistration,
  ImageLoader,
  ImageLoaderWithConfig,
  ImageMeta,
  ImageRenderState,
} from '../../src/runtime/image/optimize/index.ts';

// Expected values follow next@16.4.2's `getImgProps` with `path: '/_void/image'`.

const DEVICE = [640, 750, 828, 1080, 1200, 1920, 2048, 3840];
const ALL = [32, 48, 64, 96, 128, 256, 384, ...DEVICE];
const from = (min: number) => ALL.filter((w) => w >= min);

const url = (src: string, w: number, q = 75) =>
  `/_void/image?url=${encodeURIComponent(src)}&w=${w}&q=${q}`;

/** A `srcSet` of the default loader: `x` candidates are 1x, 2x; `w` candidates name their width. */
function srcset(src: string, widths: Array<number>, kind: 'x' | 'w', q = 75): string {
  return widths.map((w, i) => `${url(src, w, q)} ${kind === 'w' ? w : i + 1}${kind}`).join(', ');
}

function fixed(src: string, width: number, height: number, widths: Array<number>, q = 75) {
  return {
    width,
    height,
    srcSet: srcset(src, widths, 'x', q),
    src: url(src, Math.max(...widths), q),
  };
}

function responsive(src: string, widths: Array<number>, sizes = '100vw') {
  return { sizes, srcSet: srcset(src, widths, 'w'), src: url(src, Math.max(...widths)) };
}

const FILL = {
  position: 'absolute',
  height: '100%',
  width: '100%',
  left: 0,
  top: 0,
  right: 0,
  bottom: 0,
  objectFit: undefined,
  objectPosition: undefined,
  color: 'transparent',
};

function blurSvg(href: string, viewBox?: string, preserveAspectRatio = 'none'): string {
  return `url("data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' ${viewBox ? `viewBox='${viewBox}'` : ''}%3E%3Cfilter id='b' color-interpolation-filters='sRGB'%3E%3CfeGaussianBlur stdDeviation='20'/%3E%3CfeColorMatrix values='1 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 100 -1' result='s'/%3E%3CfeFlood x='0' y='0' width='100%25' height='100%25'/%3E%3CfeComposite operator='out' in='s'/%3E%3CfeComposite in2='SourceGraphic'/%3E%3CfeGaussianBlur stdDeviation='20'/%3E%3C/filter%3E%3Cimage width='100%25' height='100%25' x='0' y='0' preserveAspectRatio='${preserveAspectRatio}' style='filter: url(%23b);' href='${href}'/%3E%3C/svg%3E")`;
}

function placeholder(backgroundImage: string, backgroundSize = 'cover', position = '50% 50%') {
  return {
    backgroundSize,
    backgroundPosition: position,
    backgroundRepeat: 'no-repeat',
    backgroundImage,
  };
}

const BLUR = 'data:image/png;base64,YY';
const STATIC_BLUR = { blurDataURL: 'data:image/jpeg;base64,/9j/2w', blurWidth: 8, blurHeight: 6 };

const queryLoader: ImageLoader = ({ src, width, quality }) => `${src}?w=${width}&q=${quality}`;
const cdnLoader: ImageLoader = ({ src, width, quality }) =>
  `https://cdn.example.com${src}?width=${width}&quality=${quality || 75}`;

type Options = {
  config?: ImageConfig;
  consumer?: 'client' | 'server';
  dev?: boolean;
  state?: ImageRenderState;
  /** `null`: an `image.loaderFile` without a default export. */
  defaultLoader?: ImageLoaderWithConfig | null;
};

type Props = Record<string, unknown> & { src: unknown; alt?: string };

function run(props: Props, options: Options = {}) {
  const imgConf = toClientImageConfig(
    resolveImageConfig(options.config, { root: import.meta.dirname, dev: options.dev ?? false }),
    options.consumer ?? 'server',
  );
  const loader =
    options.defaultLoader === null ? undefined : (options.defaultLoader ?? defaultLoader);
  return getImgProps({ alt: 'A', ...props } as Parameters<typeof getImgProps>[0], {
    defaultLoader: loader,
    imgConf,
    ...options.state,
  });
}

/** The props that differ from a default lazy `<img>`; `meta` holds the render metadata that differs. */
type Expected = Record<string, unknown> & { meta?: Partial<ImageMeta> };

function expected({ meta, ...props }: Expected) {
  return {
    props: {
      alt: 'A',
      loading: 'lazy',
      fetchPriority: undefined,
      width: undefined,
      height: undefined,
      decoding: 'async',
      className: undefined,
      style: { color: 'transparent' },
      sizes: undefined,
      srcSet: undefined,
      src: '',
      ...props,
    },
    meta: { unoptimized: false, preload: false, placeholder: 'empty', fill: false, ...meta },
  };
}

const original = (src: string, props: Record<string, unknown> = {}): Expected => ({
  width: 10,
  height: 10,
  src,
  ...props,
  meta: { unoptimized: true },
});

const a10 = { src: '/a.png', width: 10, height: 10 };
const a100 = { src: '/a.png', width: 100, height: 50 };
const fixedA10 = fixed('/a.png', 10, 10, [32]);
const fixedA100 = fixed('/a.png', 100, 50, [128, 256]);
const filled = (style: Record<string, unknown> = {}) => ({ style: { ...FILL, ...style } });
const blurred = (style: Record<string, unknown>) => ({
  ...fixedA100,
  style: { color: 'transparent', ...style },
  meta: { placeholder: 'blur' as const },
});

const rows: Array<[string, Props, Expected, Options?]> = [
  // Fixed widths: the sizes at or above 1x and 2x.
  ['fixed width', { ...a100 }, fixedA100],
  [
    'numeric strings',
    { src: '/a.png', width: '500', height: 300 },
    fixed('/a.png', 500, 300, [640, 1080]),
  ],
  [
    '2x above the largest size',
    { src: '/a.png', width: 3000, height: 50 },
    fixed('/a.png', 3000, 50, [3840]),
  ],
  [
    'invalid width string',
    { src: '/a.png', width: '100px', height: 50 },
    fixed('/a.png', Number.NaN, 50, [3840]),
  ],
  // Responsive widths from `sizes`: every size at or above the smallest vw share of the smallest device.
  [
    'sizes with vw',
    { ...a10, sizes: '(max-width: 768px) 100vw, 50vw' },
    { width: 10, height: 10, ...responsive('/a.png', from(384), '(max-width: 768px) 100vw, 50vw') },
  ],
  [
    'sizes with several vw',
    { ...a10, sizes: '(min-width: 1200px) 10vw, 25vw' },
    { width: 10, height: 10, ...responsive('/a.png', from(64), '(min-width: 1200px) 10vw, 25vw') },
  ],
  [
    'sizes without vw',
    { ...a10, sizes: '200px' },
    { width: 10, height: 10, ...responsive('/a.png', ALL, '200px') },
  ],
  [
    'sizes above 100vw',
    { ...a10, sizes: '199vw' },
    { width: 10, height: 10, ...responsive('/a.png', [1920, 2048, 3840], '199vw') },
  ],
  [
    'fill',
    { src: '/a.png', fill: true },
    { ...filled(), ...responsive('/a.png', DEVICE), meta: { fill: true } },
  ],
  [
    'fill with sizes, className and objectFit',
    {
      src: 'https://example.com/a.png',
      fill: true,
      sizes: '50vw',
      className: 'c',
      style: { objectFit: 'cover' },
    },
    {
      className: 'c',
      ...filled({ objectFit: 'cover' }),
      ...responsive('https://example.com/a.png', from(384), '50vw'),
      meta: { fill: true },
    },
  ],
  [
    'custom sizes with a fixed width',
    { src: '/a.png', width: 300, height: 10 },
    fixed('/a.png', 300, 10, [400, 800]),
    { config: { deviceSizes: [1600, 400, 800], imageSizes: [100, 16] } },
  ],
  // Preloading and loading attributes.
  [
    'preload',
    { ...a10, preload: true },
    { ...fixedA10, loading: undefined, meta: { preload: true } },
  ],
  [
    'preload with fetchPriority',
    { ...a10, preload: true, fetchPriority: 'high' },
    { ...fixedA10, loading: undefined, fetchPriority: 'high', meta: { preload: true } },
  ],
  ['loading eager', { ...a10, loading: 'eager' }, { ...fixedA10, loading: 'eager' }],
  // Sources served as they are.
  [
    'unoptimized prop drops sizes',
    { ...a10, unoptimized: true, sizes: '50vw' },
    original('/a.png'),
  ],
  ['unoptimized config', a10, original('/a.png'), { config: { unoptimized: true } }],
  ['svg', { ...a10, src: '/logo.svg?v=2' }, original('/logo.svg?v=2')],
  [
    'svg with dangerouslyAllowSvg',
    { ...a10, src: '/logo.svg' },
    fixed('/logo.svg', 10, 10, [32]),
    { config: { dangerouslyAllowSvg: true } },
  ],
  [
    'data: src, never lazy',
    { ...a10, src: 'data:image/png;base64,AA' },
    original('data:image/png;base64,AA', { loading: undefined }),
  ],
  ['overrideSrc', { ...a100, overrideSrc: '/seo.png' }, { ...fixedA100, src: '/seo.png' }],
  // Loaders. A loader other than the built-in ones gets the quality as given.
  [
    'loader prop',
    { ...a100, quality: 80, loader: queryLoader },
    {
      width: 100,
      height: 50,
      srcSet: '/a.png?w=128&q=80 1x, /a.png?w=256&q=80 2x',
      src: '/a.png?w=256&q=80',
    },
  ],
  [
    'loader prop optimizes svg',
    { ...a10, src: '/a.svg', loader: queryLoader },
    { width: 10, height: 10, srcSet: '/a.svg?w=32&q=undefined 1x', src: '/a.svg?w=32&q=undefined' },
  ],
  [
    'loader prop with loader: "custom"',
    { ...a10, loader: queryLoader },
    { width: 10, height: 10, srcSet: '/a.png?w=32&q=undefined 1x', src: '/a.png?w=32&q=undefined' },
    { config: { loader: 'custom' } },
  ],
  [
    'loader prop with unoptimized',
    { ...a10, unoptimized: true, loader: queryLoader },
    original('/a.png'),
  ],
  [
    'loaderFile export',
    { ...a10, quality: 60 },
    {
      width: 10,
      height: 10,
      srcSet: 'https://cdn.example.com/a.png?width=32&quality=60 1x',
      src: 'https://cdn.example.com/a.png?width=32&quality=60',
    },
    { defaultLoader: cdnLoader },
  ],
  [
    'cloudflare loader',
    a10,
    {
      width: 10,
      height: 10,
      srcSet: '/cdn-cgi/image/width=32,quality=75,format=auto/a.png 1x',
      src: '/cdn-cgi/image/width=32,quality=75,format=auto/a.png',
    },
    { config: { loader: 'cloudflare' }, defaultLoader: cloudflareLoader },
  ],
  [
    'absolute path',
    a10,
    {
      width: 10,
      height: 10,
      srcSet: 'https://img.example.com/i?url=%2Fa.png&w=32&q=75 1x',
      src: 'https://img.example.com/i?url=%2Fa.png&w=32&q=75',
    },
    { config: { path: 'https://img.example.com/i' } },
  ],
  // The default loader rounds quality to the closest of `qualities`, ties to the lower.
  [
    'quality rounded to qualities',
    { ...a100, quality: 83 },
    fixed('/a.png', 100, 50, [128, 256], 90),
    { config: { qualities: [90, 50, 75] } },
  ],
  [
    'quality tie',
    { ...a100, quality: 70 },
    fixed('/a.png', 100, 50, [128, 256], 60),
    { config: { qualities: [80, 60] } },
  ],
  // Placeholders.
  [
    'blur',
    { ...a100, placeholder: 'blur', blurDataURL: BLUR },
    blurred(placeholder(blurSvg(BLUR, '0 0 100 50'))),
  ],
  [
    'blur with objectFit contain',
    { ...a100, placeholder: 'blur', blurDataURL: BLUR, style: { objectFit: 'contain' } },
    blurred({ objectFit: 'contain', ...placeholder(blurSvg(BLUR, '0 0 100 50'), 'contain') }),
  ],
  [
    'blur with objectFit none and objectPosition',
    {
      ...a100,
      placeholder: 'blur',
      blurDataURL: BLUR,
      style: { objectFit: 'none', objectPosition: 'left top' },
    },
    blurred({
      objectFit: 'none',
      objectPosition: 'left top',
      ...placeholder(blurSvg(BLUR, '0 0 100 50'), 'cover', 'left top'),
    }),
  ],
  [
    'blur on fill',
    {
      src: '/a.png',
      fill: true,
      placeholder: 'blur',
      blurDataURL: BLUR,
      style: { objectFit: 'contain' },
    },
    {
      ...filled({
        objectFit: 'contain',
        ...placeholder(blurSvg(BLUR, undefined, 'xMidYMid'), 'contain'),
      }),
      ...responsive('/a.png', DEVICE),
      meta: { placeholder: 'blur', fill: true },
    },
  ],
  [
    'data URL placeholder',
    { ...a100, placeholder: 'data:image/png;base64,ZZ' },
    {
      ...blurred(placeholder('url("data:image/png;base64,ZZ")')),
      meta: { placeholder: 'data:image/png;base64,ZZ' },
    },
  ],
  [
    'blur after loading and an error',
    { ...a100, placeholder: 'blur', blurDataURL: BLUR },
    { ...blurred({}), style: {} },
    { state: { blurComplete: true, showAltText: true } },
  ],
  // Static imports.
  [
    'static import with blur',
    {
      src: { src: '/assets/hero.jpg', width: 800, height: 600, ...STATIC_BLUR },
      placeholder: 'blur',
    },
    {
      ...fixed('/assets/hero.jpg', 800, 600, [828, 1920]),
      style: {
        color: 'transparent',
        ...placeholder(blurSvg(STATIC_BLUR.blurDataURL, '0 0 320 240')),
      },
      meta: { placeholder: 'blur' },
    },
  ],
  [
    'static require with width only',
    { src: { default: { src: '/s.png', width: 800, height: 600 } }, width: 400 },
    fixed('/s.png', 400, 300, [640, 828]),
  ],
  [
    'static import with height only',
    { src: { src: '/s.png', width: 800, height: 600 }, height: 300 },
    fixed('/s.png', 400, 300, [640, 828]),
  ],
  // Other props.
  [
    'style merging',
    { ...a10, style: { borderRadius: 8, color: 'red' } },
    { ...fixedA10, style: { color: 'red', borderRadius: 8 } },
  ],
  [
    'passthrough attributes',
    {
      id: 'hero',
      ...a10,
      crossOrigin: '',
      srcSet: '/a 1x',
      onLoad: () => {},
      onLoadingComplete: () => {},
    },
    { id: 'hero', crossOrigin: '', ...fixedA10 },
  ],
  [
    'local query string in a production client',
    { ...a10, src: '/a.png?v=1' },
    fixed('/a.png?v=1', 10, 10, [32]),
    { consumer: 'client' },
  ],
  [
    'local query string allowed by localPatterns',
    { ...a10, src: '/a.png?v=1' },
    fixed('/a.png?v=1', 10, 10, [32]),
    { config: { localPatterns: [{ pathname: '/a.png', search: '?v=1' }] } },
  ],
  // next/legacy/image props.
  [
    'legacy layout fill',
    { src: '/a.png', layout: 'fill', objectFit: 'cover', objectPosition: 'center' },
    {
      ...filled({ objectFit: 'cover', objectPosition: 'center' }),
      ...responsive('/a.png', DEVICE),
      meta: { fill: true },
    },
  ],
  [
    'legacy layout responsive',
    { ...a100, layout: 'responsive' },
    {
      width: 100,
      height: 50,
      style: { color: 'transparent', width: '100%', height: 'auto' },
      ...responsive('/a.png', DEVICE),
    },
  ],
  [
    'legacy layout intrinsic',
    { ...a100, layout: 'intrinsic', style: { color: 'blue' } },
    { ...fixedA100, style: { color: 'blue', maxWidth: '100%', height: 'auto' } },
  ],
];

describe('getImgProps', () => {
  it.each(rows)('%s', (_name, props, result, options) => {
    expect(run(props, options)).toStrictEqual(expected(result));
  });

  it('keeps the attribute order of next/image, src last', () => {
    const { props, meta } = run({ ...a10, 'data-x': '1' });
    expect(Object.keys(props)).toEqual([
      'alt',
      'data-x',
      'loading',
      'fetchPriority',
      'width',
      'height',
      'decoding',
      'className',
      'style',
      'sizes',
      'srcSet',
      'src',
    ]);
    expect(Object.keys(meta)).toEqual(['unoptimized', 'preload', 'placeholder', 'fill']);
  });
});

const dev = (props: Record<string, unknown>): Props => ({
  src: '/dev/a.png',
  width: 10,
  height: 10,
  ...props,
});

const errors: Array<[string, Props, string, Options?]> = [
  [
    'a loaderFile without a default export',
    a10,
    `image.loaderFile detected but the file is missing default export.\nRead more: ${IMAGE_DOCS_URL}`,
    { defaultLoader: null },
  ],
  [
    'loader: "custom" without a loader prop',
    a10,
    `Image with src "/a.png" is missing "loader" prop.\nRead more: ${IMAGE_DOCS_URL}`,
    { config: { loader: 'custom' } },
  ],
  [
    'a local query string on the server',
    { ...a10, src: '/a.png?v=1' },
    'is using a query string which is not configured in image.localPatterns',
  ],
  [
    'a static import without dimensions',
    { src: { src: '/s.png' } },
    'It must include height and width. Received {"src":"/s.png"}',
  ],
  [
    'a static require without src',
    { src: { default: { width: 1, height: 1 } } },
    'It must include src.',
  ],
];

const devErrors: Array<[string, Props, string, ImageConfig?]> = [
  [
    'missing width',
    dev({ width: undefined }),
    'Image with src "/dev/a.png" is missing required "width" property.',
  ],
  [
    'invalid height',
    dev({ height: 'auto' }),
    'has invalid "height" property. Expected a numeric value in pixels but received "auto"',
  ],
  [
    'fill with width',
    dev({ fill: true, height: undefined }),
    'has both "width" and "fill" properties',
  ],
  [
    'fill with style.position',
    dev({ fill: true, width: undefined, height: undefined, style: { position: 'relative' } }),
    'has both "fill" and "style.position" properties',
  ],
  [
    'fill with style.height',
    dev({ fill: true, width: undefined, height: undefined, style: { height: '50%' } }),
    'has both "fill" and "style.height" properties',
  ],
  [
    'a leading space',
    dev({ src: ' /dev/a.png' }),
    'cannot start with a space or control character',
  ],
  ['a trailing space', dev({ src: '/dev/a.png ' }), 'cannot end with a space or control character'],
  [
    'invalid loading',
    dev({ loading: 'auto' }),
    'Provided "auto" should be one of lazy,eager,undefined.',
  ],
  [
    'priority with loading lazy',
    dev({ priority: true, loading: 'lazy' }),
    `has both "priority" and "loading='lazy'" properties`,
  ],
  [
    'preload with loading lazy',
    dev({ preload: true, loading: 'lazy' }),
    `has both "preload" and "loading='lazy'" properties`,
  ],
  [
    'preload with priority',
    dev({ preload: true, priority: true }),
    'Only "preload" should be used.',
  ],
  [
    'an invalid placeholder',
    dev({ placeholder: 'shimmer' }),
    'has invalid "placeholder" property "shimmer"',
  ],
  [
    'blur without blurDataURL',
    dev({ placeholder: 'blur' }),
    `has "placeholder='blur'" property but is missing the "blurDataURL" property`,
  ],
  [
    'a protocol-relative src',
    dev({ src: '//example.com/a.png' }),
    'protocol-relative URL (//) must be changed to an absolute URL',
  ],
  ['a relative src', dev({ src: 'dev/a.png' }), 'must start with a leading slash "/"'],
  [
    'a src outside localPatterns',
    dev({}),
    'does not match `image.localPatterns` configured in your `void.config.ts`',
    { localPatterns: [{ pathname: '/allowed/**', search: '' }] },
  ],
  [
    'a host outside remotePatterns',
    dev({ src: 'https://evil.example.org/a.png' }),
    'hostname "evil.example.org" is not configured under image in your `void.config.ts`',
    { remotePatterns: [{ protocol: 'https', hostname: 'example.com' }] },
  ],
];

// `warnOnce` logs a message once per process, so each case has its own `src`.
const warnings: Array<[string, Props, Array<string>, ImageConfig?]> = [
  [
    'a placeholder on a small image',
    dev({ src: '/dev/small.png', placeholder: 'data:image/png;base64,AA' }),
    ['is smaller than 40x40'],
  ],
  [
    'a quality outside qualities',
    dev({ src: '/dev/quality.png', quality: 100 }),
    [
      'is using quality "100" which is not configured in image.qualities [50, 75, 90]. Please update your config to [100, 50, 75, 90].',
    ],
    { qualities: [50, 75, 90] },
  ],
  [
    'a loader that ignores width',
    dev({ src: '/dev/loader.png', loader: ({ src }: { src: string }) => src }),
    ['has a "loader" property that does not implement width'],
  ],
  [
    'onLoadingComplete',
    dev({ src: '/dev/olc.png', onLoadingComplete: () => {} }),
    ['is using deprecated "onLoadingComplete" property'],
  ],
  ['ref', dev({ src: '/dev/ref.png', ref: null }), ['is using unsupported "ref" property']],
  [
    'legacy props',
    dev({ src: '/dev/legacy.png', layout: 'responsive', objectFit: 'cover', lazyRoot: 'root' }),
    ['legacy prop "layout"', 'legacy prop "objectFit"', 'legacy prop "lazyRoot"'],
  ],
  [
    'nothing on a valid image',
    dev({ src: '/allowed/ok.png', sizes: '50vw' }),
    [],
    { localPatterns: [{ pathname: '/allowed/**', search: '' }] },
  ],
];

describe('getImgProps checks', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(errors)('throws for %s', (_name, props, message, options) => {
    expect(() => run(props, options)).toThrow(message);
  });

  it.each(devErrors)('throws in development for %s', (_name, props, message, config) => {
    expect(() => run(props, { dev: true, config })).toThrow(message);
  });

  it.each(warnings)('warns in development for %s', (_name, props, messages, config) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    run(props, { dev: true, config });
    expect(warn.mock.calls.map((call: Array<unknown>) => call[0])).toEqual(
      messages.map((message): unknown => expect.stringContaining(message)),
    );
  });
});

describe('registry-aware entry points', () => {
  afterEach(() => {
    setImageRegistration(undefined);
  });

  const register = (
    images?: ImageConfig,
    options: { dev?: boolean; target?: string; output?: 'static' } = {},
  ) =>
    toClientImageConfig(
      resolveImageConfig(images, { root: '/', dev: false, ...options }),
      'server',
    );

  it('falls back to Next.js defaults without patterns when nothing is registered', () => {
    expect(getImageConfig()).toEqual({
      deviceSizes: DEVICE,
      imageSizes: [32, 48, 64, 96, 128, 256, 384],
      allSizes: ALL,
      qualities: [75],
      path: '/_void/image',
      loader: 'default',
      dangerouslyAllowSvg: false,
      unoptimized: false,
      dev: false,
    });
    // Without patterns the query-string check does not apply (Next.js client behavior).
    expect(getImageProps({ src: '/a.png?v=1', alt: '', width: 10, height: 10 }).props.src).toBe(
      url('/a.png?v=1', 32),
    );
  });

  it('getImageProps deletes undefined keys and reads the registered config', () => {
    setImageRegistration({ config: register({ qualities: [40, 90], path: '/img' }) });
    const { props } = getImageProps({ src: '/a.png', alt: 'A', width: 64, height: 64 });
    expect(props).toStrictEqual({
      alt: 'A',
      loading: 'lazy',
      width: 64,
      height: 64,
      decoding: 'async',
      style: { color: 'transparent' },
      srcSet: '/img?url=%2Fa.png&w=64&q=90 1x, /img?url=%2Fa.png&w=128&q=90 2x',
      src: '/img?url=%2Fa.png&w=128&q=90',
    });
  });

  it('getImageProps sees patterns only in development, as Next.js inlines them', () => {
    const query = { src: '/a.png?v=1', alt: '', width: 10, height: 10 };
    setImageRegistration({ config: register() });
    expect(getImageProps(query).props.src).toBe(url('/a.png?v=1', 32));
    // `Image` reads the full server config, as Next.js's image config context does.
    expect(() => resolveImageProps(query)).toThrow('is using a query string');
    setImageRegistration({ config: register(undefined, { dev: true }) });
    expect(() => getImageProps(query)).toThrow('is using a query string');
  });

  it('uses the registered loaderFile export as the default loader', () => {
    const loader: ImageLoader = ({ src, width }) => `https://cdn.example.com${src}?w=${width}`;
    setImageRegistration({ config: register(), loader });
    expect(getDefaultImageLoader()).toBe(loader);
    const { props } = resolveImageProps({ src: '/a.png', alt: '', width: 10, height: 10 });
    expect(props.src).toBe('https://cdn.example.com/a.png?w=32');
  });

  it('reports a loaderFile without a default export instead of falling back', () => {
    const props = { src: '/a.png', alt: '', width: 10, height: 10 };
    setImageRegistration({ config: register(), loader: undefined, hasLoaderFile: true });
    expect(getDefaultImageLoader()).toBeUndefined();
    expect(() => getImageProps(props)).toThrow('missing default export');
    expect(() => resolveImageProps(props)).toThrow('missing default export');
    // A default export that isn't a function fails like Next.js, not with /_void/image URLs.
    setImageRegistration({ config: register(), loader: {} as ImageLoader, hasLoaderFile: true });
    expect(() => getImageProps(props)).toThrow(TypeError);
  });

  it('picks the Cloudflare loader for loader: "cloudflare"', () => {
    setImageRegistration({ config: register({ loader: 'cloudflare' }) });
    expect(getDefaultImageLoader()).toBe(cloudflareLoader);
    // Built-in loaders keep Next.js's SVG rule.
    expect(resolveImageProps({ src: '/a.svg', alt: '', width: 10, height: 10 }).props.src).toBe(
      '/a.svg',
    );
    expect(getDefaultImageLoader({ ...getImageConfig(), loader: 'default' })).toBe(defaultLoader);
  });

  it.each([
    ['a node target', { target: 'node' }],
    ['static output', { output: 'static' as const }],
  ])('keeps loader props on %s, which has no optimizer', (_name, options) => {
    setImageRegistration({
      config: toClientImageConfig(
        resolveImageConfig(undefined, { root: '/', dev: false, ...options }),
        'client',
      ),
    });
    const props = { src: '/a.png', alt: '', width: 100, height: 100 };
    const withLoader = resolveImageProps({ ...props, loader: cdnLoader });
    expect(withLoader.props.src).toBe('https://cdn.example.com/a.png?width=256&quality=75');
    expect(withLoader.meta.unoptimized).toBe(false);

    // Without a loader prop there is no endpoint to send the image to.
    const plain = resolveImageProps(props);
    expect(plain.props).toMatchObject({ src: '/a.png', srcSet: undefined });
    expect(plain.meta.unoptimized).toBe(true);
  });

  it('resolveImageProps applies component state', () => {
    const blurred = {
      src: '/a.png',
      alt: '',
      width: 100,
      height: 50,
      placeholder: 'blur' as const,
      blurDataURL: BLUR,
    };
    expect(resolveImageProps(blurred).props.style).toHaveProperty('backgroundImage');
    expect(
      resolveImageProps(blurred, { blurComplete: true, showAltText: true }).props.style,
    ).toEqual({});
  });
});

describe('getImageUrl', () => {
  afterEach(() => {
    setImageRegistration(undefined);
  });

  const register = (
    images?: ImageConfig,
    options: { dev?: boolean; target?: string } = {},
    registration: Partial<ImageConfigRegistration> = {},
  ) =>
    setImageRegistration({
      config: toClientImageConfig(
        resolveImageConfig(images, { root: '/', dev: false, ...options }),
        'server',
      ),
      ...registration,
    });

  it('returns the endpoint URL for exactly the requested width', () => {
    expect(getImageUrl({ src: '/photos/lake.jpg', width: 1200 })).toBe(
      url('/photos/lake.jpg', 1200),
    );
    // getImageProps treats the same width as a display width and adds a 2x candidate.
    expect(
      getImageProps({ src: '/photos/lake.jpg', alt: '', width: 1200, height: 630 }).props.src,
    ).toBe(url('/photos/lake.jpg', 3840));
  });

  it('resolves the URL against base', () => {
    const expectedUrl = `https://app.test${url('/photos/lake.jpg', 1200)}`;
    const options = { src: '/photos/lake.jpg', width: 1200 };
    expect(getImageUrl({ ...options, base: 'https://app.test/og/lake?x=1' })).toBe(expectedUrl);
    expect(getImageUrl({ ...options, base: new URL('https://app.test/og/lake') })).toBe(
      expectedUrl,
    );
  });

  it('reads the registered sizes, qualities and path', () => {
    register({ imageSizes: [100], qualities: [40, 90], path: '/img' });
    expect(getImageUrl({ src: '/a.png', width: 100 })).toBe('/img?url=%2Fa.png&w=100&q=90');
    expect(getImageUrl({ src: '/a.png', width: 100, quality: 50 })).toBe(
      '/img?url=%2Fa.png&w=100&q=40',
    );
  });

  it('accepts an imported image and a remote source', () => {
    register({ remotePatterns: [new URL('https://images.example.com/**')] });
    const imported = { src: '/assets/hero-abc.jpg', width: 4000, height: 3000 };
    expect(getImageUrl({ src: imported, width: 640 })).toBe(url('/assets/hero-abc.jpg', 640));
    expect(getImageUrl({ src: { default: imported }, width: 640 })).toBe(
      url('/assets/hero-abc.jpg', 640),
    );
    expect(getImageUrl({ src: 'https://images.example.com/a.jpg', width: 640 })).toBe(
      url('https://images.example.com/a.jpg', 640),
    );
  });

  it('rejects a width the endpoint would refuse', () => {
    expect(() => getImageUrl({ src: '/a.png', width: 1000 })).toThrow(
      `getImageUrl with src "/a.png" has "width" 1000, which is not one of image.deviceSizes or image.imageSizes (${ALL.join(', ')}). Use one of these widths, or add 1000 to image.imageSizes.`,
    );
    for (const width of [0, -64, 64.5, Number.NaN, '64' as unknown as number]) {
      expect(() => getImageUrl({ src: '/a.png', width })).toThrow(
        'has invalid "width" property. Expected a positive integer',
      );
    }
    expect(() => getImageUrl({ src: '', width: 64 })).toThrow('missing required "src" property');
  });

  it('applies the local query-string check in builds and in development', () => {
    for (const dev of [false, true]) {
      register(undefined, { dev });
      expect(() => getImageUrl({ src: '/a.png?v=1', width: 64 })).toThrow(
        'is using a query string',
      );
    }
    register({ localPatterns: [{ pathname: '/a.png' }] });
    expect(getImageUrl({ src: '/a.png?v=1', width: 64 })).toBe(url('/a.png?v=1', 64));
  });

  it('returns the original source where Image renders it unoptimized', () => {
    const base = 'https://app.test/og/lake';
    expect(getImageUrl({ src: '/logo.svg', width: 64 })).toBe('/logo.svg');
    expect(getImageUrl({ src: 'data:image/png;base64,AAAA', width: 64, base })).toBe(
      'data:image/png;base64,AAAA',
    );
    register({ unoptimized: true });
    expect(getImageUrl({ src: '/a.png', width: 64, base })).toBe('https://app.test/a.png');
    // No optimizer on a Node target or a Void platform.
    register(undefined, { target: 'node' });
    expect(getImageUrl({ src: '/a.png', width: 64, base })).toBe('https://app.test/a.png');
    register({ dangerouslyAllowSvg: true });
    expect(getImageUrl({ src: '/logo.svg', width: 64 })).toBe(url('/logo.svg', 64));
  });

  it('uses the loader file with any width and without the internal config', () => {
    const loader = vi.fn<ImageLoader>(
      ({ src, width, quality }) =>
        `https://cdn.example.com${src}?w=${width}&q=${quality ?? 'auto'}`,
    );
    register(undefined, { target: 'node' }, { loader, hasLoaderFile: true });
    expect(getImageUrl({ src: '/a.png', width: 1000, base: 'https://app.test/' })).toBe(
      'https://cdn.example.com/a.png?w=1000&q=auto',
    );
    expect(loader).toHaveBeenCalledWith({ src: '/a.png', width: 1000, quality: undefined });
    expect(getImageUrl({ src: '/logo.svg', width: 64, quality: 90 })).toBe(
      'https://cdn.example.com/logo.svg?w=64&q=90',
    );
  });

  it('uses Cloudflare zone transformations with any width', () => {
    register({ loader: 'cloudflare' });
    expect(getImageUrl({ src: '/a.png', width: 1000, base: 'https://app.test/og/lake' })).toBe(
      'https://app.test/cdn-cgi/image/width=1000,quality=75,format=auto/a.png',
    );
  });

  it('reports a loader it cannot call', () => {
    register(undefined, {}, { loader: undefined, hasLoaderFile: true });
    expect(() => getImageUrl({ src: '/a.png', width: 64 })).toThrow('missing default export.');
    register({ loader: 'custom' });
    expect(() => getImageUrl({ src: '/a.png', width: 64 })).toThrow(
      'getImageUrl with src "/a.png" has no loader: image.loader is "custom" and image.loaderFile is not set.',
    );
  });
});
