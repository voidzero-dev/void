import type { JSXNode } from 'hono/jsx';
import type { HtmlEscapedString } from '../../html.ts';
import type { browserRunRenderer } from './browser-run/index.ts';

/** Encoded font-file bytes. */
export type ImageFontBytes = ArrayBuffer | Uint8Array;

/** A remote font file. */
export interface ImageFontUrl {
  url: string;
}

/** A named font face with a source supported by the selected renderer. */
export interface ImageFont<FontFamily extends string, RendererFontData> {
  name: FontFamily;
  /**
   * The weight the font draws, from 1 to 1000. Leave it out for a variable
   * font, so each element's `fontWeight` sets the weight; with it, the font
   * draws only this weight.
   */
  weight?: number | undefined;
  style?: 'normal' | 'italic' | undefined;
  /**
   * Accepted for compatibility. Set the render's `lang` or the root element's
   * `lang` attribute to choose how Chinese characters are drawn.
   */
  lang?: string | undefined;
  data: RendererFontData;
}

/** Hono JSX or an escaped HTML template from `void/html`. */
export type ImageInput = JSXNode | HtmlEscapedString | Promise<HtmlEscapedString>;

// The constraint accepts renderer callables without widening their settings.
export type AnyImageRenderer = ImageRenderer<never, never, never>;
export type DefaultImageRenderer = typeof browserRunRenderer;

type RendererSettings<Renderer extends AnyImageRenderer> =
  Renderer extends ImageRenderer<infer DefaultFontFamily, infer FontData, never>
    ? { defaultFontFamily: DefaultFontFamily; fontData: FontData }
    : never;

type SharedSettingKey = keyof ImageRenderSettings<string, string, unknown>;

interface ImageScale {
  /** Device pixel ratio for the PNG. Defaults to 1 with Browser Run. */
  scale?: 1 | 1.5 | 2 | 3 | 4 | (number & {}) | undefined;
}

/**
 * Selects a renderer, optionally with its own options. A renderer with required
 * options must be passed in a tuple; renderer options cannot repeat shared
 * settings such as `width`, which would replace them.
 */
type ImageRendererOption<Renderer, Options> =
  | (Record<never, never> extends Options ? Renderer : never)
  | [Renderer, NoInfer<Options> & { [Key in SharedSettingKey]?: never }];

/** The renderer's own options, read from its signature without the shared settings. */
type RendererOptions<Renderer extends AnyImageRenderer> = Renderer extends (
  element: ImageInput,
  options: infer Options,
) => unknown
  ? Options extends unknown
    ? Omit<Options, SharedSettingKey>
    : never
  : never;

type IsDefaultRenderer<Renderer extends AnyImageRenderer> = [Renderer] extends [
  DefaultImageRenderer,
]
  ? [DefaultImageRenderer] extends [Renderer]
    ? true
    : false
  : false;

type ScaleOf<Options> = Pick<Options, Extract<'scale', keyof Options>>;

// Preserve unions of renderer settings that accept the same outer scale.
type OptionsForScale<Options, Scale> = Options extends unknown
  ? Scale extends ScaleOf<Options>
    ? Omit<Options, 'scale'> & { scale?: undefined }
    : never
  : never;

type CustomRendererSelection<Renderer, Options, Variant = Options> =
  | { renderer: ImageRendererOption<Renderer, Options>; scale?: undefined }
  | (Variant extends unknown
      ? ImageScale &
          ScaleOf<Variant> & {
            renderer: ImageRendererOption<Renderer, OptionsForScale<Options, ScaleOf<Variant>>>;
          }
      : never);

/** Only the default renderer may be omitted; other renderers type fonts differently. */
export type RendererSelection<Renderer extends AnyImageRenderer> =
  IsDefaultRenderer<Renderer> extends true
    ? | ({ renderer?: Renderer | undefined } & ImageScale)
      | CustomRendererSelection<Renderer, RendererOptions<Renderer>>
    : CustomRendererSelection<Renderer, RendererOptions<Renderer>>;

/** The shared settings typed for a renderer's fonts. */
export type RendererRenderSettings<
  Renderer extends AnyImageRenderer,
  FontFamily extends string,
> = ImageRenderSettings<
  RendererSettings<Renderer>['defaultFontFamily'],
  FontFamily,
  RendererSettings<Renderer>['fontData']
>;

/** Rendering options, without HTTP response options. */
export type RenderImageOptions<
  Renderer extends AnyImageRenderer = DefaultImageRenderer,
  FontFamily extends string = never,
> = RendererRenderSettings<Renderer, FontFamily> & RendererSelection<Renderer>;

interface ImageRenderSettings<
  RendererDefaultFontFamily extends string,
  FontFamily extends string,
  RendererFontData,
> {
  /** Layout width in CSS pixels (PNG width is multiplied by `scale`). */
  width: number;
  /** Layout height in CSS pixels (PNG height is multiplied by `scale`). */
  height: number;
  /** Language of the text, such as `ja` or `zh-TW`. */
  lang?: string | undefined;
  /** Draws a border around every box. */
  debug?: boolean | undefined;
  /** Default font family or ordered fallback stack. */
  font?:
    | NoInfer<
        RendererDefaultFontFamily | FontFamily | Array<RendererDefaultFontFamily | FontFamily>
      >
    | undefined;
  /** Custom font faces. Browser Run requires a name with an HTTPS file URL or bytes. */
  fonts?: Array<ImageFont<FontFamily, RendererFontData>> | undefined;
}

/**
 * Takes the original image input and returns encoded PNG bytes sized to
 * `Math.round(width × scale)` by `Math.round(height × scale)` pixels
 * (`scale` defaults to `1`).
 */
export type ImageRenderer<
  RendererDefaultFontFamily extends string,
  RendererFontData,
  RendererOptions = undefined,
> = <FontFamily extends string>(
  element: ImageInput,
  options: ImageRenderSettings<RendererDefaultFontFamily, FontFamily, RendererFontData> &
    (RendererOptions extends Record<never, never>
      ? 'scale' extends keyof RendererOptions
        ? RendererOptions
        : RendererOptions & ImageScale
      : ImageScale),
) => Promise<Uint8Array<ArrayBuffer>>;
