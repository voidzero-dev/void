import { describe, it } from 'vite-plus/test';
import { html } from '../../src/runtime/html.ts';
import {
  ImageResponse,
  OgImageResponse,
  renderImage,
  renderOgImage,
} from '../../src/runtime/image/index.ts';
import type {
  ImageRenderer,
  RenderImageOptions,
  RenderOgImageOptions,
} from '../../src/runtime/image/index.ts';

declare const paletteRenderer: ImageRenderer<'Brand', Uint8Array, { palette: Array<string> }>;
declare const optionalRenderer: ImageRenderer<'Brand', Uint8Array, { palette?: Array<string> }>;
type OpaqueFontRenderer = ImageRenderer<'Opaque Sans', { opaqueId: number }>;
declare const opaqueFontRenderer: OpaqueFontRenderer;
declare const fixedWidthRenderer: ImageRenderer<'Roboto', Uint8Array, { width: 16 }>;
declare const fixedScaleRenderer: ImageRenderer<'Roboto', Uint8Array, { scale: 2 }>;

describe('custom image renderer settings', () => {
  it('requires the settings a renderer declares as required', () => {
    const input = html`<div>Hello</div>`;
    const size = { width: 32, height: 32 };

    // @ts-expect-error The renderer requires a palette.
    void renderImage(input, { ...size, renderer: paletteRenderer });
    // @ts-expect-error The renderer requires a palette.
    void renderOgImage(input, { renderer: paletteRenderer });
    // @ts-expect-error The renderer requires a palette.
    new ImageResponse(input, { ...size, renderer: paletteRenderer });
    // @ts-expect-error The renderer requires a palette.
    new OgImageResponse(input, { renderer: paletteRenderer });
    // @ts-expect-error The renderer requires a palette.
    void renderImage(input, { ...size, renderer: [paletteRenderer, {}] });
    // @ts-expect-error The palette must be a list of colors.
    void renderImage(input, { ...size, renderer: [paletteRenderer, { palette: 42 }] });

    void renderImage(input, { ...size, renderer: [paletteRenderer, { palette: ['#f00'] }] });
    new OgImageResponse(input, { renderer: [paletteRenderer, { palette: ['#f00'] }] });
    void renderImage(input, { ...size, renderer: optionalRenderer });
    new OgImageResponse(input, { renderer: optionalRenderer });
  });

  it('preserves the required fields of each renderer option variant', () => {
    type Options = { mode: 'custom'; palette: Array<string> } | { mode: 'preset'; theme: string };
    const renderer: ImageRenderer<'Brand', Uint8Array, Options> = async () => new Uint8Array();
    const input = html`<div>Hello</div>`;
    void renderOgImage(input, { renderer: [renderer, { mode: 'custom', palette: ['red'] }] });
    void renderOgImage(input, { renderer: [renderer, { mode: 'preset', theme: 'dark' }] });
    const draw = (options: Options) => {
      void renderOgImage(input, { renderer: [renderer, options] });
      void renderOgImage(input, { renderer: [renderer, options], scale: 2 });
    };
    draw({ mode: 'preset', theme: 'dark' });
    // @ts-expect-error Custom mode requires the palette.
    void renderOgImage(input, { renderer: [renderer, { mode: 'custom' }] });
    // @ts-expect-error The palette belongs to custom mode.
    void renderOgImage(input, { renderer: [renderer, { mode: 'preset', palette: ['red'] }] });
  });

  it('ties custom font data to passing that renderer', () => {
    const input = html`<div>Hello</div>`;
    const fonts = [{ name: 'Brand' as const, data: { opaqueId: 1 } }];

    // @ts-expect-error Without a renderer, Browser Run renders and needs bytes or a URL.
    const options: RenderImageOptions<OpaqueFontRenderer, 'Brand'> = {
      width: 32,
      height: 32,
      fonts,
    };
    void renderImage<OpaqueFontRenderer, 'Brand'>(input, options);
    // @ts-expect-error Without a renderer, Browser Run renders and needs bytes or a URL.
    void renderOgImage<OpaqueFontRenderer, 'Brand'>(input, { fonts });

    void renderImage(input, { width: 32, height: 32, renderer: opaqueFontRenderer, fonts });
  });

  it('accepts scale across all image APIs, with and without a third-party renderer', () => {
    const input = html`<div>Hello</div>`;
    const size = { width: 320, height: 64 };
    const dynamicScale: number = 2;

    void renderImage(input, { ...size, scale: 1 });
    void renderImage(input, { ...size, scale: 1.5 });
    void renderImage(input, { ...size, scale: 2 });
    void renderImage(input, { ...size, scale: 3 });
    void renderImage(input, { ...size, scale: 4 });
    void renderImage(input, { ...size, scale: 2.5 });
    void renderImage(input, { ...size, scale: dynamicScale });
    void renderOgImage(input, { scale: 2 });
    void renderOgImage(input, { scale: dynamicScale });
    new ImageResponse(input, { ...size, scale: 2 });
    new ImageResponse(input, { ...size, scale: dynamicScale });
    new OgImageResponse(input, { scale: 2 });
    new OgImageResponse(input, { scale: dynamicScale });

    void renderImage(input, { ...size, scale: 2, renderer: optionalRenderer });
    void renderOgImage(input, { scale: 2, renderer: [paletteRenderer, { palette: ['#f00'] }] });
    new ImageResponse(input, { ...size, scale: 2, renderer: optionalRenderer });
    new OgImageResponse(input, { scale: 2, renderer: optionalRenderer });

    // @ts-expect-error `scale` must be a number.
    void renderImage(input, { ...size, scale: '2' });
    // @ts-expect-error `scale` must be a number.
    void renderOgImage(input, { scale: '2' });
    // @ts-expect-error `scale` must be a number.
    new ImageResponse(input, { ...size, scale: '2' });
    // @ts-expect-error `scale` must be a number.
    new OgImageResponse(input, { scale: '2' });
  });

  it('rejects renderer settings that shared settings would override', () => {
    const input = html`<div>Hello</div>`;

    void renderImage(input, {
      width: 100,
      height: 1,
      // @ts-expect-error `width` is a shared setting; the outer value would replace this one.
      renderer: [fixedWidthRenderer, { width: 16 }],
    });
    void renderImage(input, { width: 16, height: 1, renderer: fixedWidthRenderer });
  });

  it('preserves a custom renderer’s required scale and its supported values', () => {
    const input = html`<div>Hello</div>`;
    const size = { width: 16, height: 1 };
    const draw = <R extends typeof fixedScaleRenderer>(options: RenderOgImageOptions<R>) =>
      renderOgImage(input, options);
    void renderImage(input, { ...size, renderer: [fixedScaleRenderer, { scale: 2 }] });
    void draw({ renderer: fixedScaleRenderer, scale: 2 });
    new ImageResponse(input, { ...size, renderer: fixedScaleRenderer, scale: 2 });
    // @ts-expect-error The renderer requires scale.
    void renderOgImage(input, { renderer: fixedScaleRenderer });
    // @ts-expect-error The renderer accepts only 2.
    new OgImageResponse(input, { renderer: fixedScaleRenderer, scale: 7 });
    // @ts-expect-error An outer scale cannot override the tuple's scale.
    void renderImage(input, { ...size, renderer: [fixedScaleRenderer, { scale: 2 }], scale: 7 });

    const fitRenderer: ImageRenderer<'Brand', Uint8Array, { scale: 'fit' }> = async (
      _input,
      { scale },
    ) => new TextEncoder().encode(scale.toUpperCase());
    void renderOgImage(input, { renderer: [fitRenderer, { scale: 'fit' }] });
  });
});
