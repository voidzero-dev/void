import { useCallback, useContext, useLayoutEffect, useMemo, useRef } from 'react';
import type { JSX, ReactNode } from 'react';
import type {
  MouseEvent,
  MouseEventHandler,
  HTMLAttributes,
  FocusEventHandler,
  TouchEventHandler,
  TouchEvent,
  FocusEvent,
  AnchorHTMLAttributes,
  ButtonHTMLAttributes,
} from 'react';
import {
  handleLinkClick,
  linkStatusAttributes,
  matchResolvedLink,
  linkPrefetchStrategies,
  createLinkIntentPrefetch,
  resolveLinkPrefetchUrl,
  setupLinkPrefetch,
  prefetchLink,
  resolveLink,
} from 'void/pages-client';
import type {
  BaseLinkProps,
  LinkStatus,
  LinkStatusMatch,
  LinkStatusOptions,
} from 'void/pages-client';
import { RouterContext } from './context.ts';
import { useNavigation, useNavigationSelection, useNavigationStore } from './use-navigation.ts';

type CommonProps = BaseLinkProps & {
  children?: ReactNode | ((status: LinkStatus) => ReactNode);
};

export type LinkProps = CommonProps &
  Omit<AnchorHTMLAttributes<HTMLAnchorElement>, keyof CommonProps> &
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, keyof CommonProps>;

type LinkEventHandlers = Pick<
  HTMLAttributes<HTMLElement>,
  'onClick' | 'onFocus' | 'onMouseDown' | 'onMouseEnter' | 'onMouseLeave' | 'onTouchStart'
>;

export function useLinkStatus(
  href: BaseLinkProps['href'],
  { method, data, activeMatch }: LinkStatusOptions = {},
): LinkStatus {
  const router = useContext(RouterContext);
  const status = useMemo(
    () => matchResolvedLink(router, resolveLink({ href, method, data }), activeMatch),
    [activeMatch, data, href, method, router],
  );
  return useStatus(status, status.pending(useNavigation()));
}

/** A visit can change only the Links to its destination, so the others shouldn't recheck. */
function useLinkPending(match: LinkStatusMatch): boolean {
  const store = useNavigationStore();
  const path = match.pendingPath;
  const subscribe = useCallback(
    (listener: () => void) =>
      path === undefined ? undefined : store.subscribePending(path, listener),
    [path, store],
  );
  return useNavigationSelection(store, subscribe, (navigation) => match.pending(navigation));
}

/** Keeps one object per status value so memoized children and effects skip unchanged updates. */
function useStatus(match: LinkStatusMatch, pending: boolean): LinkStatus {
  const { current, active } = match;
  return useMemo(() => ({ current, active, pending }), [active, current, pending]);
}

type LinkContentProps = {
  match: LinkStatusMatch;
  render: (status: LinkStatus) => JSX.Element;
};

function LinkContent({ match, render }: LinkContentProps): JSX.Element {
  const status = useStatus(match, useLinkPending(match));
  return useMemo(() => render(status), [render, status]);
}

/** Render-prop children can act on pending, so it must commit with the visit, as in hooks. */
function RenderPropLinkContent({ match, render }: LinkContentProps): JSX.Element {
  const status = useStatus(match, match.pending(useNavigation()));
  return useMemo(() => render(status), [render, status]);
}

export function Link({
  href,
  method = 'GET',
  data,
  preserveScroll = false,
  preserveState,
  replace = false,
  reloadDocument = false,
  viewTransition,
  prefetch,
  cacheFor,
  activeMatch,
  onNavigate,
  children,
  style,
  onClick: onClickProp,
  onMouseEnter: onMouseEnterProp,
  onMouseLeave: onMouseLeaveProp,
  onFocus: onFocusProp,
  onMouseDown: onMouseDownProp,
  onTouchStart: onTouchStartProp,
  ...rest
}: LinkProps): JSX.Element {
  const router = useContext(RouterContext);
  const elementRef = useRef<HTMLElement | null>(null);
  const setElementRef = useCallback((element: HTMLElement | null) => {
    elementRef.current = element;
  }, []);
  const link = useMemo(
    () => resolveLink({ href, method, data, prefetch, reloadDocument }),
    [data, href, method, prefetch, reloadDocument],
  );
  const { isGet } = link;
  const defaultStrategy = router?._prefetchDefaultStrategy;
  const strategies = useMemo(
    () => linkPrefetchStrategies({ prefetch, reloadDocument }, { isGet }, defaultStrategy),
    [defaultStrategy, isGet, prefetch, reloadDocument],
  );
  const statusMatch = useMemo(
    () => matchResolvedLink(router, link, activeMatch),
    [activeMatch, link, router],
  );
  const hoverDelay = router?._hoverDelay ?? 75;
  const prefetchHref = strategies.length ? resolveLinkPrefetchUrl(router, link.href) : undefined;
  const prefetchSource = router?._schedulePrefetch ?? router;
  const prefetchRouter = useRef(router);
  const requestPrefetch = useCallback(
    () => prefetchLink(router, prefetchHref, cacheFor),
    [cacheFor, prefetchHref, router],
  );
  const intentPrefetch = useMemo(() => {
    if (!prefetchSource || strategies.length === 0) {
      return;
    }
    return createLinkIntentPrefetch(hoverDelay);
  }, [hoverDelay, prefetchSource, strategies]);

  // Route updates replace the facade while keeping the same prefetch scheduler.
  useLayoutEffect(() => {
    prefetchRouter.current = router;
  }, [router]);

  const onClick = useCallback(
    (event: MouseEvent) => {
      const callback: MouseEventHandler | undefined = onClickProp;
      callback?.(event);
      handleLinkClick(event, router, link, {
        data,
        preserveScroll,
        preserveState,
        replace,
        reloadDocument,
        viewTransition,
        onNavigate,
        cacheFor,
      });
    },
    [
      cacheFor,
      data,
      link,
      onClickProp,
      onNavigate,
      preserveScroll,
      preserveState,
      reloadDocument,
      replace,
      router,
      viewTransition,
    ],
  );

  const onMouseEnter = useCallback(
    (event: MouseEvent) => {
      const callback: MouseEventHandler | undefined = onMouseEnterProp;
      callback?.(event);
      if (event.defaultPrevented) {
        return;
      }
      intentPrefetch?.startHover(requestPrefetch);
    },
    [intentPrefetch, onMouseEnterProp, requestPrefetch],
  );

  const onMouseLeave = useCallback(
    (event: MouseEvent) => {
      const callback: MouseEventHandler | undefined = onMouseLeaveProp;
      callback?.(event);
      intentPrefetch?.cancelHover();
    },
    [intentPrefetch, onMouseLeaveProp],
  );

  const onFocus = useCallback(
    (event: FocusEvent) => {
      const callback: FocusEventHandler | undefined = onFocusProp;
      callback?.(event);
      if (!event.defaultPrevented) {
        intentPrefetch?.request(requestPrefetch);
      }
    },
    [intentPrefetch, onFocusProp, requestPrefetch],
  );

  const onMouseDown = useCallback(
    (event: MouseEvent) => {
      const callback: MouseEventHandler | undefined = onMouseDownProp;
      callback?.(event);
      if (!event.defaultPrevented) {
        intentPrefetch?.request(requestPrefetch);
      }
    },
    [intentPrefetch, onMouseDownProp, requestPrefetch],
  );

  const onTouchStart = useCallback(
    (event: TouchEvent) => {
      const callback: TouchEventHandler | undefined = onTouchStartProp;
      callback?.(event);
      if (!event.defaultPrevented) {
        intentPrefetch?.request(requestPrefetch);
      }
    },
    [intentPrefetch, onTouchStartProp, requestPrefetch],
  );

  // Cancel outgoing link work during the DOM commit, before the router refills the queue.
  useLayoutEffect(() => {
    if (!intentPrefetch) {
      return;
    }

    return setupLinkPrefetch({
      element: elementRef.current,
      router: prefetchRouter.current,
      href: prefetchHref,
      cacheFor,
      strategies,
      intentPrefetch,
    });
  }, [cacheFor, intentPrefetch, prefetchHref, strategies]);

  const eventHandlers = useMemo(() => {
    const handlers: LinkEventHandlers = {
      onClick,
      onFocus: onFocusProp,
      onMouseDown: onMouseDownProp,
      onMouseEnter: onMouseEnterProp,
      onMouseLeave: onMouseLeaveProp,
      onTouchStart: onTouchStartProp,
    };

    if (strategies.includes('hover')) {
      handlers.onMouseEnter = onMouseEnter;
      handlers.onMouseLeave = onMouseLeave;
      handlers.onFocus = onFocus;
      handlers.onTouchStart = onTouchStart;
      // Pressing is intent too: it beats the hover delay, and Safari doesn't focus clicked links.
      handlers.onMouseDown = onMouseDown;
    }

    if (strategies.includes('click')) {
      handlers.onMouseDown = onMouseDown;
      handlers.onTouchStart = onTouchStart;
    }

    return handlers;
  }, [
    onClick,
    onFocus,
    onFocusProp,
    onMouseDown,
    onMouseDownProp,
    onMouseEnter,
    onMouseEnterProp,
    onMouseLeave,
    onMouseLeaveProp,
    onTouchStart,
    onTouchStartProp,
    strategies,
  ]);

  const resolvedStyle = useMemo(
    () => ({
      touchAction: 'manipulation',
      ...style,
    }),
    [style],
  );

  const Content = typeof children === 'function' ? RenderPropLinkContent : LinkContent;

  return (
    <Content
      match={statusMatch}
      render={(status) => {
        const attributes = linkStatusAttributes(status);
        const content = typeof children === 'function' ? children(status) : children;
        if (link.isGet) {
          return (
            <a
              ref={setElementRef}
              href={link.href}
              style={resolvedStyle}
              {...attributes}
              {...rest}
              {...eventHandlers}
            >
              {content}
            </a>
          );
        }

        return (
          <button
            ref={setElementRef}
            type="button"
            style={resolvedStyle}
            {...attributes}
            {...rest}
            {...eventHandlers}
          >
            {content}
          </button>
        );
      }}
    />
  );
}
