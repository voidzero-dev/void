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

type Listener = (event: Event) => void | Promise<void>;

function toListeners(handler: unknown): Array<Listener> {
  return [handler].flat().filter((fn): fn is Listener => typeof fn === 'function');
}

// What the app's listeners returned to `callHandler` for an event, up to one that threw.
const returned = new WeakMap<Event, Array<ReturnType<Listener>>>();

function callHandler(handler: unknown, event: Event): void {
  const results: Array<ReturnType<Listener>> = [];
  returned.set(event, results);
  for (const [i, listener] of toListeners(handler).entries()) {
    results[i] = undefined; // Counts a listener that throws as called.
    results[i] = listener(event);
  }
}

/**
 * Adds the app's listeners after Void's, as Vue does by default, but without running them twice.
 * `callHandler` has called them by then, so they only return their result, for Vue to report a
 * rejected promise. If one threw, those after it run here, and can still cancel the click.
 */
function withAppListeners(
  handlers: LinkEventHandlers,
  attrs: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(handlers).map(([name, own]) => [
      name,
      attrs[name]
        ? [
            own,
            ...toListeners(attrs[name]).map((listener, i) => (event: Event) => {
              const results = returned.get(event) ?? [];
              return i < results.length ? results[i] : listener(event);
            }),
          ]
        : own,
    ]),
  );
}

const LinkComponent = defineComponent({
  name: 'Link',
  // Otherwise Vue adds the app's listeners itself, and they run twice.
  inheritAttrs: false,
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

    const requestPrefetch = () => prefetchLink(router, link.value.href, props.cacheFor);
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
          ...(isGet ? { href } : { type: 'button' }),
          ...attrs,
          ref: elRef,
          style: [{ touchAction: 'manipulation' }, (attrs as { style?: unknown }).style],
          ...withAppListeners(eventHandlers, attrs),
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
