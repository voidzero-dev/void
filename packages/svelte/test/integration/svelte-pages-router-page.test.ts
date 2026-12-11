import {
  defineRouterPageContract,
  PROBE_LINKS,
} from '../../../../test/pages-router-page-contract.ts';

const links = Object.entries(PROBE_LINKS)
  .map(([id, href]) => `<Link href="${href}" data-testid="${id}">${id}</Link>`)
  .join('\n  ');

defineRouterPageContract({
  playground: 'playground/svelte-pages',
  extension: 'svelte',
  probe: `<script lang="ts">
  import { onMount } from 'svelte';
  import { Link, useNavigation, useRouter } from '@void/svelte';

  const router = useRouter();
  const navigation = useNavigation();
  const text = $derived(
    JSON.stringify({ page: router.page, navigation: navigation.page ?? null, state: navigation.state }),
  );
  onMount(() => {
    (window as Window & { __routerProbeReady?: boolean }).__routerProbeReady = true;
  });
</script>

<div>
  <pre id="router-page">{text}</pre>
  ${links}
  <button data-testid="visit-settings" onclick={() => router.visit('/@jdoe/settings')}>settings</button>
</div>
`,
  page: (probe) => `<script lang="ts">
  import RouterProbe from '${probe}.svelte';
</script>

<RouterProbe />
`,
});
