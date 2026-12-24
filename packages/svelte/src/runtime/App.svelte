<script>
  import { setContext, onDestroy, onMount, untrack } from 'svelte';
  import { pageBoundarySlots } from 'void/pages-client';
  import {
    createLivePageQuery,
    createRouterFacade,
    idleNavigationState,
    readPageQuery,
  } from 'void/pages-client';
  import PageErrorBoundary from './PageErrorBoundary.svelte';
  import PageLifetime from './PageLifetime.svelte';

  let props = $props();

  // Extract initial values without reactive tracking.
  // These are one-time snapshots used to seed $state — on the client,
  // store subscriptions in onMount take over reactivity.
  const init = untrack(() => ({
    page: props.page,
    layouts: props.layouts,
    pageProps: props.pageProps,
    shared: props.shared,
    params: props.params,
    errors: props.errors,
    query: props.query,
    frontmatter: props.frontmatter,
    router: props.router,
    routeUrl: props.routeUrl,
    navigation: props.navigation,
    stores: props.stores,
    pageId: props.pageId,
    pageKey: props.pageKey,
    boundaryManifest: props.boundaryManifest,
    components: props.components,
    server: props.server,
  }));

  // Local reactive state — initialized from props, updated by stores on client
  let currentPage = $state(init.page);
  let currentPageId = $state(init.pageId);
  // A new key mounts a new page instance; the router sets it by the page-identity rule.
  let pageKey = $state(init.pageKey ?? '');
  let generation = $state(0);
  let boundaries = $derived(
    pageBoundarySlots(init.boundaryManifest, currentPageId, init.components || {}),
  );
  let currentLayouts = $state(init.layouts);
  let currentPageProps = $state(init.pageProps);
  let shared = $state(init.shared);
  let params = $state(init.params || {});
  // Page-level validation errors from the last page response, read by useForm().
  let pageErrors = $state.raw(init.errors || {});
  let query = $state.raw(init.query ?? (init.router ? readPageQuery(init.router) : {}));
  const liveQuery = createLivePageQuery(() => query);
  let routeUrl = $state(init.routeUrl || '/');
  let navigation = $state(init.navigation || idleNavigationState());
  const router = init.router
    ? createRouterFacade(
        init.router,
        () => routeUrl,
        () => params,
        () => liveQuery,
      )
    : null;

  // Pages and layouts keep the objects returned by useShared() and useParams()
  // across navigations, so update them in place.
  function replaceInPlace(target, next) {
    for (const key of Object.keys(target)) {
      delete target[key];
    }
    Object.assign(target, next || {});
  }

  // Capitalized alias for dynamic component rendering
  let Page = $derived(currentPage);

  // Provide context for child components (useShared, useRouter, useForm)
  setContext('__void_shared', {
    get value() {
      return shared;
    },
  });
  setContext('__void_params', {
    get value() {
      return params;
    },
  });
  setContext('__void_errors', {
    get value() {
      return pageErrors;
    },
  });
  setContext('__void_router', router);
  setContext('__void_navigation', {
    get value() {
      return navigation;
    },
  });
  // Island pages pass Markdown frontmatter so layouts can read it (useFrontmatter).
  if (init.frontmatter) {
    setContext('__void_frontmatter', init.frontmatter);
  }

  // Subscribe before the page mounts so its onMount can read the visitor's query.
  if (init.stores) {
    onDestroy(
      init.stores.route.subscribe((v) => {
        routeUrl = v;
      }),
    );
  }

  // Client mode: subscribe to stores for live updates after hydration.
  // onMount only runs on the client, not during SSR.
  onMount(() => {
    if (!init.stores) {
      return;
    }
    const unsubs = [
      ...(init.stores.boundaryGeneration
        ? [
            init.stores.boundaryGeneration.subscribe((v) => {
              generation = v;
            }),
          ]
        : []),
      ...(init.stores.pageId
        ? [
            init.stores.pageId.subscribe((v) => {
              currentPageId = v;
            }),
          ]
        : []),
      ...(init.stores.pageKey
        ? [
            init.stores.pageKey.subscribe((v) => {
              pageKey = v;
            }),
          ]
        : []),
      init.stores.page.subscribe((v) => {
        currentPage = v;
      }),
      init.stores.props.subscribe((v) => {
        currentPageProps = v;
      }),
      init.stores.layouts.subscribe((v) => {
        currentLayouts = v;
      }),
      init.stores.shared.subscribe((v) => replaceInPlace(shared, v)),
      init.stores.params.subscribe((v) => replaceInPlace(params, v)),
      ...(init.stores.query
        ? [
            init.stores.query.subscribe((v) => {
              query = v || {};
            }),
          ]
        : []),
      ...(init.stores.errors
        ? [
            init.stores.errors.subscribe((v) => {
              pageErrors = v || {};
            }),
          ]
        : []),
      init.stores.navigation.subscribe((v) => {
        navigation = v;
      }),
    ];
    return () => unsubs.forEach((u) => u());
  });
</script>

{#if Page}
  <!-- Shows the fallback screen when no _error can render, with or without boundaries. -->
  <PageErrorBoundary terminal url={routeUrl} server={init.server} dev={props.dev} {generation}>
    {@render boundaryChain(0, 0)}
  </PageErrorBoundary>
{/if}

{#snippet boundaryChain(depth, offset)}
  {@const atDepth = boundaries.filter((b) => b.depth === depth).toReversed()}
  {#if offset < atDepth.length}
    <PageErrorBoundary
      boundary={atDepth[offset]}
      {generation}
      server={init.server}
      dev={props.dev}
      onFailure={() => router?.flush(routeUrl)}
    >
      {@render boundaryChain(depth, offset + 1)}
    </PageErrorBoundary>
  {:else}
    {@render content(depth)}
  {/if}
{/snippet}

{#snippet content(index)}
  {#if index < currentLayouts.length}
    {@const Layout = currentLayouts[index]}
    <Layout>
      {@render boundaryChain(index + 1, 0)}
    </Layout>
  {:else}
    {#key pageKey}
      <PageLifetime {pageKey} onGone={props.onPageGone} />
      <Page {...currentPageProps} />
    {/key}
  {/if}
{/snippet}
