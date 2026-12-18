import { setImmediate } from 'node:timers/promises';
import { ErrorBoundary, jsx } from 'hono/jsx';
import { Suspense } from 'hono/jsx/streaming';
import { describe, expect, it, vi } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { envContext } from '../../src/runtime/env/raw.ts';
import { html } from '../../src/runtime/html.ts';
import {
  ImageResponse,
  OgImageResponse,
  renderImage,
  renderOgImage,
} from '../../src/runtime/image/index.ts';
import type { ImageRenderer } from '../../src/runtime/image/index.ts';
import { UsageLimit } from '../../src/runtime/limits/index.ts';

const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, ...new Uint8Array(16));

/**
 * Runs an ES module body outside Vitest's rejection listener, where Node must
 * survive with strict unhandled-rejection handling. The body can reject
 * `promise` with `failure`.
 */
async function runInStrictNode(body: string): Promise<void> {
  const source = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const script = `
    import assert from 'node:assert/strict';
    import { setImmediate } from 'node:timers/promises';
    import { Fragment, jsx } from 'hono/jsx/jsx-runtime';
    import { createElement } from 'hono/jsx';
    import { Suspense } from 'hono/jsx/streaming';
    import { envContext } from ${source('../../src/runtime/env/raw.ts')};
    import { html } from ${source('../../src/runtime/html.ts')};
    import { ImageResponse } from ${source('../../src/runtime/image/generate/image-response.ts')};
    import { renderImage } from ${source('../../src/runtime/image/generate/render-image.ts')};
    const png = Uint8Array.of(${png.join(', ')});
    const { promise, reject } = Promise.withResolvers();
    const failure = new Error('async template failed');
    ${body}
  `;
  const child = await spawnAsync(
    process.execPath,
    ['--unhandled-rejections=strict', '--input-type=module', '--eval', script],
    // Resolve hono from this package, as an app resolves it from its own.
    { cwd: new URL('../..', import.meta.url), encoding: 'utf8', timeout: 10_000 },
  );
  expect(child.error).toBeUndefined();
  expect(child.stderr).toBe('');
  expect(child.status).toBe(0);
}

describe('void/image', () => {
  it('selects an explicit renderer lazily and forwards only rendering options', async () => {
    const renderer = vi.fn(async () => png);
    const input = html`<div>Hello</div>`;
    const response = new OgImageResponse(input, {
      renderer,
      status: 201,
      headers: { 'x-image': '1' },
    });
    expect(renderer).not.toHaveBeenCalled();
    expect(response.status).toBe(201);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(png);
    expect(renderer).toHaveBeenCalledExactlyOnceWith(input, { width: 1200, height: 630 });

    await renderOgImage(input, { renderer, width: 320 });
    expect(renderer).toHaveBeenLastCalledWith(input, { width: 320, height: 630 });
  });

  it('passes tuple settings alongside the shared settings', async () => {
    const calls = vi.fn();
    const renderer: ImageRenderer<'Roboto', Uint8Array, { palette: Array<string> }> = async (
      input,
      options,
    ) => {
      calls(input, options);
      return png;
    };
    const input = html`<div>Hello</div>`;
    await renderImage(input, {
      width: 320,
      height: 200,
      renderer: [renderer, { palette: ['#f00'] }],
    });
    expect(calls).toHaveBeenCalledExactlyOnceWith(input, {
      width: 320,
      height: 200,
      palette: ['#f00'],
    });
  });

  it.each(['response', 'bytes'] as const)(
    'keeps an async error boundary fallback in a template (%s)',
    async (api) => {
      const onError = vi.fn();
      const fail = async () => {
        throw new Error('card unavailable');
      };
      const boundary = jsx(
        ErrorBoundary,
        { fallback: jsx('p', {}, 'Fallback card'), onError },
        jsx(fail, {}),
      );
      const input = html`<main>${boundary}</main>`;
      const quickAction = vi.fn(
        async (_action: string, _options: { html: string }) => new Response(png),
      );
      const size = { width: 32, height: 32 };
      await envContext.run({ BROWSER: { quickAction } }, () =>
        api === 'response'
          ? new ImageResponse(input, size).arrayBuffer()
          : renderImage(input, size),
      );
      expect(quickAction.mock.calls[0][1].html).toContain('<main><p>Fallback card</p></main>');
      expect(onError).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves a template fallback used as a JSX child', async () => {
    const onError = vi.fn();
    const fail = async () => {
      throw new Error('card unavailable');
    };
    const child = html`<main>
      ${jsx(ErrorBoundary, { fallback: jsx('p', {}, 'Recovered'), onError }, jsx(fail, {}))}
    </main>`;
    const quickAction = vi.fn(
      async (_action: string, _options: { html: string }) => new Response(png),
    );
    await envContext.run({ BROWSER: { quickAction } }, () =>
      new ImageResponse(jsx('section', {}, child), { width: 32, height: 32 }).arrayBuffer(),
    );
    expect(quickAction.mock.calls[0][1].html).toMatch(
      /<section><main>\s*<p>Recovered<\/p>\s*<\/main><\/section>/,
    );
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('does not call JSX components of a response that is never read', async () => {
    const component = vi.fn(async () => jsx('p', {}, 'loaded'));
    const response = new ImageResponse(
      jsx(
        'main',
        {},
        jsx(component, {}),
        jsx(Suspense, { fallback: 'loading' }, jsx(component, {})),
      ),
      { width: 320, height: 200, renderer: async () => png },
    );
    await setImmediate();
    await response.body?.cancel();
    expect(component).not.toHaveBeenCalled();
  });

  it('does not start a render if the body is cancelled before reading', async () => {
    const renderer = vi.fn(async () => png);
    const response = new ImageResponse(html`<div>Hello</div>`, {
      width: 320,
      height: 200,
      renderer,
    });
    await response.body?.cancel();
    expect(renderer).not.toHaveBeenCalled();
  });

  const inputs = {
    'async template': 'html`<div>${promise}</div>`',
    // `<p>{promise}</p>` and a nested `<><div><p>{promise}</p></div></>` in TSX.
    'JSX child': "jsx('p', { children: promise })",
    'JSX attribute': "jsx('img', { alt: promise })",
    'component children prop':
      "createElement(({children}) => createElement('p', null, children), {children: promise})",
    'nested JSX child':
      "jsx(Fragment, { children: [jsx('div', { children: jsx('p', { children: [promise] }) })] })",
  };
  it.each(
    Object.keys(inputs).flatMap((input) =>
      (['unread', 'cancelled', 'read later'] as const).map((state) => [input, state] as const),
    ),
  )('handles a rejected %s in a %s response without crashing Node', async (input, state) => {
    await runInStrictNode(`
        let renders = 0;
        const response = new ImageResponse(${inputs[input as keyof typeof inputs]}, {
          width: 320,
          height: 200,
          renderer: async (input) => {
            renders++;
            // Resolve the input like a renderer: templates reject when awaited,
            // JSX when it is stringified.
            await (await input).toString();
            return new Uint8Array();
          },
        });
        if (${JSON.stringify(state)} === 'cancelled') await response.body.cancel();
        reject(failure);
        await setImmediate();
        assert.equal(renders, 0);
        if (${JSON.stringify(state)} === 'read later') {
          const errors = [];
          console.error = (...args) => errors.push(args);
          await assert.rejects(response.arrayBuffer(), (error) => error === failure);
          assert.equal(renders, 1);
          assert.equal(errors.length, 1);
          assert.equal(errors[0][1], failure);
        }
      `);
  });

  it('rejects a render whose Suspense content fails, without a screenshot or crash', async () => {
    await runInStrictNode(`
        let screenshots = 0;
        const quickAction = async () => {
          screenshots++;
          return new Response(png);
        };
        const Failing = async () => {
          await promise;
          return jsx('p', { children: 'loaded' });
        };
        const input = jsx(Suspense, { fallback: 'loading', children: jsx(Failing, {}) });
        const outcome = envContext
          .run({ BROWSER: { quickAction } }, () => renderImage(input, { width: 2, height: 2 }))
          .then(() => 'resolved', (error) => error);
        await setImmediate();
        reject(failure);
        assert.equal(await outcome, failure);
        assert.equal(screenshots, 0);
      `);
  });

  it.each(['unread', 'cancelled'] as const)(
    'survives failing Suspense content inside a template in a %s response',
    async (state) => {
      await runInStrictNode(`
        let renders = 0;
        const Failing = async () => {
          await promise;
          return jsx('p', { children: 'loaded' });
        };
        // The template starts the component; its error surfaces only through
        // Hono's Suspense callback, not through the template's own promise.
        const input = html\`<main>\${jsx(Suspense, { fallback: 'loading', children: jsx(Failing, {}) })}</main>\`;
        const response = new ImageResponse(input, {
          width: 2,
          height: 2,
          renderer: async () => {
            renders++;
            return png;
          },
        });
        if (${JSON.stringify(state)} === 'cancelled') await response.body.cancel();
        await setImmediate();
        reject(failure);
        await setImmediate();
        assert.equal(renders, 0);
      `);
    },
  );

  it.each([
    [
      'invalid dimensions',
      '{ BROWSER: { quickAction: async () => new Response(png) } }',
      0,
      undefined,
    ],
    ['an invalid scale', '{ BROWSER: { quickAction: async () => new Response(png) } }', 2, 0],
    ['a missing Browser Run binding', '{}', 2, undefined],
  ])(
    'survives an async template that rejects after renderImage fails on %s',
    async (_reason, env, width, scale) => {
      const options =
        scale === undefined
          ? `{ width: ${width}, height: 2 }`
          : `{ width: ${width}, height: 2, scale: ${scale} }`;
      await runInStrictNode(`
        const outcome = envContext
          .run(${env}, () => renderImage(html\`<p>\${promise}</p>\`, ${options}))
          .then(() => 'resolved', (error) => error);
        const error = await outcome;
        assert.ok(error instanceof Error && error !== failure, String(error));
        reject(failure);
        await setImmediate();
      `);
    },
  );

  it('sends escaped HTML to Browser Run', async () => {
    const quickAction = vi.fn(async () => new Response(png));
    const input = html`<div>${Promise.resolve('<img src="injected">')} 🎉</div>`;
    const bytes = await envContext.run({ BROWSER: { quickAction } }, () =>
      renderImage(input, {
        width: 320,
        height: 200,
      }),
    );
    expect(bytes).toEqual(png);
    expect(quickAction).toHaveBeenCalledExactlyOnceWith(
      'screenshot',
      expect.objectContaining({
        html: expect.stringContaining('&lt;img src=&quot;injected&quot;&gt; 🎉'),
        viewport: { width: 320, height: 200, deviceScaleFactor: 1 },
        setJavaScriptEnabled: false,
      }),
    );
    expect(quickAction).toHaveBeenCalledWith(
      'screenshot',
      expect.objectContaining({
        html: expect.stringContaining('body{font-family:"Roboto",sans-serif}'),
      }),
    );
    expect(JSON.stringify(quickAction.mock.calls)).not.toContain('font.woff2');
  });

  it('adds named URL and byte fonts to the Browser Run document', async () => {
    const quickAction = vi.fn(
      async (_action: string, _options: BrowserRunScreenshotOptions) => new Response(png),
    );
    await envContext.run({ BROWSER: { quickAction } }, () =>
      renderImage(html`<div style="font-family: Demo">Hello</div>`, {
        width: 320,
        height: 200,
        font: ['Demo', 'Arial', 'sans-serif'],
        fonts: [
          { name: 'Demo', data: { url: 'https://fonts.gstatic.com/example.woff2' } },
          {
            name: '</style><script>',
            data: Uint8Array.of(119, 79, 70, 50),
            weight: 700,
            style: 'italic',
          },
        ],
      }),
    );
    const [, options] = quickAction.mock.calls[0];
    expect(options).toHaveProperty('html');
    if (!('html' in options)) {
      throw new Error('Expected Browser Run to receive an HTML document.');
    }
    expect(options.html).toContain('font-src https: data:;');
    expect(options.html).toContain('body{font-family:"Demo","Arial",sans-serif}');
    expect(options.html).toContain(
      'font-family:"Demo";src:url("https://fonts.gstatic.com/example.woff2");font-weight:1 1000',
    );
    expect(options.html).toContain(
      'url("data:font/woff2;base64,d09GMg==");font-weight:700;font-style:italic',
    );
    expect(options.html).not.toContain('</style><script>');
    expect(options.gotoOptions?.waitUntil).toBe('networkidle0');
  });

  it('renders Hono JSX once and escapes async component text', async () => {
    const quickAction = vi.fn(async () => new Response(png));
    const component = vi.fn(async () =>
      jsx('div', { style: { fontWeight: 700, fontSize: 32 } }, '<text>'),
    );
    await envContext.run({ BROWSER: { quickAction } }, () =>
      renderImage(jsx(component, {}), { width: 320, height: 200 }),
    );
    expect(component).toHaveBeenCalledTimes(1);
    expect(quickAction).toHaveBeenCalledWith(
      'screenshot',
      expect.objectContaining({
        html: expect.stringContaining('font-weight:700;font-size:32px">&lt;text&gt;</div>'),
      }),
    );
  });

  it('screenshots resolved Suspense content instead of its fallback', async () => {
    const quickAction = vi.fn(
      async (_action: string, _options: BrowserRunScreenshotOptions) => new Response(png),
    );
    let load!: () => void;
    const loaded = new Promise<void>((resolve) => {
      load = resolve;
    });
    const component = vi.fn(async () => {
      await loaded;
      return jsx('div', { style: { background: 'red' } }, '<loaded>');
    });
    const input = jsx(Suspense, {
      fallback: jsx('div', { style: { background: 'blue' } }, 'loading'),
      children: jsx(component, {}),
    });
    const rendering = envContext.run({ BROWSER: { quickAction } }, () =>
      renderImage(input, { width: 320, height: 200 }),
    );
    await setImmediate();
    expect(quickAction).not.toHaveBeenCalled();
    load();
    await rendering;

    expect(component).toHaveBeenCalledTimes(1);
    const [, options] = quickAction.mock.calls[0];
    if (!('html' in options)) {
      throw new Error('Expected Browser Run to receive an HTML document.');
    }
    expect(options.html).toContain('background:red">&lt;loaded&gt;</div>');
    expect(options.html).not.toContain('loading');
    expect(options.html).not.toContain('<template id="H:');
  });

  it('reports the missing Browser Run binding', async () => {
    await expect(
      envContext.run({}, () => renderImage(html`<div>Hello</div>`, { width: 320, height: 200 })),
    ).rejects.toThrow('Browser Run binding (cloudflare.browser, env.BROWSER)');
  });

  it('renders in the request scope when the body is read after the handler returns', async () => {
    const quickAction = vi.fn(async () => new Response(png));
    const response = envContext.run(
      { BROWSER: { quickAction } },
      () => new ImageResponse(html`<div>Hello</div>`, { width: 320, height: 200 }),
    );
    await setImmediate();
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(png);
    expect(quickAction).toHaveBeenCalledOnce();
  });

  it('uses a custom Browser Run binding name', async () => {
    const quickAction = vi.fn(async () => new Response(png));
    const bytes = await envContext.run(
      { __VOID_BROWSER_BINDING: 'RENDERER', RENDERER: { quickAction } },
      () => renderImage(html`<div>Hello</div>`, { width: 320, height: 200 }),
    );
    expect(bytes).toEqual(png);
    await expect(
      envContext.run({ __VOID_BROWSER_BINDING: 'RENDERER', BROWSER: { quickAction } }, () =>
        renderImage(html`<div>Hello</div>`, { width: 320, height: 200 }),
      ),
    ).rejects.toThrow('env.RENDERER');
  });

  it('rejects a platform Browser Run usage limit with UsageLimit', async () => {
    const quickAction = vi.fn(async () =>
      Response.json(
        {
          code: 'usage_limit',
          resource: 'browser',
          reason: 'monthly_quota',
          message: 'Browser Run usage limit exceeded',
        },
        { status: 429 },
      ),
    );
    const error = await envContext
      .run({ BROWSER: { quickAction } }, () =>
        renderImage(html`<div>Hello</div>`, { width: 320, height: 200 }),
      )
      .catch((error: unknown) => error);
    expect(error).toBeInstanceOf(UsageLimit);
    expect(error).toMatchObject({ resource: 'browser', reason: 'monthly_quota' });
  });

  it('includes the Browser Run error message in render failures', async () => {
    const quickAction = vi.fn(async () =>
      Response.json(
        { success: false, errors: [{ message: 'Navigation timeout of 30000 ms exceeded' }] },
        { status: 422 },
      ),
    );
    await expect(
      envContext.run({ BROWSER: { quickAction } }, () =>
        renderImage(html`<div>Hello</div>`, { width: 320, height: 200 }),
      ),
    ).rejects.toThrow(
      'Browser Run screenshot failed (HTTP 422): Navigation timeout of 30000 ms exceeded.',
    );
  });

  it.each([
    [undefined, 1],
    [0.5, 0.5],
    [1, 1],
    [1.5, 1.5],
    [2, 2],
    [4, 4],
  ] as const)(
    'passes scale %s to Browser Run as deviceScaleFactor %s',
    async (scale, expectedDeviceScaleFactor) => {
      const quickAction = vi.fn(async () => new Response(png));
      await envContext.run({ BROWSER: { quickAction } }, () =>
        renderImage(
          html`<div>Hello</div>`,
          scale === undefined ? { width: 320, height: 64 } : { width: 320, height: 64, scale },
        ),
      );
      expect(quickAction).toHaveBeenCalledExactlyOnceWith(
        'screenshot',
        expect.objectContaining({
          viewport: { width: 320, height: 64, deviceScaleFactor: expectedDeviceScaleFactor },
        }),
      );
    },
  );

  it('defaults explicit scale: undefined to deviceScaleFactor 1 and accepts 1px rounded boundaries', async () => {
    const quickAction = vi.fn(async () => new Response(png));
    await envContext.run({ BROWSER: { quickAction } }, async () => {
      await renderImage(html`<div>Hello</div>`, { width: 320, height: 64, scale: undefined });
      await renderImage(html`<div>Hello</div>`, { width: 1, height: 10, scale: 0.5 });
    });
    expect(quickAction).toHaveBeenNthCalledWith(
      1,
      'screenshot',
      expect.objectContaining({
        viewport: { width: 320, height: 64, deviceScaleFactor: 1 },
      }),
    );
    expect(quickAction).toHaveBeenNthCalledWith(
      2,
      'screenshot',
      expect.objectContaining({
        viewport: { width: 1, height: 10, deviceScaleFactor: 0.5 },
      }),
    );
  });

  it('forwards scale to Browser Run across renderOgImage, ImageResponse, and OgImageResponse', async () => {
    const quickAction = vi.fn(async () => new Response(png));
    const input = html`<div>Hello</div>`;
    await envContext.run({ BROWSER: { quickAction } }, async () => {
      await renderOgImage(input, { scale: 2 });
      await new ImageResponse(input, { width: 320, height: 64, scale: 1.5 }).arrayBuffer();
      await new OgImageResponse(input, { scale: 3 }).arrayBuffer();
    });
    expect(quickAction).toHaveBeenNthCalledWith(
      1,
      'screenshot',
      expect.objectContaining({ viewport: { width: 1200, height: 630, deviceScaleFactor: 2 } }),
    );
    expect(quickAction).toHaveBeenNthCalledWith(
      2,
      'screenshot',
      expect.objectContaining({ viewport: { width: 320, height: 64, deviceScaleFactor: 1.5 } }),
    );
    expect(quickAction).toHaveBeenNthCalledWith(
      3,
      'screenshot',
      expect.objectContaining({ viewport: { width: 1200, height: 630, deviceScaleFactor: 3 } }),
    );
  });

  it.each([
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    '2' as unknown as number,
  ])('rejects invalid scale %s before calling Browser Run', async (scale) => {
    const quickAction = vi.fn(async () => new Response(png));
    await expect(
      envContext.run({ BROWSER: { quickAction } }, () =>
        renderImage(html`<div>Hello</div>`, { width: 320, height: 64, scale }),
      ),
    ).rejects.toThrow(new TypeError('void/image: Browser Run requires a positive finite scale.'));
    expect(quickAction).not.toHaveBeenCalled();
  });

  it.each([
    { width: 320, height: 64, scale: 1e308 },
    { width: Number.MAX_SAFE_INTEGER, height: 10, scale: 2 },
    { width: 10, height: Number.MAX_SAFE_INTEGER, scale: 2 },
  ])(
    'rejects overflowing scaled dimensions ($width × $height @ $scale) before calling Browser Run',
    async (options) => {
      const quickAction = vi.fn(async () => new Response(png));
      await expect(
        envContext.run({ BROWSER: { quickAction } }, () =>
          renderImage(html`<div>Hello</div>`, options),
        ),
      ).rejects.toThrow(
        new TypeError('void/image: Browser Run requires finite scaled dimensions.'),
      );
      expect(quickAction).not.toHaveBeenCalled();
    },
  );

  it.each([
    { width: 1, height: 10, scale: 0.4 },
    { width: 10, height: 1, scale: 0.4 },
  ])(
    'rejects sub-pixel scaled dimensions ($width × $height @ $scale) before calling Browser Run',
    async (options) => {
      const quickAction = vi.fn(async () => new Response(png));
      await expect(
        envContext.run({ BROWSER: { quickAction } }, () =>
          renderImage(html`<div>Hello</div>`, options),
        ),
      ).rejects.toThrow(
        new TypeError('void/image: Browser Run requires scaled dimensions of at least 1 pixel.'),
      );
      expect(quickAction).not.toHaveBeenCalled();
    },
  );

  it('preserves a scale supplied by the renderer tuple when the outer scale is undefined', async () => {
    const renderer: ImageRenderer<'Roboto', Uint8Array, { scale: 2 }> = async (_input, options) => {
      expect(options.scale).toBe(2);
      return png;
    };
    await renderOgImage(html`<div>Hello</div>`, {
      renderer: [renderer, { scale: 2 }],
      scale: undefined,
    });
  });

  it('forwards scale to a third-party renderer only when provided across all APIs', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const renderer: ImageRenderer<'Roboto', Uint8Array> = async (_input, options) => {
      calls.push({ ...options });
      return png;
    };
    const input = html`<div>Hello</div>`;

    await renderImage(input, { width: 320, height: 64, renderer });
    await renderImage(input, { width: 320, height: 64, scale: 2, renderer });
    await renderOgImage(input, { renderer });
    await renderOgImage(input, { scale: 2, renderer });
    await new ImageResponse(input, { width: 320, height: 64, renderer }).arrayBuffer();
    await new ImageResponse(input, { width: 320, height: 64, scale: 1.5, renderer }).arrayBuffer();
    await new OgImageResponse(input, { renderer }).arrayBuffer();
    await new OgImageResponse(input, { scale: 3, renderer }).arrayBuffer();

    expect(calls).toEqual([
      { width: 320, height: 64 },
      { width: 320, height: 64, scale: 2 },
      { width: 1200, height: 630 },
      { width: 1200, height: 630, scale: 2 },
      { width: 320, height: 64 },
      { width: 320, height: 64, scale: 1.5 },
      { width: 1200, height: 630 },
      { width: 1200, height: 630, scale: 3 },
    ]);
    for (const index of [0, 2, 4, 6]) {
      expect('scale' in calls[index]).toBe(false);
    }
  });
});
