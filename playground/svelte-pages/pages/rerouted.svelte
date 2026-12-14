<script lang="ts">
  import { useRouter } from "@void/svelte";

  // Middleware renders this page for /users/rerouted. See middleware/02.rerouted.ts.
  const router = useRouter();
</script>

<div>
  <h1>Rerouted</h1>
  <p data-testid="rerouted-prefetched">{String(router.isPrefetched("/users/rerouted"))}</p>
</div>
