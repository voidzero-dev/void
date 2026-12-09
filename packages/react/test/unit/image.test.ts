import { createElement, createRef, Fragment } from 'react';
import type { ReactElement, RefAttributes, SyntheticEvent } from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { defineImageContractTests } from '../../../../test/image-contract.ts';
import {
  fakeImageElement,
  flushImageLoading,
  registerImageConfig,
  setImageRegistration,
} from '../../../../test/image-helpers.ts';
import packageJson from '../../package.json' with { type: 'json' };
// oxlint-disable-next-line import/no-namespace -- The test asserts the full export list of the module.
import * as imageModule from '../../src/image.ts';
import { getImageProps, Image } from '../../src/runtime/image.tsx';
import type { ImageProps } from '../../src/runtime/image.tsx';
// oxlint-disable-next-line import/no-namespace -- The test asserts the full export list of the module.
import * as runtime from '../../src/runtime/index.ts';
import { renderReactPage } from '../../src/runtime/pages-server.ts';

defineImageContractTests({
  render: (images) => ({
    html: renderToString(
      createElement(
        Fragment,
        null,
        ...images.map((props) => createElement(Image, props as ImageProps)),
      ),
    ),
  }),
  getImageProps: (props) => getImageProps(props as ImageProps),
});

afterEach(() => {
  setImageRegistration(undefined);
  vi.restoreAllMocks();
});

const lcp: ImageProps = { src: '/lcp.jpg', alt: 'LCP', width: 800, height: 400, preload: true };

type ImgElementProps = {
  onLoad: (event: { currentTarget: unknown }) => void;
  onError: (event: unknown) => void;
  ref: (element: unknown) => void;
};

/**
 * The `<img>` element `Image` renders, with its React event handlers and ref,
 * and spies for the component's `blurComplete` / `showAltText` setters.
 * Renders on the server, since this package's unit tests have no DOM.
 */
function renderImgElement(props: ImageProps & RefAttributes<HTMLImageElement | null>) {
  let fragment: ReactElement<{ children: Array<ReactElement> }> | undefined;
  renderToStaticMarkup(
    createElement(function ImageProbe() {
      fragment = Image(props) as ReactElement<{ children: Array<ReactElement> }>;
      return null;
    }),
  );
  const imageElement = fragment!.props.children[0] as ReactElement<Record<string, unknown>>;
  const setBlurComplete = vi.fn();
  const setShowAltText = vi.fn();
  let img: ReactElement<ImgElementProps> | undefined;
  renderToStaticMarkup(
    createElement(function ImageElementProbe() {
      const render = imageElement.type as (props: Record<string, unknown>) => ReactElement;
      img = render({
        ...imageElement.props,
        setBlurComplete,
        setShowAltText,
      }) as ReactElement<ImgElementProps>;
      return null;
    }),
  );
  return { img: img!, setBlurComplete, setShowAltText };
}

describe('Image', () => {
  it('matches the markup of next/image 16.4.2, preload link first', () => {
    const srcSet =
      '/_void/image?url=%2Flcp.jpg&amp;w=828&amp;q=75 1x, /_void/image?url=%2Flcp.jpg&amp;w=1920&amp;q=75 2x';
    expect(renderToString(createElement('main', null, createElement(Image, lcp)))).toBe(
      `<link rel="preload" as="image" imageSrcSet="${srcSet}"/><main><img alt="LCP" width="800" height="400" decoding="async" data-nimg="1" style="color:transparent" srcSet="${srcSet}" src="/_void/image?url=%2Flcp.jpg&amp;w=1920&amp;q=75"/></main>`,
    );
  });

  it('puts one preload link at the top of the app root', async () => {
    function Page() {
      return createElement(
        'main',
        null,
        createElement(Image, lcp),
        createElement(Image, { ...lcp, alt: 'LCP again' }),
        createElement(Image, { src: '/below.jpg', alt: 'Below', width: 800, height: 400 }),
      );
    }
    const stream = await renderReactPage({
      pageObj: { component: 'page', props: {}, url: '/', params: {}, shared: {}, errors: null },
      assetTags: { css: '', preloads: '', body: '' },
      components: { page: async () => ({ default: Page }) },
      layoutTree: {},
    });
    const html = await new Response(stream).text();
    const app = html.slice(html.indexOf('<div id="app">'));

    expect(app.startsWith('<div id="app"><link rel="preload" as="image" imageSrcSet="')).toBe(true);
    expect(html.match(/<link rel="preload" as="image"/g)).toHaveLength(1);
    expect(app).toContain('<img alt="Below" loading="lazy"');
  });

  it('getImageProps does not preload', () => {
    const markup = renderToString(
      createElement(function Page() {
        getImageProps(lcp);
        return null;
      }),
    );
    expect(markup).toBe('');
  });

  it('keeps ref out of the shared props, so development reports no unsupported ref', () => {
    registerImageConfig({ dev: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const markup = renderToStaticMarkup(
      createElement(Image, { ...lcp, preload: false, ref: createRef<HTMLImageElement>() }),
    );
    expect(markup).not.toContain(' ref=');
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('merges the forwarded ref with its own and runs ref cleanups', () => {
    const element = fakeImageElement();
    const objectRef = createRef<HTMLImageElement>();
    const withObject = renderImgElement({ ...lcp, ref: objectRef }).img;
    withObject.props.ref(element);
    expect(objectRef.current).toBe(element);
    withObject.props.ref(null);
    expect(objectRef.current).toBeNull();

    const cleanup = vi.fn();
    const callback = vi.fn(() => cleanup);
    const withCallback = renderImgElement({ ...lcp, ref: callback }).img;
    withCallback.props.ref(element);
    expect(callback).toHaveBeenCalledExactlyOnceWith(element);
    withCallback.props.ref(null);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(callback).toHaveBeenCalledOnce();
  });

  it('calls onLoad with a synthetic load event and onLoadingComplete once per src, then ends the blur', async () => {
    const onLoad = vi.fn<(event: SyntheticEvent<HTMLImageElement>) => void>();
    const onLoadingComplete = vi.fn();
    const { img, setBlurComplete } = renderImgElement({
      src: '/a.png',
      alt: 'A',
      width: 10,
      height: 10,
      placeholder: 'blur',
      blurDataURL: 'data:image/png;base64,iVBORw0KGgo=',
      onLoad,
      onLoadingComplete,
    });
    const element = fakeImageElement();

    img.props.onLoad({ currentTarget: element });
    img.props.onLoad({ currentTarget: element });
    await flushImageLoading();

    expect(setBlurComplete).toHaveBeenCalledExactlyOnceWith(true);
    expect(onLoad).toHaveBeenCalledOnce();
    const event = onLoad.mock.calls[0][0];
    expect(event.target).toBe(element);
    expect(event.currentTarget).toBe(element);
    expect(event.nativeEvent.type).toBe('load');
    event.preventDefault();
    expect(event.isDefaultPrevented()).toBe(true);
    expect(onLoadingComplete).toHaveBeenCalledExactlyOnceWith(element);
    expect(onLoad.mock.invocationCallOrder[0]).toBeLessThan(
      onLoadingComplete.mock.invocationCallOrder[0],
    );
  });

  it('shows the alt text, ends a placeholder and calls onError when loading fails', () => {
    const onError = vi.fn();
    const placeholder = 'data:image/png;base64,iVBORw0KGgo=';
    const props = { src: '/missing.png', alt: 'Missing', width: 100, height: 100, onError };
    const withPlaceholder = renderImgElement({ ...props, placeholder });
    const event = { currentTarget: fakeImageElement() };
    withPlaceholder.img.props.onError(event);
    expect(withPlaceholder.setShowAltText).toHaveBeenCalledExactlyOnceWith(true);
    expect(withPlaceholder.setBlurComplete).toHaveBeenCalledExactlyOnceWith(true);
    expect(onError).toHaveBeenCalledExactlyOnceWith(event);

    const empty = renderImgElement(props);
    empty.img.props.onError(event);
    expect(empty.setShowAltText).toHaveBeenCalledExactlyOnceWith(true);
    expect(empty.setBlurComplete).not.toHaveBeenCalled();
  });
});

describe('@void/react/image', () => {
  it('has the next/image module shape', () => {
    expect(Object.keys(imageModule).sort()).toEqual(['Image', 'default', 'getImageProps']);
    expect(imageModule.default).toBe(Image);
    expect(imageModule.Image).toBe(Image);
    expect(imageModule.getImageProps).toBe(getImageProps);
  });

  it('is exported from @void/react and the ./image subpath', () => {
    expect(runtime.Image).toBe(Image);
    expect(runtime.getImageProps).toBe(getImageProps);
    expect(packageJson.exports['./image']).toEqual({
      types: './dist/image.d.mts',
      import: './dist/image.mjs',
    });
  });
});
