import { getRawRuntimeEnv } from '../../../env/raw.ts';
import { limitFromResponse } from '../../../limits/index.ts';
import type { ImageRenderer } from '../types.ts';
import { browserFontCss } from './fonts.ts';
import type { BrowserRunDefaultFontFamily, BrowserRunFontData } from './fonts.ts';
import { imageDocument } from './html.ts';

/** The default renderer uses the Worker binding directly, without a browser SDK. */
export const browserRunRenderer: ImageRenderer<
  BrowserRunDefaultFontFamily,
  BrowserRunFontData
> = async (input, options) => {
  const { width, height, scale } = options;
  if (![width, height].every((size) => Number.isSafeInteger(size) && size > 0)) {
    throw new TypeError('void/image: Browser Run requires positive integer dimensions.');
  }
  if (scale !== undefined) {
    if (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0) {
      throw new TypeError('void/image: Browser Run requires a positive finite scale.');
    }
    const scaledWidth = Math.round(width * scale);
    const scaledHeight = Math.round(height * scale);
    if (!Number.isSafeInteger(scaledWidth) || !Number.isSafeInteger(scaledHeight)) {
      throw new TypeError('void/image: Browser Run requires finite scaled dimensions.');
    }
    if (scaledWidth < 1 || scaledHeight < 1) {
      throw new TypeError(
        'void/image: Browser Run requires scaled dimensions of at least 1 pixel.',
      );
    }
  }

  let browser: BrowserRun | undefined;
  let bindingName = 'BROWSER';
  try {
    const env = getRawRuntimeEnv();
    // Set by Void for a `cloudflare.browser` binding with a custom name.
    if (typeof env.__VOID_BROWSER_BINDING === 'string') {
      bindingName = env.__VOID_BROWSER_BINDING;
    }
    browser = env[bindingName] as BrowserRun | undefined;
  } catch {
    // Outside a Worker or a Void request there is no binding environment.
  }
  if (typeof browser?.quickAction !== 'function') {
    throw new Error(
      `void/image: configure a Cloudflare Browser Run binding (cloudflare.browser, env.${bindingName}), or pass an explicit renderer.`,
    );
  }

  const fontCss = browserFontCss(options.fonts);
  const response = await browser.quickAction('screenshot', {
    html: await imageDocument(input, options, fontCss),
    viewport: { width, height, deviceScaleFactor: scale ?? 1 },
    screenshotOptions: { type: 'png', omitBackground: true },
    setJavaScriptEnabled: false,
    gotoOptions: { waitUntil: fontCss ? 'networkidle0' : 'load' },
    cacheTTL: 0,
  });
  if (!response.ok) {
    const limit = await limitFromResponse(response, 'browser');
    if (limit) {
      throw limit;
    }
    throw new Error(
      `void/image: Browser Run screenshot failed (HTTP ${response.status})${await errorDetail(response)}.`,
    );
  }
  const png = new Uint8Array(await response.arrayBuffer());
  if (png.length < 24 || ![137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => png[i] === byte)) {
    throw new Error('void/image: Browser Run did not return a PNG.');
  }
  return png;
};

/** Browser Run explains 4xx failures only in its JSON error body. */
async function errorDetail(response: Response): Promise<string> {
  const body: unknown = await response.json().catch(() => null);
  const errors =
    typeof body === 'object' && body !== null && 'errors' in body && Array.isArray(body.errors)
      ? body.errors
      : [];
  const messages = errors
    .map((error: unknown) =>
      typeof error === 'object' && error !== null && 'message' in error
        ? String(error.message)
        : '',
    )
    .filter(Boolean)
    .join('; ');
  return messages ? `: ${messages.length > 300 ? messages.slice(0, 300) + '…' : messages}` : '';
}
