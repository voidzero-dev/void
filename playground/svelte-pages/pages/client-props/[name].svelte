<script module lang="ts">
  import type { PageClientProps } from 'void/routes';
  import { clientVisits } from './_helper.ts';

  // Client navigations render at once from the URL. `/client-props/loader` runs the loader.
  export const clientProps: PageClientProps<'/client-props/[name]'> = ({ params }) =>
    params.name === 'loader'
      ? undefined
      : { name: params.name, source: 'client', visits: Promise.resolve(clientVisits) };
</script>

<script lang="ts">
  import { Link, useHead, useRouter } from '@void/svelte';
  import type { Props } from './[name].server.ts';

  let { name, source, visits }: Props = $props();
  const router = useRouter();
  useHead(() => ({ title: `Profile ${name}` }));
</script>

<div>
  <h1>Profile {name}</h1>
  <p data-testid="client-props-source">{source}</p>
  {#if visits.loading}
    <p>Loading visits</p>
  {:else}
    <p data-testid="client-props-visits">Visits: {visits.value}</p>
  {/if}
  <Link href="/client-props/bob">Bob</Link>
  <button type="button" onclick={() => void router.refresh()}>Refresh</button>
</div>
