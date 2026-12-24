<script lang="ts">
  import { getContext } from 'svelte';
  import {
    handleLinkClick,
    linkStatusAttributes,
    getResolvedLinkStatus,
    linkPrefetchStrategies,
    createLinkIntentPrefetch,
    prefetchLink,
    resolveLink,
    resolveLinkPrefetchUrl,
    setupLinkPrefetch,
  } from 'void/pages-client';
  import type { NavigationState, VoidRouter } from 'void/pages-client';
  import type { LinkProps } from './link-props.ts';

  let {
    href,
    method = 'GET',
    data = undefined,
    preserveScroll = false,
    preserveState = undefined,
    replace = false,
    reloadDocument = false,
    viewTransition = undefined,
    prefetch: prefetchProp = undefined,
    cacheFor = undefined,
    activeMatch = undefined,
    onNavigate = undefined,
    children,
    onclick: onclickProp = undefined,
    onmouseenter: onMouseEnterProp = undefined,
    onmouseleave: onMouseLeaveProp = undefined,
    onfocus: onFocusProp = undefined,
    onmousedown: onMouseDownProp = undefined,
    ontouchstart: onTouchStartProp = undefined,
    style = undefined,
    ...rest
  }: LinkProps = $props();

  const router = getContext<VoidRouter>('__void_router');
  const navigation = getContext<{ value: NavigationState } | undefined>('__void_navigation');

  function onClick(e: MouseEvent) {
    onclickProp?.(e);
    handleLinkClick(e, router, link, {
      data,
      preserveScroll,
      preserveState,
      replace,
      reloadDocument,
      viewTransition,
      onNavigate,
      cacheFor,
    });
  }

  const requestPrefetch = () => prefetchLink(router, link.href, cacheFor);
  const intentPrefetch = createLinkIntentPrefetch(router?._hoverDelay ?? 75);
  let el = $state<HTMLElement | null>(null);

  function onMouseEnter(e: MouseEvent) {
    onMouseEnterProp?.(e);
    if (e.defaultPrevented) {
      return;
    }
    intentPrefetch.startHover(requestPrefetch);
  }

  function onMouseLeave(e: MouseEvent) {
    onMouseLeaveProp?.(e);
    intentPrefetch.cancelHover();
  }

  function onFocus(e: FocusEvent) {
    onFocusProp?.(e);
    if (!e.defaultPrevented) {
      intentPrefetch.request(requestPrefetch);
    }
  }

  function onMouseDown(e: MouseEvent) {
    onMouseDownProp?.(e);
    if (!e.defaultPrevented) {
      intentPrefetch.request(requestPrefetch);
    }
  }

  function onTouchStart(e: TouchEvent) {
    onTouchStartProp?.(e);
    if (!e.defaultPrevented) {
      intentPrefetch.request(requestPrefetch);
    }
  }

  $effect(() => {
    return setupLinkPrefetch({
      element: el,
      router,
      href: prefetchHref,
      cacheFor,
      strategies,
      intentPrefetch,
    });
  });

  const link = $derived(
    resolveLink({ href, method, data, prefetch: prefetchProp, reloadDocument }),
  );
  const strategies = $derived(
    linkPrefetchStrategies(
      { prefetch: prefetchProp, reloadDocument },
      link,
      router?._prefetchDefaultStrategy,
    ),
  );
  const prefetchHref = $derived(
    strategies.length ? resolveLinkPrefetchUrl(router, link.href) : undefined,
  );
  const resolvedStatus = $derived(
    getResolvedLinkStatus(router, navigation?.value, link, activeMatch),
  );
  // Rebuild the status object only when a field changes, so snippet children and
  // status attributes skip unrelated navigation updates.
  const current = $derived(resolvedStatus.current);
  const active = $derived(resolvedStatus.active);
  const pending = $derived(resolvedStatus.pending);
  const status = $derived({ current, active, pending });
  const attributes = $derived(linkStatusAttributes(status));
  const resolvedStyle = $derived(
    style ? `touch-action: manipulation; ${style}` : 'touch-action: manipulation',
  );
</script>

{#if link.isGet}
  <a
    bind:this={el}
    href={link.href}
    {...attributes}
    {...rest}
    style={resolvedStyle}
    onclick={onClick}
    onmouseenter={strategies.includes('hover') ? onMouseEnter : onMouseEnterProp}
    onmouseleave={strategies.includes('hover') ? onMouseLeave : onMouseLeaveProp}
    onfocus={strategies.includes('hover') ? onFocus : onFocusProp}
    onmousedown={
      strategies.includes('hover') || strategies.includes('click') ? onMouseDown : onMouseDownProp
    }
    ontouchstart={
      strategies.includes('hover') || strategies.includes('click') ? onTouchStart : onTouchStartProp
    }
  >
    {@render children?.(status)}
  </a>
{:else}
  <button
    bind:this={el}
    type="button"
    {...attributes}
    {...rest}
    style={resolvedStyle}
    onclick={onClick}
    onmouseenter={strategies.includes('hover') ? onMouseEnter : onMouseEnterProp}
    onmouseleave={strategies.includes('hover') ? onMouseLeave : onMouseLeaveProp}
    onfocus={strategies.includes('hover') ? onFocus : onFocusProp}
    onmousedown={
      strategies.includes('hover') || strategies.includes('click') ? onMouseDown : onMouseDownProp
    }
    ontouchstart={
      strategies.includes('hover') || strategies.includes('click') ? onTouchStart : onTouchStartProp
    }
  >
    {@render children?.(status)}
  </button>
{/if}
