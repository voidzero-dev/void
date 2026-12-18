import {
  handleLinkClick,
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
import type {
  BaseLinkProps,
  LinkActiveMatch,
  LinkNavigateEvent,
  LinkPrefetchValue,
  LinkStatus,
  NavigationState,
  VoidRouter,
} from 'void/pages-client';
import type { Href } from 'void/routes';
import { computed, defineComponent, h, inject, ref, watchPostEffect } from 'vue';
import type {
  AnchorHTMLAttributes,
  ButtonHTMLAttributes,
  DefineSetupFnComponent,
  ExtractPublicPropTypes,
  PropType,
  SlotsType,
} from 'vue';

type LinkMethod = NonNullable<BaseLinkProps['method']>;

// Attributes and listeners fall through to the rendered <a> or <button>.
type LinkProps = BaseLinkProps &
  Omit<AnchorHTMLAttributes, keyof BaseLinkProps> &
  Omit<ButtonHTMLAttributes, keyof BaseLinkProps>;

type LinkEventHandlers = Pick<
  AnchorHTMLAttributes,
  'onClick' | 'onMouseenter' | 'onMouseleave' | 'onFocus' | 'onTouchstart' | 'onMousedown'
>;

const linkPropOptions = {
  href: { type: String as PropType<Href>, required: true },
  method: { type: String as PropType<LinkMethod>, default: 'GET' },
  data: { type: Object as PropType<Record<string, unknown>>, default: undefined },
  preserveScroll: { type: Boolean, default: false },
  // Unset follows the page-identity rule; Vue would otherwise cast an absent Boolean to false.
  preserveState: { type: Boolean, default: undefined },
  replace: { type: Boolean, default: false },
  reloadDocument: { type: Boolean, default: false },
  viewTransition: { type: Boolean, default: undefined },
  onNavigate: {
    type: Function as PropType<(event: LinkNavigateEvent) => void>,
    default: undefined,
  },
  // undefined, not false: an omitted prop uses the app default.
  prefetch: {
    type: [Boolean, String, Array] as PropType<LinkPrefetchValue>,
    default: undefined,
  },
  cacheFor: {
    type: [Number, String, Array] as PropType<number | string | [string, string]>,
    default: undefined,
  },
  activeMatch: { type: String as PropType<LinkActiveMatch>, default: undefined },
} as const;

// isolatedDeclarations needs the public props written out. This fails to compile if
// the runtime props above drift from the shared Link props.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const linkPropsMatchRuntime: Same<
  ExtractPublicPropTypes<typeof linkPropOptions>,
  BaseLinkProps
> = true;
void linkPropsMatchRuntime;

function callHandler(handler: unknown, event: Event): void {
  if (Array.isArray(handler)) {
    for (const fn of handler as Array<unknown>) {
      if (typeof fn === 'function') {
        (fn as (event: Event) => void)(event);
      }
    }
  } else if (typeof handler === 'function') {
    (handler as (event: Event) => void)(event);
  }
}

const LinkComponent = defineComponent({
  name: 'Link',
  props: linkPropOptions,
  slots: Object as SlotsType<{ default: LinkStatus }>,
  setup(props, { slots, attrs }) {
    const router = inject<VoidRouter | null>('__void_router', null);
    const navigation = inject<NavigationState | null>('__void_navigation', null);
    const elRef = ref<HTMLElement | null>(null);
    const link = computed(() => resolveLink(props));
    const strategies = computed(() =>
      linkPrefetchStrategies(props, link.value, router?._prefetchDefaultStrategy),
    );
    const prefetchHref = computed(() =>
      strategies.value.length ? resolveLinkPrefetchUrl(router, link.value.href) : undefined,
    );
    // Keep the previous object for an equal status so the render skips unchanged updates.
    const status = computed<LinkStatus>((previous) => {
      const next = getResolvedLinkStatus(router, navigation, link.value, props.activeMatch);
      return previous && linkStatusEquals(previous, next) ? previous : next;
    });

    function onClick(e: MouseEvent) {
      callHandler(attrs.onClick, e);
      handleLinkClick(e, router, link.value, props);
    }

    const requestPrefetch = () => prefetchLink(router, prefetchHref.value, props.cacheFor);
    const intentPrefetch = createLinkIntentPrefetch(router?._hoverDelay ?? 75);

    function onMouseEnter(e: MouseEvent) {
      callHandler(attrs.onMouseenter ?? attrs.onMouseEnter, e);
      if (e.defaultPrevented) {
        return;
      }
      intentPrefetch.startHover(requestPrefetch);
    }

    function onMouseLeave(e: MouseEvent) {
      callHandler(attrs.onMouseleave ?? attrs.onMouseLeave, e);
      intentPrefetch.cancelHover();
    }

    function onFocus(e: FocusEvent) {
      callHandler(attrs.onFocus, e);
      if (!e.defaultPrevented) {
        intentPrefetch.request(requestPrefetch);
      }
    }

    function onMouseDown(e: MouseEvent) {
      callHandler(attrs.onMousedown ?? attrs.onMouseDown, e);
      if (!e.defaultPrevented) {
        intentPrefetch.request(requestPrefetch);
      }
    }

    function onTouchStart(e: TouchEvent) {
      callHandler(attrs.onTouchstart ?? attrs.onTouchStart, e);
      if (!e.defaultPrevented) {
        intentPrefetch.request(requestPrefetch);
      }
    }

    watchPostEffect((onCleanup) => {
      onCleanup(
        setupLinkPrefetch({
          element: elRef.value,
          router,
          href: prefetchHref.value,
          cacheFor: props.cacheFor,
          strategies: strategies.value,
          intentPrefetch,
        }),
      );
    });

    return () => {
      const { href, isGet } = link.value;
      const tag = isGet ? 'a' : 'button';

      const eventHandlers: LinkEventHandlers = { onClick };

      if (strategies.value.includes('hover')) {
        eventHandlers.onMouseenter = onMouseEnter;
        eventHandlers.onMouseleave = onMouseLeave;
        eventHandlers.onFocus = onFocus;
        eventHandlers.onTouchstart = onTouchStart;
        // Pressing is intent too: it beats the hover delay, and Safari doesn't focus clicked links.
        eventHandlers.onMousedown = onMouseDown;
      }

      if (strategies.value.includes('click')) {
        eventHandlers.onMousedown = onMouseDown;
        eventHandlers.onTouchstart = onTouchStart;
      }

      return h(
        tag,
        {
          ...linkStatusAttributes(status.value),
          ...attrs,
          ref: elRef,
          ...(isGet ? { href } : { type: 'button' }),
          style: [{ touchAction: 'manipulation' }, (attrs as { style?: unknown }).style],
          ...eventHandlers,
        },
        slots.default?.(status.value),
      );
    };
  },
});

// isolatedDeclarations needs an explicit type. `DefineComponent<LinkProps>` would
// treat LinkProps as runtime prop options and widen `href` to an optional `any`.
// The options component is not assignable to it, so cast; the check above keeps
// the runtime props in step with BaseLinkProps.
type PublicLink = DefineSetupFnComponent<
  LinkProps,
  Record<never, never>,
  SlotsType<{ default: LinkStatus }>
>;
export const Link: PublicLink = LinkComponent as PublicLink;
