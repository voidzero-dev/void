import type { JSX } from 'solid-js';
import { renderToStream } from 'solid-js/web';

const RENDER_TIMEOUT_MS = 30_000;

/**
 * @internal What the generated page and island renderers call in place of Solid's
 * `renderToStringAsync()`, with the same HTML, 30 second limit and timeout error. Solid's version
 * starts its timer before it renders, so a component that throws leaves a rejection that nothing
 * handles, which stops a Node server 30 seconds later. This one starts the timer after rendering.
 */
export async function renderPageHtml(
  render: () => JSX.Element,
  options: { nonce?: string | undefined },
): Promise<string> {
  // Solid's types leave out `then`, which renderToStringAsync() uses to wait for async data.
  const html = renderToStream(render, options) as ReturnType<typeof renderToStream> &
    PromiseLike<string>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    // oxlint-disable-next-line prefer-promise-reject-errors -- the same reason Solid gives
    timer = setTimeout(() => reject('renderToString timed out'), RENDER_TIMEOUT_MS);
  });
  try {
    return await Promise.race([html, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
