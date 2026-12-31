/** On the script and preload tags that Void adds for a build. The app's own tags don't have it. */
export const BUILD_FILE_ATTRIBUTE = 'data-void-build-file';

declare global {
  interface Window {
    /** Set by {@link missingFilesScript}, for the page's client. */
    __voidMissingFiles?: {
      /** Resolves to true when a file of this document is missing and the page is about to reload. */
      reload(this: void): Promise<boolean>;
      /** The client has started, so the page has its files. It never reloads after this. */
      stop(this: void): void;
    };
  }
}

/**
 * A page can name scripts the server doesn't have. While a deploy spreads through Cloudflare's
 * network, the HTML and its scripts are separate requests, and each can reach the old or the new
 * version. This script reloads the page until both come from one version, or the client starts.
 *
 * It is inline, because the client's own code can be the missing file, and runs before the tags
 * it watches.
 *
 * Before a reload the script requests the page's files again. If a request fails, the browser is
 * offline or blocks the file, and a reload would replace a readable page. A file that loads now
 * stays in the browser's cache for the next document. The requests also give the browser time to
 * report a missing preload, which can come after the `import()` of the same file fails.
 *
 * When every file loads now, the next document should work. A script that the browser blocks, or
 * refuses for its type, still loads with `fetch`, so two such reloads in a row are the limit.
 *
 * Only a 404 counts as missing. Reloads would add to the load of a server that returns a 5xx, and
 * one that returns HTML for a file answers every unknown path, so the file won't come. A
 * visitor who typed something or sent a form keeps the page. A followed link only postpones the
 * reload: a download, a `mailto:` link or Back can leave the visitor on this page. `beforeunload`
 * isn't enough to see one: Safari can run the timer between it and the click, and doesn't have it
 * on iOS.
 *
 * The delays add up to about 95 seconds. Cloudflare documents "up to a few seconds" for a
 * deploy to reach every location, and warns that a fixed wait doesn't prove that it has.
 */
export const missingFilesScript: string = `(() => {
  const key = '__void_missing_files:' + location.pathname + location.search;
  const files = '[${BUILD_FILE_ATTRIBUTE}]';
  const watching = new AbortController();
  const options = { capture: true, signal: watching.signal };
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
      const isMissing = ({ status }) => status === 404;
      const isScript = ({ ok, headers }) => ok && !headers.get('content-type')?.includes('text/html');
      if (!responses.every((response) => isMissing(response) || isScript(response))) return false;
      const missing = responses.some(isMissing);
      if (!failed && !missing) return false;
      const last = JSON.parse(sessionStorage.getItem(key));
      const { count, loaded } =
        last && Date.now() - last.at < 60000 ? last : { count: 0, loaded: 0 };
      if (count > 10 || (!missing && loaded > 1)) return false;
      sessionStorage.setItem(
        key,
        JSON.stringify({ count: count + 1, loaded: missing ? 0 : loaded + 1, at: Date.now() }),
      );
      setTimeout(reloadPage, Math.min(250 * 2 ** count, 16000));
      return true;
    } catch {
      return false;
    }
  };
  window.__voidMissingFiles = {
    reload: () => (reload ??= start()),
    stop: () => {
      stopped = true;
      watching.abort();
    },
  };
  for (const type of ['input', 'submit']) {
    addEventListener(type, () => { stopped = true; }, options);
  }
  const leave = () => { leftAt = Date.now(); };
  addEventListener('beforeunload', leave, options);
  addEventListener('click', ({ target }) => { if (target.closest?.('a')) leave(); }, options);
  addEventListener('error', ({ target }) => {
    if (target.matches?.(files)) {
      failed = true;
      if (target.src) window.__voidMissingFiles.reload();
    }
  }, options);
})()`;
