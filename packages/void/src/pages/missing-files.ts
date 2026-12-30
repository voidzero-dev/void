/** With the page's path and query, the session storage key that counts its reloads. */
export const MISSING_FILES_KEY = '__void_missing_files:';

/** Resolves to true when a script of this document is missing and the page is about to reload. */
export type ReloadForMissingFiles = () => Promise<boolean>;

declare global {
  interface Window {
    __voidReloadForMissingFiles?: ReloadForMissingFiles;
  }
}

/**
 * A page can name scripts the server doesn't have. While a deploy spreads through Cloudflare's
 * network, the HTML and its scripts are separate requests, and each can reach the old or the new
 * version. This script reloads the page until both come from one version.
 *
 * It is inline, because the client's own code can be the missing file, and runs before the tags
 * it watches. `directory` holds the build's files, so the app's own script tags don't count.
 *
 * Before a reload the script requests the page's files again. If a request fails, the browser is
 * offline or blocks the file, and a reload would replace a readable page. A file that loads now
 * stays in the browser's cache for the next document. The requests also give the browser time to
 * report a missing preload, which can come after the `import()` of the same file fails.
 *
 * Only a 404 counts as missing. Reloads would add to the load of a server that returns a 5xx. A
 * visitor who typed something or sent a form keeps the page. A followed link only postpones the
 * reload: a download, a `mailto:` link or Back can leave the visitor on this page. `beforeunload`
 * isn't enough to see one: Safari can run the timer between it and the click, and doesn't have it
 * on iOS.
 *
 * The delays add up to about 95 seconds. Cloudflare documents "a few seconds" for a deploy to
 * reach every location, and versions have been seen to mix for 30 to 90.
 */
export function missingFilesScript(directory: string): string {
  const files = `script[type=module][src^="${directory}"],link[rel=modulepreload][href^="${directory}"]`;
  return `(() => {
  const key = '${MISSING_FILES_KEY}' + location.pathname + location.search;
  const files = '${files}';
  let failed = false;
  let stopped = false;
  let leftAt = 0;
  let reload;
  const reloadPage = () => {
    if (stopped) return;
    const wait = leftAt + 15000 - Date.now();
    if (wait > 0) setTimeout(reloadPage, wait);
    else location.reload();
  };
  const start = async () => {
    try {
      const responses = await Promise.all(
        [...document.querySelectorAll(files)].map(({ src, href }) => fetch(src || href)),
      );
      if (responses.some(({ ok, status }) => !ok && status !== 404)) return false;
      if (!failed && responses.every(({ ok }) => ok)) return false;
      const last = JSON.parse(sessionStorage.getItem(key));
      const count = last && Date.now() - last.at < 60000 ? last.count : 0;
      if (count > 10) return false;
      sessionStorage.setItem(key, JSON.stringify({ count: count + 1, at: Date.now() }));
      setTimeout(reloadPage, Math.min(250 * 2 ** count, 16000));
      return true;
    } catch {
      return false;
    }
  };
  window.__voidReloadForMissingFiles = () => (reload ??= start());
  for (const type of ['input', 'submit']) {
    addEventListener(type, () => { stopped = true; }, true);
  }
  const leave = () => { leftAt = Date.now(); };
  addEventListener('beforeunload', leave);
  addEventListener('click', ({ target }) => { if (target.closest?.('a')) leave(); }, true);
  addEventListener('error', ({ target }) => {
    if (target.matches?.(files)) {
      failed = true;
      if (target.src) window.__voidReloadForMissingFiles();
    }
  }, true);
})()`;
}
