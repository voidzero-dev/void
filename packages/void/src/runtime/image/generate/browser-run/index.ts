import { cfAccessHeaders } from '../../../../shared/cf-access.ts';
import { getRawRuntimeEnv } from '../../../env/raw.ts';
import type { RuntimeEnv } from '../../../env/raw.ts';
import { limitFromResponse } from '../../../limits/index.ts';
import type { ImageRenderer } from '../types.ts';
import { browserFontCss } from './fonts.ts';
import type { BrowserRunDefaultFontFamily, BrowserRunFontData } from './fonts.ts';
import { imageDocument } from './html.ts';

/**
 * Call the Void platform proxy `/browser/quick-action` endpoint when local dev
 * runs with `browser.remote: "always"` on a Void platform project.
 */
async function callRemoteVoidProxyBrowser(
  env: RuntimeEnv,
  action: string,
  options: Record<string, unknown>,
): Promise<Response | null> {
  if (env.__VOID_BROWSER_REMOTE !== '1') {
    return null;
  }
  const proxyUrl = env.__VOID_PROXY_URL;
  const token = env.__VOID_TOKEN;
  const projectId = env.__VOID_PROJECT_ID;
  if (
    typeof proxyUrl !== 'string' ||
    !proxyUrl ||
    typeof token !== 'string' ||
    !token ||
    typeof projectId !== 'string' ||
    !projectId
  ) {
    return null;
  }
  const endpoint = `${proxyUrl.replace(/\/+$/, '')}/browser/quick-action`;
  return fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...cfAccessHeaders(env, endpoint),
    },
    body: JSON.stringify({ projectId, action, options }),
  });
}

/** The default renderer uses the Worker binding directly, without a browser SDK. */
export const browserRunRenderer: ImageRenderer<
  BrowserRunDefaultFontFamily,
  BrowserRunFontData
> = async (input, options) => {
  const { width, height } = options;
  if (![width, height].every((size) => Number.isSafeInteger(size) && size > 0)) {
    throw new TypeError('void/image: Browser Run requires positive integer dimensions.');
  }

  let env: RuntimeEnv | undefined;
  let browser: BrowserRun | undefined;
  let bindingName = 'BROWSER';
  try {
    env = getRawRuntimeEnv();
    // Set by Void for a `cloudflare.browser` binding with a custom name.
    if (typeof env.__VOID_BROWSER_BINDING === 'string') {
      bindingName = env.__VOID_BROWSER_BINDING;
    }
    browser = env[bindingName] as BrowserRun | undefined;
  } catch {
    // Outside a Worker or a Void request there is no binding environment.
  }

  const hasRemoteVoidProxy =
    env !== undefined &&
    env.__VOID_BROWSER_REMOTE === '1' &&
    typeof env.__VOID_PROXY_URL === 'string' &&
    env.__VOID_PROXY_URL.length > 0 &&
    typeof env.__VOID_TOKEN === 'string' &&
    env.__VOID_TOKEN.length > 0 &&
    typeof env.__VOID_PROJECT_ID === 'string' &&
    env.__VOID_PROJECT_ID.length > 0;

  if (!hasRemoteVoidProxy && typeof browser?.quickAction !== 'function') {
    throw new Error(
      `void/image: configure a Cloudflare Browser Run binding (cloudflare.browser, env.${bindingName}), or pass an explicit renderer.`,
    );
  }

  const fontCss = browserFontCss(options.fonts);
  const quickActionOptions = {
    html: await imageDocument(input, options, fontCss),
    viewport: { width, height, deviceScaleFactor: 1 },
    screenshotOptions: { type: 'png' as const, omitBackground: true },
    setJavaScriptEnabled: false,
    gotoOptions: { waitUntil: fontCss ? ('networkidle0' as const) : ('load' as const) },
    cacheTTL: 0,
  };

  let response: Response | null = null;
  if (hasRemoteVoidProxy && env) {
    response = await callRemoteVoidProxyBrowser(env, 'screenshot', quickActionOptions);
  }
  if (!response) {
    if (typeof browser?.quickAction !== 'function') {
      throw new Error(
        `void/image: configure a Cloudflare Browser Run binding (cloudflare.browser, env.${bindingName}), or pass an explicit renderer.`,
      );
    }
    response = await browser.quickAction('screenshot', quickActionOptions);
  }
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
