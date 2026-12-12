import { isVoidActionError } from './action-result.ts';
import type { BoundaryManifest } from './boundary-plans.ts';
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

export function clientPageError(error: unknown, dev = false): PageError {
  if (isVoidActionError(error)) {
    return { status: error.status, message: error.message };
  }
  return {
    status: 500,
    message: dev && error instanceof Error ? error.message : 'Internal Server Error',
  };
}

export type TerminalPageErrorOptions = {
  /** The failure that left no boundary able to render. */
  error?: unknown;
  /** Show the failure's message and stack on the page. */
  dev?: boolean;
};

/**
 * Marks the terminal screen. Void's dev client reloads the page when a module changes
 * while it is shown, since the framework root it replaced cannot take updates.
 */
export const TERMINAL_PAGE_ERROR_ATTRIBUTE = 'data-void-page-error';

/** What the dev terminal screen shows for a failure, or null in production or without one. */
export function terminalPageErrorDetail(
  error: unknown,
  dev: boolean | undefined,
): { message: string; stack?: string } | null {
  if (!dev || error === undefined || error === null) {
    return null;
  }
  try {
    if (!(error instanceof Error)) {
      return { message: String(error) };
    }
    const message = error.message ? `${error.name}: ${error.message}` : error.name;
    // V8 starts the stack with the message, which the screen already shows.
    const stack =
      typeof error.stack === 'string' && error.stack.startsWith(message)
        ? error.stack.slice(message.length).replace(/^\n/, '')
        : error.stack;
    return typeof stack === 'string' && stack ? { message, stack } : { message };
  } catch {
    // Diagnostics must not prevent the terminal recovery links from rendering.
    return null;
  }
}

/** Terminal recovery cannot depend on the failed adapter, imports, or component tree. */
export function showTerminalPageError(
  url: string = window.location.href,
  { error, dev }: TerminalPageErrorOptions = {},
): void {
  if (error !== undefined) {
    // Adapters that hand failures here (React's onUncaughtError, Vue's errorHandler)
    // replace the framework's own reporting.
    console.error(error);
  }
  const target = new URL(url, window.location.href);
  if (!isSameOrigin(target, window.location.origin)) {
    throw new Error('Invalid error page destination');
  }
  try {
    history.replaceState(history.state, '', target.href);
  } catch {
    /* Keep the recovery links usable if history is unavailable. */
  }
  const main = document.createElement('main');
  main.setAttribute(TERMINAL_PAGE_ERROR_ATTRIBUTE, '');
  const heading = document.createElement('h1');
  heading.textContent = 'Something went wrong';
  // oxlint-disable-next-line unicorn/prefer-dom-node-append -- Workers types give append a different signature.
  main.appendChild(heading);
  const detail = terminalPageErrorDetail(error, dev);
  if (detail) {
    const message = document.createElement('p');
    message.textContent = detail.message;
    message.style.cssText = 'font-weight:600;white-space:pre-wrap';
    // oxlint-disable-next-line unicorn/prefer-dom-node-append -- Workers types give append a different signature.
    main.appendChild(message);
    if (detail.stack) {
      const stack = document.createElement('pre');
      stack.textContent = detail.stack;
      stack.style.cssText =
        'overflow:auto;font-size:0.85em;padding:1rem;background:rgba(127,127,127,0.12)';
      // oxlint-disable-next-line unicorn/prefer-dom-node-append -- Workers types give append a different signature.
      main.appendChild(stack);
    }
    const hint = document.createElement('p');
    hint.textContent = 'The page reloads when you save a fix.';
    // oxlint-disable-next-line unicorn/prefer-dom-node-append -- Workers types give append a different signature.
    main.appendChild(hint);
  }
  for (const [label, href] of [
    ['Try again', target.href],
    ['Go home', '/'],
  ]) {
    const link = document.createElement('a');
    link.textContent = label;
    link.href = href;
    link.style.marginRight = '1rem';
    // oxlint-disable-next-line unicorn/prefer-dom-node-append -- Workers types give append a different signature.
    main.appendChild(link);
  }
  main.style.cssText = 'font-family:system-ui,sans-serif;padding:2rem';
  document.body.replaceChildren(main);
}
