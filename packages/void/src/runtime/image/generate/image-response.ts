import { AsyncLocalStorage } from 'node:async_hooks';
import { prepareImageInput } from './input.ts';
import { renderImage, resolveOgImageOptions } from './render-image.ts';
import type { RenderOgImageOptions } from './render-image.ts';
import type {
  AnyImageRenderer,
  DefaultImageRenderer,
  ImageInput,
  RenderImageOptions,
} from './types.ts';

/** Image rendering options combined with the response status and headers. */
export type ImageResponseOptions<
  Renderer extends AnyImageRenderer = DefaultImageRenderer,
  FontFamily extends string = never,
> = ResponseInit & RenderImageOptions<Renderer, FontFamily>;

/**
 * A PNG response rendered when its body is read. Use `renderImage` to await
 * completion and handle rendering errors before creating an HTTP response.
 * Does not choose a cache policy.
 */
export class ImageResponse<
  Renderer extends AnyImageRenderer = DefaultImageRenderer,
  FontFamily extends string = never,
> extends Response {
  constructor(element: ImageInput, options: ImageResponseOptions<Renderer, FontFamily>) {
    const { status, statusText, headers: responseHeaders, ...rest } = options;
    const imageOptions = rest as RenderImageOptions<Renderer, FontFamily>;

    const headers = new Headers(responseHeaders);
    if (!headers.has('content-type')) {
      headers.set('content-type', 'image/png');
    }

    // The input's async work is already running even while rendering stays lazy.
    const input = prepareImageInput(element);

    // The body is read after the handler returns. Rendering in the constructor's
    // async context keeps the request's env, user and database for components.
    const inRequestScope = AsyncLocalStorage.snapshot();
    super(
      lazyImageBody(() => inRequestScope(() => renderImage(input, imageOptions))),
      { status, statusText, headers },
    );
  }
}

function lazyImageBody(render: () => Promise<Uint8Array>): ReadableStream<Uint8Array> {
  let started = false;
  let cancelled = false;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (started || cancelled) {
          return;
        }
        started = true;
        try {
          const image = await render();
          if (cancelled) {
            return;
          }
          controller.enqueue(image);
          controller.close();
        } catch (error) {
          if (cancelled) {
            return;
          }
          console.error('void/image: failed to render the image.', error);
          controller.error(error);
        }
      },
      cancel() {
        cancelled = true;
      },
    },
    // The default queues a chunk before any read, starting rendering eagerly.
    { highWaterMark: 0 },
  );
}

/** Open Graph rendering options combined with the response status and headers. */
export type OgImageResponseOptions<
  Renderer extends AnyImageRenderer = DefaultImageRenderer,
  FontFamily extends string = never,
> = RenderOgImageOptions<Renderer, FontFamily> & ResponseInit;

/** A lazy PNG response: 1200 × 630 by default, with a 24-hour public cache default outside dev. */
export class OgImageResponse<
  Renderer extends AnyImageRenderer = DefaultImageRenderer,
  FontFamily extends string = never,
> extends ImageResponse<Renderer, FontFamily> {
  constructor(
    element: ImageInput,
    options: OgImageResponseOptions<Renderer, FontFamily> = {} as OgImageResponseOptions<
      Renderer,
      FontFamily
    >,
  ) {
    const { status, statusText, headers, ...rest } = options;
    const imageOptions = rest as RenderOgImageOptions<Renderer, FontFamily>;
    const responseHeaders = new Headers(headers);
    const dev = (import.meta as ImportMeta & { env?: { DEV: boolean } }).env?.DEV;
    if (!dev && !responseHeaders.has('cache-control')) {
      responseHeaders.set('cache-control', 'public, max-age=86400');
    }
    super(element, {
      ...resolveOgImageOptions(imageOptions),
      status,
      statusText,
      headers: responseHeaders,
    });
  }
}
