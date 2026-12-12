<script lang="ts">
  import { Link } from "@void/svelte";
  import type { RouteUrl } from "void/routes";
  import type { Props } from "./index.server.ts";

  let { people }: Props = $props();

  const aliasHref = "/client-props-alias/ada" as RouteUrl;
</script>

<div>
  <h1>Client Props</h1>
  <p>{people.length} people</p>
  <Link href="/client-props/ada">Ada</Link>
  <Link href="/client-props/grace" prefetch>Grace</Link>
  <Link href="/client-props/loader">From the loader</Link>
  <Link href={aliasHref}>Alias</Link>
</div>
