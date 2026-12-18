import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  splitProps,
  useContext,
} from 'solid-js';
import type { Accessor, JSX } from 'solid-js';
import {
  handleLinkClick,
  getLinkStatus,
  linkStatusAttributes,
  linkStatusEquals,
  getResolvedLinkStatus,
  linkPrefetchStrategies,
  createLinkIntentPrefetch,
  resolveLinkPrefetchUrl,
  setupLinkPrefetch,
  prefetchLink,
  resolveLink,
} from 'void/pages-client';
import type { BaseLinkProps, LinkStatus, LinkStatusOptions } from 'void/pages-client';
import { NavigationContext, RouterContext } from './context.ts';

type CommonProps = BaseLinkProps & {
  children?: JSX.Element | ((status: LinkStatus) => JSX.Element);
};

export type LinkProps = CommonProps &
  Omit<JSX.AnchorHTMLAttributes<HTMLAnchorElement>, keyof CommonProps> &
  Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, keyof CommonProps>;

function mergeStyle(style: JSX.CSSProperties | string | undefined): JSX.CSSProperties | string {
  if (typeof style === 'string') {
    return `touch-action: manipulation; ${style}`;
  }
  return {
    touchAction: 'manipulation',
    ...style,
  } as JSX.CSSProperties;
}

function callHandler(handler: unknown, event: Event): void {
  if (Array.isArray(handler)) {
    const [fn, data] = handler as Array<unknown>;
    if (typeof fn === 'function') {
      (fn as (data: unknown, event: Event) => void)(data, event);
    }
  } else if (typeof handler === 'function') {
    (handler as (event: Event) => void)(event);
  }
}

export function useLinkStatus(
  href: BaseLinkProps['href'] | Accessor<BaseLinkProps['href']>,
  options: LinkStatusOptions | Accessor<LinkStatusOptions> = {},
): Accessor<LinkStatus> {
  const router = useContext(RouterContext);
  const navigation = useContext(NavigationContext);
  return createMemo(
    () =>
      getLinkStatus(
        router,
        navigation?.(),
        typeof href === 'function' ? href() : href,
        typeof options === 'function' ? options() : options,
      ),
    undefined,
    { equals: linkStatusEquals },
  );
}

export function Link(props: LinkProps): JSX.Element {
  const [local, rest] = splitProps(props, [
    'href',
    'method',
    'data',
    'preserveScroll',
    'preserveState',
    'replace',
    'reloadDocument',
    'viewTransition',
    'prefetch',
    'cacheFor',
    'activeMatch',
    'onNavigate',
    'children',
    'style',
    'onClick',
    'onMouseEnter',
    'onMouseLeave',
    'onFocus',
    'onMouseDown',
    'onTouchStart',
  ]);
  const router = useContext(RouterContext);
  const navigation = useContext(NavigationContext);

  const link = createMemo(() => resolveLink(local));
  const strategies = createMemo(() =>
    linkPrefetchStrategies(local, link(), router?._prefetchDefaultStrategy),
  );
  const resolvedStyle = createMemo(() => mergeStyle(local.style));
  const status = createMemo(
    () => getResolvedLinkStatus(router, navigation?.(), link(), local.activeMatch),
    undefined,
    { equals: linkStatusEquals },
  );
  const attributes = createMemo(() => linkStatusAttributes(status()));
  function content(): JSX.Element {
    const children = local.children;
    // Solid passes <Show>, <For>, and lazy components as zero-argument accessors,
    // which JSX.Element already allows. Like <Show>, only call a function that
    // takes an argument, so those children are not rebuilt on status changes.
    if (typeof children === 'function' && children.length > 0) {
      return children(status());
    }
    return children as JSX.Element;
  }

  const prefetchHref = createMemo(() =>
    strategies().length ? resolveLinkPrefetchUrl(router, link().href) : undefined,
  );

  function onClick(event: MouseEvent) {
    callHandler(local.onClick, event);
    handleLinkClick(event, router, link(), local);
  }

  const requestPrefetch = () => prefetchLink(router, prefetchHref(), local.cacheFor);
  const intentPrefetch = createLinkIntentPrefetch(router?._hoverDelay ?? 75);
  const [element, setElement] = createSignal<HTMLElement>();

  function onMouseEnter(event: MouseEvent) {
    callHandler(local.onMouseEnter, event);
    if (event.defaultPrevented) {
      return;
    }
    intentPrefetch.startHover(requestPrefetch);
  }

  function onMouseLeave(event: MouseEvent) {
    callHandler(local.onMouseLeave, event);
    intentPrefetch.cancelHover();
  }

  function onFocus(event: FocusEvent) {
    callHandler(local.onFocus, event);
    if (!event.defaultPrevented) {
      intentPrefetch.request(requestPrefetch);
    }
  }

  function onMouseDown(event: MouseEvent) {
    callHandler(local.onMouseDown, event);
    if (!event.defaultPrevented) {
      intentPrefetch.request(requestPrefetch);
    }
  }

  function onTouchStart(event: TouchEvent) {
    callHandler(local.onTouchStart, event);
    if (!event.defaultPrevented) {
      intentPrefetch.request(requestPrefetch);
    }
  }

  createEffect(() => {
    onCleanup(
      setupLinkPrefetch({
        element: element(),
        router,
        href: prefetchHref(),
        cacheFor: local.cacheFor,
        strategies: strategies(),
        intentPrefetch,
      }),
    );
  });

  const eventHandlers = createMemo(() => {
    const handlers = {
      onClick,
      onFocus: local.onFocus,
      onMouseDown: local.onMouseDown,
      onMouseEnter: local.onMouseEnter,
      onMouseLeave: local.onMouseLeave,
      onTouchStart: local.onTouchStart,
    };

    if (strategies().includes('hover')) {
      handlers.onMouseEnter = onMouseEnter;
      handlers.onMouseLeave = onMouseLeave;
      handlers.onFocus = onFocus;
      handlers.onTouchStart = onTouchStart;
      // Pressing is intent too: it beats the hover delay, and Safari doesn't focus clicked links.
      handlers.onMouseDown = onMouseDown;
    }

    if (strategies().includes('click')) {
      handlers.onMouseDown = onMouseDown;
      handlers.onTouchStart = onTouchStart;
    }

    return handlers;
  });

  return (
    <>
      {link().isGet ? (
        <a
          ref={setElement}
          href={link().href}
          {...attributes()}
          {...rest}
          style={resolvedStyle()}
          {...eventHandlers()}
        >
          {content()}
        </a>
      ) : (
        <button
          ref={setElement}
          type="button"
          {...attributes()}
          {...rest}
          style={resolvedStyle()}
          {...eventHandlers()}
        >
          {content()}
        </button>
      )}
    </>
  );
}
