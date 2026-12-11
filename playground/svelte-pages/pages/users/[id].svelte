<script module lang="ts">
  import type { PagePrefetch } from "@void/svelte";

  // Records each call so the browser tests can check when Void prefetches this page.
  // An app would start this page's requests in its data client here.
  export const prefetch: PagePrefetch<"/users/[id]"> = ({ params, url, context }) => {
    const test = window as Window & {
      __userPrefetches?: Array<{ id: string; path: string; appName: string; dataClient: string }>;
      __failUserPrefetch?: string;
    };
    (test.__userPrefetches ??= []).push({ id: params.id, path: url.pathname, appName: context.appName, dataClient: context.dataClient });
    if (test.__failUserPrefetch === url.pathname) {
      test.__failUserPrefetch = undefined;
      return Promise.reject(new Error("Prefetch failed"));
    }
    return Promise.resolve();
  };
</script>

<script lang="ts">
  import { Link } from "@void/svelte";
  import type { Props } from "./[id].server.ts";

  let { user }: Props = $props();
</script>

<div>
  <h1>{user.name}</h1>
  <p>Email: {user.email}</p>
  <Link href="/users" prefetch>&larr; Back to Users</Link>
</div>
