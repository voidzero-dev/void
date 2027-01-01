<script>
  // Tells the router when a page instance has left the screen. With Svelte's async mode the
  // previous page stays until the next one is ready, which a store update alone doesn't show.
  import { onDestroy, untrack } from 'svelte';
  let { pageKey, onGone } = $props();
  const key = untrack(() => pageKey);
  onDestroy(() => onGone?.(key));
</script>
