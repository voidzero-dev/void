import { isVoidActionError } from './action-result.ts';
import type { BoundaryManifest } from './boundary-plans.ts';
import { httpExceptionMessage, isRecoverableHttpException } from './http-exception.ts';
import { newPageErrorId } from './page-error.ts';
import { pageFallbackDevDetail, pageFallbackMarkup } from './page-fallback/index.ts';
import { PAGE_FALLBACK_STYLE } from './page-fallback/style.ts';
import { pageNonce } from './page-nonce.ts';
import type { PageError } from './types.ts';
import { isSameOrigin } from './url.ts';

export type ClientPageBoundary<Component = unknown> = {
  id: string;
  key: string;
  depth: number;
  load: () => Promise<{ default: Component }>;
};
export function pageBoundarySlots<Component>(
  manifest: BoundaryManifest | undefined,
  component: string,
  components: Record<string, () => Promise<{ default: Component }>>,
): Array<ClientPageBoundary<Component>> {
  if (!manifest) {
    return [];
  }
  const current = manifest.plans[component];
  const source = current?.source ?? component;
  return (manifest.pages[source]?.catches ?? [])
    .filter((c) => {
      const plan = manifest.plans[c.plan];
      return (
        !current ||
        (current.kind === 'not-found'
          ? plan.directory.length <= current.directory.length
          : plan.directory.length < current.directory.length)
      );
    })
    .map((c) => ({
      id: c.plan,
      key: manifest.plans[c.plan].componentId,
      depth: Math.min(c.depth, current?.layouts.length ?? Infinity),
      load: components[c.plan],
    }));
}

function clientPageError(error: unknown, dev: boolean): PageError {
  const stack = dev && error instanceof Error && error.stack ? { stack: error.stack } : undefined;
  // An action error is the server's answer, rethrown by the action call.
  if (isVoidActionError(error)) {
    return {
      status: error.status,
      message: error.message,
      id: newPageErrorId(),
      origin: 'server',
      ...stack,
    };
  }
  const recoverable = isRecoverableHttpException(error);
  return {
    status: recoverable ? error.status : 500,
    message: recoverable
      ? httpExceptionMessage(error)
      : dev && error instanceof Error
        ? error.message
        : 'Internal Server Error',
    id: newPageErrorId(),
    origin: 'browser',
    ...stack,
  };
}

const reportedErrors = new WeakMap<object, PageError>();

/**
 * The value `reportError()` receives: the failure with `pageErrorId` on it, or an Error that
 * carries the id with the failure as its `cause` when the failure can't take the property,
 * such as a primitive or a frozen error.
 */
function withPageErrorId(error: unknown, id: string): object {
  if (typeof error === 'object' && error !== null) {
    try {
      (error as { pageErrorId?: string }).pageErrorId = id;
      return error;
    } catch {
      // Frozen, sealed, or a proxy that refuses the property.
    }
  }
  let message: string;
  try {
    message = error instanceof Error ? error.message : String(error);
  } catch {
    message = 'A value that is not an Error was thrown';
  }
  return Object.assign(new Error(message, { cause: error }), { pageErrorId: id });
}

/**
 * Builds the `PageError` for a failure caught in the browser and passes the failure to
 * `reportError()`, with the id on it as `pageErrorId`, so the reference on the error page
 * matches what the app's reporting sees. Reports each error object once.
 */
export function reportPageError(error: unknown, dev = false): PageError {
  const key = typeof error === 'object' && error !== null ? error : undefined;
  let pageError = key && reportedErrors.get(key);
  if (!pageError) {
    pageError = clientPageError(error, dev);
    if (key) {
      reportedErrors.set(key, pageError);
    }
    reportError(withPageErrorId(error, pageError.id));
  }
  return pageError;
}

export type TerminalPageErrorOptions = {
  /** The failure that left no boundary able to render. */
  error?: unknown;
  /** Show the failure's message and stack on the page. */
  dev?: boolean | undefined;
  /** Completes the dev panel's "<file> ..." line. Defaults to a render failure. */
  stage?: string | undefined;
};

/** Terminal recovery cannot depend on the failed adapter, imports, or component tree. */
export function showTerminalPageError(
  url: string = window.location.href,
  { error, dev = false, stage = 'threw during render' }: TerminalPageErrorOptions = {},
): void {
  // Adapters that hand failures here (React's onUncaughtError, Vue's errorHandler)
  // replace the framework's own reporting.
  const pageError = error === undefined ? clientPageError(error, dev) : reportPageError(error, dev);
  const target = new URL(url, window.location.href);
  if (!isSameOrigin(target, window.location.origin)) {
    throw new Error('Invalid error page destination');
  }
  try {
    history.replaceState(history.state, '', target.href);
  } catch {
    /* Keep the recovery links usable if history is unavailable. */
  }
  const style = document.createElement('style');
  // A strict CSP lets an inline style apply only with the page's nonce.
  const nonce = pageNonce();
  if (nonce) {
    style.nonce = nonce;
  }
  style.textContent = `body{margin:0}${PAGE_FALLBACK_STYLE}`;
  const template = document.createElement('template');
  template.innerHTML = pageFallbackMarkup({
    status: pageError.status,
    origin: pageError.origin,
    id: pageError.id,
    url: target.href,
    time: new Date(),
    ...(dev && error !== undefined && { dev: pageFallbackDevDetail(error, stage) }),
  });
  if (target.hash) {
    // A link to the current URL with a fragment only scrolls, so "Try again" would do nothing.
    template.content.querySelector('.vpf-primary')?.addEventListener('click', (event) => {
      event.preventDefault();
      window.location.reload();
    });
  }
  for (const button of template.content.querySelectorAll('[data-void-copy]')) {
    button.addEventListener('click', () => {
      const label = button.querySelector('[data-void-copy-label]');
      // Plain HTTP away from localhost has no clipboard API: select the reference instead.
      const select = () => {
        const reference = button.closest('.vpf-reference')?.querySelector('code');
        if (reference) {
          getSelection()?.selectAllChildren(reference);
          if (label) {
            label.textContent = 'Selected';
          }
        }
      };
      if (!(navigator.clipboard as Clipboard | undefined)) {
        select();
        return;
      }
      navigator.clipboard.writeText(pageError.id).then(() => {
        if (label) {
          label.textContent = 'Copied';
        }
      }, select);
    });
  }
  document.body.replaceChildren(style, template.content);
}
