<script lang="ts">
  import { Link, useLinkStatus, useRouter } from '@void/svelte';
  import type { Props } from './link-behavior.server.ts';

  type LinkBehaviorWindow = Window & {
    __linkClicks?: number;
    __preventedClick?: boolean;
    __preventedNavigate?: boolean;
  };

  let { title, absoluteUrl, protocolRelativeUrl }: Props = $props();
  const router = useRouter();
  const postStatus = useLinkStatus('/link-behavior', { method: 'post' });

  function countClick() {
    const linkWindow = window as LinkBehaviorWindow;
    linkWindow.__linkClicks = (linkWindow.__linkClicks ?? 0) + 1;
  }

  function preventClick(event: Event) {
    event.preventDefault();
    (window as LinkBehaviorWindow).__preventedClick = true;
  }

  function preventNavigate(event: { preventDefault(): void }) {
    event.preventDefault();
    (window as LinkBehaviorWindow).__preventedNavigate = true;
  }
</script>

<div>
  <h1>{title}</h1>
  <p>
    <Link href={absoluteUrl} data-testid="absolute-current-link">Current page (absolute)</Link>
    <Link href={protocolRelativeUrl} data-testid="protocol-relative-current-link">
      Current page (protocol-relative)
    </Link>
    <Link href="http://localhost/link-behavior" data-testid="external-localhost-link">
      External localhost
    </Link>
  </p>
  <p>
    <button
      data-testid="typed-visit"
      onclick={() =>
        router.visit({ pathname: '/users/:id', params: { id: '2' }, query: { tab: 'visit' } })
      }
    >
      Typed visit
    </button>
  </p>

  <p>
    <Link href="?view=compact" data-testid="query-only-link">Query-only link</Link>
  </p>

  <p>
    <Link href="/users" data-testid="onclick-link" onclick={countClick}>User handler then SPA</Link>
  </p>

  <p>
    <Link href="/users" data-testid="prevented-click-link" onclick={preventClick}>
      Prevented click
    </Link>
  </p>

  <p>
    <Link href="/users" data-testid="prevented-navigate-link" onNavigate={preventNavigate}>
      Prevented navigate
    </Link>
  </p>

  <p>
    <Link href="/users" data-testid="replace-link" replace>Replace with users</Link>
  </p>

  <p aria-busy={postStatus.pending}>
    <Link href="/link-behavior" method="post" data-testid="post-link">
      {#snippet children({ pending })}
        {pending ? 'Submitting…' : 'Post to this page'}
      {/snippet}
    </Link>
  </p>

  <p>
    <Link href="/users" data-testid="reload-link" reloadDocument>Reload document</Link>
  </p>

  <p>
    <Link href="/users" data-testid="blank-link" target="_blank">Open users in a new tab</Link>
  </p>

  <p>
    <Link href="/users" data-testid="download-link" download="users.html">Download users</Link>
  </p>

  <p>
    <Link
      href="/link-behavior"
      data={{
        tag: ['a', 'b'],
        page: 2,
        active: true,
        skip: null,
        missing: undefined,
      }}
      data-testid="query-data-link"
    >
      Query data
    </Link>
  </p>
</div>
