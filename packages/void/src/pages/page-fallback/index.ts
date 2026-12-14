import type { PageError } from '../types.ts';
import copyScript from './copy.js?raw';
import browserIcon from './icons/browser.svg?raw';
import clockIcon from './icons/clock.svg?raw';
import copyIcon from './icons/copy.svg?raw';
import fingerprintIcon from './icons/fingerprint.svg?raw';
import homeIcon from './icons/home.svg?raw';
import refreshIcon from './icons/refresh.svg?raw';
import serverIcon from './icons/server.svg?raw';
import warningIcon from './icons/warning.svg?raw';
import stylesheet from './style.css?raw';

/**
 * The one screen Pages shows when no `_error` boundary can render, on the server and in the
 * browser. It is self-contained: inline styles and icons, nothing that could fail to load.
 */
export type PageFallback = {
  status: number;
  origin: PageError['origin'];
  id: string;
  /** Where "Try again" goes. */
  url: string;
  time: Date;
  /** Development only. */
  dev?: PageFallbackDevDetail;
};

export type PageFallbackDevDetail = {
  /** Where it failed, such as "pages/_layout.tsx threw during render". */
  where?: string;
  message: string;
  stack?: string;
};

/**
 * Marks the fallback screen. Void's dev client reloads the page when a module changes while
 * it is shown, since the framework root it replaced cannot take updates.
 */
export const PAGE_FALLBACK_ATTRIBUTE = 'data-void-page-error';

/** The screen's stylesheet, scoped under `.vpf`. */
export const PAGE_FALLBACK_STYLE: string = stylesheet;

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** UTC to the second, the same on every machine that reads the reference. */
function formatTime(time: Date): string {
  return time.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function devPanel(dev: PageFallbackDevDetail): string {
  return `
    <section class="vpf-dev">
      <div class="vpf-dev-head">
        <span class="vpf-tag">dev only</span>
        ${dev.where ? `<span class="vpf-where">${escapeHtml(dev.where)}</span>` : ''}
      </div>
      <pre class="vpf-message">${escapeHtml(dev.message)}</pre>
      ${dev.stack ? `<pre class="vpf-stack">${escapeHtml(dev.stack)}</pre>` : ''}
      <p class="vpf-hint">The page reloads when you save a fix.</p>
    </section>`;
}

/** The screen's markup, without its style: the server page and the browser add that. */
export function pageFallbackMarkup(fallback: PageFallback): string {
  const id = escapeHtml(fallback.id);
  const originIcon = fallback.origin === 'server' ? serverIcon : browserIcon;
  return `
<main class="vpf" ${PAGE_FALLBACK_ATTRIBUTE}>
  <div class="vpf-card">
    <div class="vpf-head">
      <span class="vpf-alert">${warningIcon}</span>
      <div>
        <div class="vpf-title">
          <h1>This page couldn't load</h1>
          <span class="vpf-marks">
            <span class="vpf-pill vpf-status">${fallback.status}</span>
            <span class="vpf-pill">${originIcon}${fallback.origin}</span>
          </span>
        </div>
        <p class="vpf-body">Something went wrong on our side. Try again, or go back home. If it keeps happening, send us the reference.</p>
        <div class="vpf-actions">
          <a class="vpf-button vpf-primary" href="${escapeHtml(fallback.url)}">${refreshIcon}Try again</a>
          <a class="vpf-button" href="/">${homeIcon}Go home</a>
        </div>
      </div>
    </div>
    <div class="vpf-reference">
      <span class="vpf-reference-id">${fingerprintIcon}Reference <code>${id}</code></span>
      <button type="button" class="vpf-copy" data-void-copy="${id}">${copyIcon}<span data-void-copy-label>Copy</span></button>
      <span class="vpf-time">${clockIcon}<time datetime="${fallback.time.toISOString()}">${formatTime(fallback.time)}</time></span>
    </div>${fallback.dev ? devPanel(fallback.dev) : ''}
  </div>
</main>`.trim();
}

/** The complete server document. `head` carries extra tags, such as the dev client. */
export function pageFallbackDocument(fallback: PageFallback, nonceAttr = '', head = ''): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${fallback.status}: This page couldn't load</title>
<style${nonceAttr}>body{margin:0}${PAGE_FALLBACK_STYLE}</style>${head}
</head>
<body>
${pageFallbackMarkup(fallback)}
<script${nonceAttr}>${copyScript}</script>
</body>
</html>`;
}

const IGNORED_FRAME = /\/node_modules\/|\/@vite\/|\/@id\/|\/@fs\/|^node:|^native$|<anonymous>/;

/**
 * The project file at the top of the stack, relative to the project: a Vite dev URL path in
 * the browser, or a file path under `projectRoot` on the server.
 */
function failedFile(stack: string, projectRoot: string | undefined): string | undefined {
  for (const line of stack.split('\n')) {
    const location = /\(?((?:[a-z]+:\/\/[^/]+)?[^\s()]+?):\d+:\d+\)?\s*$/i.exec(line.trim())?.[1];
    if (!location || IGNORED_FRAME.test(location)) {
      continue;
    }
    // Firefox and Safari write frames as `name@url`.
    let path = location
      .replace(/^[^@]*@(?=[a-z]+:\/\/)/i, '')
      .replace(/^file:\/\//, '')
      .replaceAll('\\', '/');
    if (/^[a-z]+:\/\//i.test(path)) {
      path = new URL(path).pathname;
    } else if (projectRoot) {
      const root = projectRoot.replaceAll('\\', '/').replace(/\/?$/, '/');
      if (!path.startsWith(root)) {
        continue;
      }
      path = path.slice(root.length);
    }
    return path.replace(/^\/+/, '').replace(/\?.*$/, '');
  }
  return undefined;
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message ? `${error.name}: ${error.message}` : error.name;
  }
  try {
    return String(error);
  } catch {
    // A null-prototype object has no string form; the screen must still render.
    return 'A value that is not an Error was thrown';
  }
}

/**
 * What the dev panel shows for a failure: its message and each cause's, and the stack and
 * file of the innermost one, which is usually the code to fix. `stage` completes the
 * "<file> threw ..." line when known.
 */
export function pageFallbackDevDetail(
  error: unknown,
  stage?: string,
  projectRoot?: string,
): PageFallbackDevDetail {
  const messages = [describeError(error)];
  let failure = error;
  while (messages.length < 8 && failure instanceof Error && failure.cause !== undefined) {
    failure = failure.cause;
    messages.push(describeError(failure));
  }
  const message = messages.join('\nCaused by: ');
  if (!(failure instanceof Error) || typeof failure.stack !== 'string') {
    return { message };
  }
  // V8 starts the stack with the message, which the panel already shows.
  const own = describeError(failure);
  const stack = failure.stack.startsWith(own)
    ? failure.stack.slice(own.length).replace(/^\n/, '')
    : failure.stack;
  const file = failedFile(stack, projectRoot);
  return {
    ...(file && { where: `${file} ${stage ?? 'threw'}` }),
    message,
    ...(stack && { stack }),
  };
}
