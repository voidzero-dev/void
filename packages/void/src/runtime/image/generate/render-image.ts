import type { BrowserRunFontData } from './browser-run/fonts.ts';
import { prepareImageInput } from './input.ts';
import type {
  AnyImageRenderer,
  DefaultImageRenderer,
  ImageFont,
  ImageInput,
  RenderImageOptions,
  RendererRenderSettings,
  RendererSelection,
} from './types.ts';

/** Renders Hono JSX or an escaped HTML template to PNG bytes. */
export async function renderImage<
  Renderer extends AnyImageRenderer = DefaultImageRenderer,
  FontFamily extends string = never,
>(
  element: ImageInput,
  options: RenderImageOptions<Renderer, FontFamily>,
): Promise<Uint8Array<ArrayBuffer>> {
  // A renderer can fail before it reads the input.
  const input = prepareImageInput(element);
  const { renderer: selection, ...renderOptions } = options;
  if (!selection) {
    const { browserRunRenderer } = await import('./browser-run/index.ts');
    return browserRunRenderer(input, {
      ...renderOptions,
      fonts: renderOptions.fonts as Array<ImageFont<string, BrowserRunFontData>> | undefined,
    });
  }
  const [renderer, rendererOptions] =
    typeof selection === 'function' ? ([selection, undefined] as const) : selection;
  if (rendererOptions && renderOptions.scale === undefined) {
    delete renderOptions.scale;
  }
  // The callable signature sees the renderer-specific options flattened alongside
  // the shared options, whether they were supplied in a tuple or omitted.
  // oxlint-disable-next-line quality/no-chained-type-assertions -- A renderer is generic over its font family; this call passes concrete settings.
  const invoke = renderer as unknown as (
    input: ImageInput,
    settings: typeof renderOptions,
  ) => Promise<Uint8Array<ArrayBuffer>>;
  return invoke(input, Object.assign({}, rendererOptions, renderOptions));
}

/** Open Graph rendering options, with default dimensions of 1200 × 630. */
export type RenderOgImageOptions<
  Renderer extends AnyImageRenderer = DefaultImageRenderer,
  FontFamily extends string = never,
> = Omit<RendererRenderSettings<Renderer, FontFamily>, 'width' | 'height'> & {
  /** Layout width in CSS pixels (PNG width is multiplied by `scale`). Defaults to 1200. */
  width?: number | undefined;
  /** Layout height in CSS pixels (PNG height is multiplied by `scale`). Defaults to 630. */
  height?: number | undefined;
} & RendererSelection<Renderer>;

/** Renders PNG bytes at 1200 × 630 by default, or with custom dimensions. */
export async function renderOgImage<
  Renderer extends AnyImageRenderer = DefaultImageRenderer,
  FontFamily extends string = never,
>(
  element: ImageInput,
  options: RenderOgImageOptions<Renderer, FontFamily> = {} as RenderOgImageOptions<
    Renderer,
    FontFamily
  >,
): Promise<Uint8Array<ArrayBuffer>> {
  return renderImage(element, resolveOgImageOptions(options));
}

/** Shared by the byte API and lazy response wrapper. */
export function resolveOgImageOptions<Renderer extends AnyImageRenderer, FontFamily extends string>(
  options: RenderOgImageOptions<Renderer, FontFamily>,
): RenderImageOptions<Renderer, FontFamily> {
  return {
    ...options,
    width: options.width ?? 1200,
    height: options.height ?? 630,
  };
}
