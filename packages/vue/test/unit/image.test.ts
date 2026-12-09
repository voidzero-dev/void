import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ImagePreloadCollector } from 'void/image';
import { createRenderer, createSSRApp, h, nextTick } from 'vue';
import type { VNodeChild } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { defineImageContractTests } from '../../../../test/image-contract.ts';
import {
  flushImageLoading,
  registerImageConfig,
  setImageRegistration,
} from '../../../../test/image-helpers.ts';
import { Image, getImageProps } from '../../src/runtime/image.ts';
import type { ImageProps } from '../../src/runtime/image.ts';

type Props = Record<string, unknown>;

async function renderSsr(render: () => VNodeChild): Promise<{ html: string; head: string }> {
  const context: Record<string, unknown> = {};
  const html = await renderToString(createSSRApp({ render }), context);
  const collector = context.__voidImagePreloads as ImagePreloadCollector | undefined;
  return { html, head: collector?.render() ?? '' };
}

defineImageContractTests({
  render: (images) => renderSsr(() => images.map((props) => h(Image, props))),
  getImageProps: (props) => getImageProps(props as ImageProps),
});

afterEach(() => {
  setImageRegistration(undefined);
  vi.restoreAllMocks();
});

const avatar = { src: '/a.png', alt: 'A', width: 100, height: 100 };
const avatarSrcSet =
  'srcset="/_void/image?url=%2Fa.png&amp;w=128&amp;q=75 1x, /_void/image?url=%2Fa.png&amp;w=256&amp;q=75 2x" src="/_void/image?url=%2Fa.png&amp;w=256&amp;q=75"';

describe('Image with Vue attribute forms', () => {
  it('takes class and style in any Vue form', async () => {
    const expected = `<img alt="A" loading="lazy" width="100" height="100" decoding="async" data-nimg="1" class="rounded shadow" style="color:transparent;border-radius:8px;max-width:100%;height:auto" ${avatarSrcSet}>`;
    const forms: Array<Props> = [
      {
        class: ['rounded', { shadow: true, hidden: false }],
        style: 'border-radius: 8px; max-width: 100%; height: auto',
      },
      {
        class: 'rounded shadow',
        style: [{ borderRadius: '8px' }, 'max-width: 100%', { height: 'auto' }],
      },
      { className: 'rounded shadow', style: { borderRadius: 8, maxWidth: '100%', height: 'auto' } },
    ];
    for (const form of forms) {
      expect((await renderSsr(() => h(Image, { ...avatar, ...form }))).html).toBe(expected);
    }
  });

  it('reads object-fit from a style string for fill and the blur placeholder', async () => {
    const { html } = await renderSsr(() =>
      h(Image, {
        src: '/a.png',
        alt: 'A',
        fill: true,
        placeholder: 'data:image/png;base64,AA',
        style: 'object-fit: contain',
      }),
    );
    expect(html).toContain(
      'style="position:absolute;height:100%;width:100%;left:0;top:0;right:0;bottom:0;object-fit:contain;color:transparent;background-size:contain;',
    );
  });

  it('accepts HTML attribute names and the boolean shorthand', async () => {
    const { html, head } = await renderSsr(() =>
      h(Image, {
        ...avatar,
        preload: '',
        fetchpriority: 'high',
        crossorigin: 'anonymous',
        referrerpolicy: 'no-referrer',
      }),
    );
    expect(html).toBe(
      `<img alt="A" crossorigin="anonymous" referrerpolicy="no-referrer" fetchpriority="high" width="100" height="100" decoding="async" data-nimg="1" style="color:transparent" ${avatarSrcSet}>`,
    );
    expect(head).toBe(
      '<link rel="preload" as="image" imagesrcset="/_void/image?url=%2Fa.png&amp;w=128&amp;q=75 1x, /_void/image?url=%2Fa.png&amp;w=256&amp;q=75 2x" crossorigin="anonymous" referrerpolicy="no-referrer" fetchpriority="high">',
    );
  });

  it('ignores a user srcset and data-nimg, as next/image does', async () => {
    const { html } = await renderSsr(() =>
      h(Image, { ...avatar, srcset: '/user.png 1x', 'data-nimg': 'x' }),
    );
    expect(html).toBe(
      `<img alt="A" loading="lazy" width="100" height="100" decoding="async" data-nimg="1" style="color:transparent" ${avatarSrcSet}>`,
    );
  });

  it('takes blurDataURL as blur-data-url or blurDataUrl, the names templates produce', async () => {
    const blurDataURL = 'data:image/png;base64,YY';
    const props = { ...avatar, placeholder: 'blur' };
    const expected = await renderSsr(() => h(Image, { ...props, blurDataURL }));
    expect(expected.html).toContain('background-image:url(');
    // Development checks see the value instead of reporting it missing.
    registerImageConfig({ dev: true });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const name of ['blur-data-url', 'blurDataUrl']) {
      expect((await renderSsr(() => h(Image, { ...props, [name]: blurDataURL }))).html).toBe(
        expected.html,
      );
      expect(getImageProps({ ...props, [name]: blurDataURL } as ImageProps)).toEqual(
        getImageProps({ ...props, blurDataURL } as ImageProps),
      );
    }
  });

  it('accepts class objects in getImageProps', () => {
    expect(getImageProps({ ...avatar, class: { hero: true } }).props.class).toBe('hero');
  });
});

// A minimal host for Vue's custom renderer, so the browser behavior runs in
// Node: `<img>` elements record attributes, listeners and `src` writes.
type FakeNode = {
  tag: string;
  children: Array<FakeNode>;
  parentElement: FakeNode | null;
  isConnected: boolean;
  attributes: Map<string, string>;
  listeners: Map<string, (event: unknown) => void>;
  complete: boolean;
  srcWrites: number;
  src: string;
  width: number;
  height: number;
  decode(): Promise<void>;
  getAttribute(name: string): string | null;
};

function createNode(tag: string, complete = false): FakeNode {
  let src = '';
  const node: FakeNode = {
    tag,
    children: [],
    parentElement: null,
    isConnected: tag === 'root',
    attributes: new Map(),
    listeners: new Map(),
    complete,
    srcWrites: 0,
    get src() {
      return src;
    },
    set src(value: string) {
      src = value;
      node.srcWrites++;
    },
    width: 0,
    height: 0,
    decode: () => Promise.resolve(),
    getAttribute(name) {
      return node.attributes.get(name) ?? null;
    },
  };
  return node;
}

function setConnected(node: FakeNode, connected: boolean): void {
  node.isConnected = connected;
  for (const child of node.children) {
    setConnected(child, connected);
  }
}

function mountImage(props: Props, options: { complete?: boolean } = {}) {
  const root = createNode('root');
  const { createApp } = createRenderer<FakeNode, FakeNode>({
    createElement: (tag) => createNode(tag, options.complete),
    createText: () => createNode('#text'),
    createComment: () => createNode('#comment'),
    setText: () => {},
    setElementText: () => {},
    insert(child, parent) {
      parent.children.push(child);
      child.parentElement = parent;
      setConnected(child, parent.isConnected);
    },
    remove(child) {
      const parent = child.parentElement;
      if (parent) {
        parent.children.splice(parent.children.indexOf(child), 1);
      }
      child.parentElement = null;
      setConnected(child, false);
    },
    parentNode: (node) => node.parentElement,
    nextSibling: () => null,
    patchProp(el, key, _prev, next) {
      if (/^on[A-Z]/.test(key)) {
        if (typeof next === 'function') {
          el.listeners.set(key, next as (event: unknown) => void);
        } else {
          el.listeners.delete(key);
        }
        return;
      }
      if (next === undefined || next === null) {
        el.attributes.delete(key);
        return;
      }
      el.attributes.set(key, String(next));
      if (key === 'src') {
        el.src = String(next);
      }
    },
  });
  const app = createApp({ render: () => h(Image, props) });
  app.mount(root);
  const img = root.children[0];
  return {
    img,
    fire(name: 'onLoad' | 'onError', event: Record<string, unknown> = {}) {
      img.listeners.get(name)?.({ currentTarget: img, target: img, ...event });
    },
  };
}

describe('Image in the browser', () => {
  const blurred = {
    src: '/a.png',
    alt: 'A',
    width: 100,
    height: 50,
    placeholder: 'blur',
    blurDataURL: 'data:image/png;base64,YY',
  };

  it('calls @load with a load event once per src after decoding and drops the placeholder', async () => {
    const onLoad = vi.fn();
    const onLoadingComplete = vi.fn();
    const { img, fire } = mountImage({ ...blurred, onLoad, onLoadingComplete });
    expect(img.getAttribute('style')).toContain('background-image:');

    fire('onLoad');
    fire('onLoad');
    await flushImageLoading();
    await nextTick();
    expect(onLoad).toHaveBeenCalledTimes(1);
    const event = onLoad.mock.calls[0][0] as Event;
    expect(event.type).toBe('load');
    expect(event.currentTarget).toBe(img);
    expect(onLoadingComplete).toHaveBeenCalledWith(img);
    expect(img.getAttribute('style')).toBe('color:transparent');
  });

  it('replays a load that finished before mount', async () => {
    const onLoad = vi.fn();
    const { img } = mountImage({ ...blurred, onLoad }, { complete: true });
    await flushImageLoading();
    await nextTick();
    expect(onLoad).toHaveBeenCalledTimes(1);
    expect(img.getAttribute('style')).toBe('color:transparent');
  });

  it('shows the alt text and drops the placeholder on error, then calls @error', async () => {
    const onError = vi.fn();
    const { img, fire } = mountImage({ ...blurred, onError });
    fire('onError', { type: 'error' });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    await nextTick();
    expect(img.getAttribute('style')).toBeNull();
  });

  it('retries the request on mount only when @error is set, so an early error is not lost', () => {
    expect(mountImage(blurred).img.srcWrites).toBe(1);
    const { img } = mountImage({ ...blurred, onError: () => {} });
    expect(img.srcWrites).toBe(2);
    expect(img.src).toBe('/_void/image?url=%2Fa.png&w=256&q=75');
  });

  it('passes other listeners to the img and renders without an SSR context', () => {
    const onClick = vi.fn();
    const { img } = mountImage({ ...blurred, preload: true, onClick });
    img.listeners.get('onClick')?.({});
    expect(onClick).toHaveBeenCalledTimes(1);
    expect([...img.attributes.keys()].at(-1)).toBe('src');
  });
});
