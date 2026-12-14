import type { PageError } from './types.ts';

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

/** Copies the reference. Kept as source so the server page can inline it. */
export const PAGE_FALLBACK_COPY_SCRIPT = `document.querySelectorAll("[data-void-copy]").forEach(function(b){b.addEventListener("click",function(){var l=b.querySelector("[data-void-copy-label]");navigator.clipboard.writeText(b.getAttribute("data-void-copy")).then(function(){if(l)l.textContent="Copied"},function(){})})})`;

const icon = (paths: string): string =>
  `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

const ICONS = {
  warning: icon(
    '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  ),
  server: icon(
    '<rect width="20" height="8" x="2" y="2" rx="2"/><rect width="20" height="8" x="2" y="14" rx="2"/><path d="M6 6h.01"/><path d="M6 18h.01"/>',
  ),
  browser: icon(
    '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M2 8h20"/><path d="M6 4v4"/><path d="M10 4v4"/>',
  ),
  refresh: icon(
    '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
  ),
  home: icon(
    '<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  ),
  fingerprint: icon(
    '<path d="M12 10a2 2 0 0 0-2 2c0 1.02-.1 2.51-.26 4"/><path d="M14 13.12c0 2.38 0 6.38-1 8.88"/><path d="M17.29 21.02c.12-.6.43-2.3.5-3.02"/><path d="M2 12a10 10 0 0 1 18-6"/><path d="M2 16h.01"/><path d="M21.8 16c.2-2 .131-5.354 0-6"/><path d="M5 19.5C5.5 18 6 15 6 12a6 6 0 0 1 .34-2"/><path d="M8.65 22c.21-.66.45-1.32.57-2"/><path d="M9 6.8a6 6 0 0 1 9 5.2v2"/>',
  ),
  copy: icon(
    '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  ),
  clock: icon('<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>'),
};

export const PAGE_FALLBACK_STYLE = `
.vpf{--vpf-bg:#fafafa;--vpf-card:#fff;--vpf-fg:#18181b;--vpf-muted:#71717a;--vpf-line:#e4e4e7;--vpf-red:#dc2626;--vpf-red-soft:#fee2e2;--vpf-pill:#f4f4f5;--vpf-primary:#18181b;--vpf-primary-fg:#fafafa;--vpf-code:#f4f4f5;color-scheme:light dark;box-sizing:border-box;min-height:100vh;margin:0;padding:24px;display:flex;align-items:center;justify-content:center;background:var(--vpf-bg);color:var(--vpf-fg);font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;text-align:left}
@media (prefers-color-scheme:dark){.vpf{--vpf-bg:#09090b;--vpf-card:#18181b;--vpf-fg:#fafafa;--vpf-muted:#a1a1aa;--vpf-line:#27272a;--vpf-red:#f87171;--vpf-red-soft:rgba(248,113,113,.15);--vpf-pill:#27272a;--vpf-primary:#fafafa;--vpf-primary-fg:#18181b;--vpf-code:#27272a}}
.vpf *{box-sizing:border-box}
.vpf svg{flex:none}
.vpf-card{width:100%;max-width:560px;padding:32px;border:1px solid var(--vpf-line);border-radius:16px;background:var(--vpf-card);box-shadow:0 1px 2px rgba(0,0,0,.04),0 8px 24px rgba(0,0,0,.04)}
.vpf-marks{display:flex;align-items:center;gap:8px;margin-bottom:20px}
.vpf-alert{display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;margin-right:4px;border-radius:999px;background:var(--vpf-red-soft);color:var(--vpf-red)}
.vpf-alert svg{width:20px;height:20px}
.vpf-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 10px;border-radius:999px;background:var(--vpf-pill);color:var(--vpf-muted);font-size:12px;font-weight:600;line-height:20px}
.vpf-pill svg{width:13px;height:13px}
.vpf-status{background:var(--vpf-red-soft);color:var(--vpf-red);font-variant-numeric:tabular-nums}
.vpf h1{margin:0 0 8px;font-size:22px;line-height:1.3;font-weight:650;letter-spacing:-.01em}
.vpf-body{margin:0 0 24px;color:var(--vpf-muted)}
.vpf-actions{display:flex;flex-wrap:wrap;gap:8px}
.vpf-button{display:inline-flex;align-items:center;gap:8px;padding:8px 14px;border:1px solid var(--vpf-line);border-radius:10px;color:var(--vpf-fg);font-size:14px;font-weight:550;text-decoration:none;background:transparent}
.vpf-button:hover{background:var(--vpf-pill)}
.vpf-primary{border-color:var(--vpf-primary);background:var(--vpf-primary);color:var(--vpf-primary-fg)}
.vpf-primary:hover{background:var(--vpf-primary);opacity:.88}
.vpf-reference{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin-top:24px;padding-top:16px;border-top:1px solid var(--vpf-line);color:var(--vpf-muted);font-size:13px}
.vpf-reference-id{display:inline-flex;align-items:center;gap:6px}
.vpf code,.vpf pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.vpf-reference code{padding:1px 6px;border-radius:6px;background:var(--vpf-code);color:var(--vpf-fg);font-size:12px}
.vpf-copy{display:inline-flex;align-items:center;gap:4px;padding:2px 6px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;cursor:pointer}
.vpf-copy:hover{background:var(--vpf-pill);color:var(--vpf-fg)}
.vpf-copy svg{width:13px;height:13px}
.vpf-time{display:inline-flex;align-items:center;gap:6px;margin-left:auto;font-variant-numeric:tabular-nums}
.vpf-time svg{width:13px;height:13px}
.vpf-dev{margin-top:20px;border:1px dashed var(--vpf-line);border-radius:12px;padding:14px 16px;font-size:13px}
.vpf-dev-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px;color:var(--vpf-muted)}
.vpf-tag{padding:1px 8px;border-radius:999px;background:var(--vpf-pill);color:var(--vpf-muted);font-size:11px;font-weight:650;letter-spacing:.04em;text-transform:uppercase}
.vpf-where{color:var(--vpf-fg);font-weight:550}
.vpf pre{margin:10px 0 0;white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.6}
.vpf-message{color:var(--vpf-red);font-weight:600}
.vpf-stack{max-height:280px;overflow:auto;color:var(--vpf-muted)}
.vpf-hint{margin:10px 0 0;color:var(--vpf-muted)}
`;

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

/** The screen's markup, without its style: the server page and the browser add that. */
export function pageFallbackMarkup(fallback: PageFallback): string {
  const id = escapeHtml(fallback.id);
  const dev = fallback.dev;
  const devPanel = dev
    ? `<section class="vpf-dev"><div class="vpf-dev-head"><span class="vpf-tag">dev only</span>${dev.where ? `<span class="vpf-where">${escapeHtml(dev.where)}</span>` : ''}</div><pre class="vpf-message">${escapeHtml(dev.message)}</pre>${dev.stack ? `<pre class="vpf-stack">${escapeHtml(dev.stack)}</pre>` : ''}<p class="vpf-hint">The page reloads when you save a fix.</p></section>`
    : '';
  return `<main class="vpf" ${PAGE_FALLBACK_ATTRIBUTE}><div class="vpf-card"><div class="vpf-marks"><span class="vpf-alert">${ICONS.warning}</span><span class="vpf-pill vpf-status">${fallback.status}</span><span class="vpf-pill">${fallback.origin === 'server' ? ICONS.server : ICONS.browser}${fallback.origin}</span></div><h1>This page couldn't load</h1><p class="vpf-body">Something went wrong on our side. Try again, or go back home. If it keeps happening, send us the reference.</p><div class="vpf-actions"><a class="vpf-button vpf-primary" href="${escapeHtml(fallback.url)}">${ICONS.refresh}Try again</a><a class="vpf-button" href="/">${ICONS.home}Go home</a></div><div class="vpf-reference"><span class="vpf-reference-id">${ICONS.fingerprint}Reference <code>${id}</code></span><button type="button" class="vpf-copy" data-void-copy="${id}">${ICONS.copy}<span data-void-copy-label>Copy</span></button><span class="vpf-time">${ICONS.clock}<time datetime="${fallback.time.toISOString()}">${formatTime(fallback.time)}</time></span></div>${devPanel}</div></main>`;
}

/** The complete server document. `head` carries extra tags, such as the dev client. */
export function pageFallbackDocument(fallback: PageFallback, nonceAttr = '', head = ''): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${fallback.status}: This page couldn't load</title><style${nonceAttr}>body{margin:0}${PAGE_FALLBACK_STYLE}</style>${head}</head><body>${pageFallbackMarkup(fallback)}<script${nonceAttr}>${PAGE_FALLBACK_COPY_SCRIPT}</script></body></html>`;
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
