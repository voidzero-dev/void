import { useCallback, useContext, useEffect, useMemo, useRef } from 'react';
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
  observeLinkVisible,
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
import { useNavigation } from './use-navigation.ts';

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
  return useMatchedLinkStatus(status);
}

/** Keeps one object per status value so memoized children and effects skip unchanged updates. */
function useMatchedLinkStatus(match: LinkStatusMatch): LinkStatus {
  const { current, active } = match;
  const pending = match.pending(useNavigation());
  return useMemo(() => ({ current, active, pending }), [active, current, pending]);
}

function LinkContent({
  match,
  render,
}: {
  match: LinkStatusMatch;
  render: (status: LinkStatus) => JSX.Element;
}): JSX.Element {
  const status = useMatchedLinkStatus(match);
  return useMemo(() => render(status), [render, status]);
}

export function Link({
  href,
  method = 'GET',
  data,
  preserveScroll = false,
  preserveState = false,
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
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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

  const doPrefetch = useCallback(
    () => prefetchLink(router, link.href, cacheFor),
    [cacheFor, link.href, router],
  );

  useEffect(() => {
    if (strategies.length === 0) {
      return;
    }

    if (strategies.includes('mount')) {
      doPrefetch();
    }

    const stopObserving =
      strategies.includes('visible') && elementRef.current
        ? observeLinkVisible(elementRef.current, doPrefetch)
        : null;

    return () => {
      if (hoverTimerRef.current) {
        clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
      stopObserving?.();
    };
  }, [doPrefetch, strategies]);

  // One memo builds only the handlers the strategies need, as a page can render many Links.
  const eventHandlers = useMemo(() => {
    const handlers: LinkEventHandlers = {
      onClick: (event: MouseEvent) => {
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
        });
      },
      onFocus: onFocusProp,
      onMouseDown: onMouseDownProp,
      onMouseEnter: onMouseEnterProp,
      onMouseLeave: onMouseLeaveProp,
      onTouchStart: onTouchStartProp,
    };

    const hover = strategies.includes('hover');
    const click = strategies.includes('click');
    if (hover) {
      handlers.onMouseEnter = (event: MouseEvent) => {
        const callback: MouseEventHandler | undefined = onMouseEnterProp;
        callback?.(event);
        if (event.defaultPrevented) {
          return;
        }
        if (hoverTimerRef.current) {
          clearTimeout(hoverTimerRef.current);
        }
        hoverTimerRef.current = setTimeout(doPrefetch, hoverDelay);
      };
      handlers.onMouseLeave = (event: MouseEvent) => {
        const callback: MouseEventHandler | undefined = onMouseLeaveProp;
        callback?.(event);
        if (hoverTimerRef.current) {
          clearTimeout(hoverTimerRef.current);
          hoverTimerRef.current = null;
        }
      };
      handlers.onFocus = (event: FocusEvent) => {
        const callback: FocusEventHandler | undefined = onFocusProp;
        callback?.(event);
        if (!event.defaultPrevented) {
          doPrefetch();
        }
      };
    }
    if (click) {
      handlers.onMouseDown = (event: MouseEvent) => {
        const callback: MouseEventHandler | undefined = onMouseDownProp;
        callback?.(event);
        if (!event.defaultPrevented) {
          doPrefetch();
        }
      };
    }
    if (hover || click) {
      handlers.onTouchStart = (event: TouchEvent) => {
        const callback: TouchEventHandler | undefined = onTouchStartProp;
        callback?.(event);
        if (!event.defaultPrevented) {
          doPrefetch();
        }
      };
    }

    return handlers;
  }, [
    data,
    doPrefetch,
    hoverDelay,
    link,
    onClickProp,
    onFocusProp,
    onMouseDownProp,
    onMouseEnterProp,
    onMouseLeaveProp,
    onNavigate,
    onTouchStartProp,
    preserveScroll,
    preserveState,
    reloadDocument,
    replace,
    router,
    strategies,
    viewTransition,
  ]);

  const resolvedStyle = useMemo(
    () => ({
      touchAction: 'manipulation',
      ...style,
    }),
    [style],
  );

  return (
    <LinkContent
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
