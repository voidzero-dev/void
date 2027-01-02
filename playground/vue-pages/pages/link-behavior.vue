<script setup lang="ts">
import { Link, useLinkStatus, useRouter } from '@void/vue';
import type { Props } from './link-behavior.server.ts';

defineProps<Props>();
const router = useRouter();
const postStatus = useLinkStatus('/link-behavior', { method: 'post' });

type LinkBehaviorWindow = Window & {
  __linkClicks?: number;
  __preventedClick?: boolean;
  __preventedNavigate?: boolean;
};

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

<template>
  <div>
    <h1>{{ title }}</h1>
    <p>
      <Link :href="absoluteUrl" data-testid="absolute-current-link">Current page (absolute)</Link>
      <Link :href="protocolRelativeUrl" data-testid="protocol-relative-current-link"
        >Current page (protocol-relative)</Link
      >
      <Link href="http://localhost/link-behavior" data-testid="external-localhost-link"
        >External localhost</Link
      >
    </p>
    <p>
      <button
        data-testid="typed-visit"
        @click="
          router.visit({ pathname: '/users/:id', params: { id: '2' }, query: { tab: 'visit' } })
        "
      >
        Typed visit
      </button>
    </p>

    <p>
      <Link href="?view=compact" data-testid="query-only-link">Query-only link</Link>
    </p>

    <p>
      <Link href="/users" data-testid="onclick-link" @click="countClick">
        User handler then SPA
      </Link>
    </p>

    <p>
      <Link href="/users" data-testid="prevented-click-link" @click="preventClick">
        Prevented click
      </Link>
    </p>

    <p>
      <Link
        href="/users"
        data-testid="prevented-navigate-link"
        v-bind="{ onNavigate: preventNavigate }"
      >
        Prevented navigate
      </Link>
    </p>

    <p>
      <Link href="/users" data-testid="replace-link" replace>Replace with users</Link>
    </p>

    <p :aria-busy="postStatus.pending">
      <Link href="/link-behavior" method="post" data-testid="post-link" v-slot="{ pending }">
        {{ pending ? 'Submitting…' : 'Post to this page' }}
      </Link>
    </p>

    <p>
      <Link href="/users" data-testid="reload-link" reload-document>Reload document</Link>
    </p>

    <p>
      <Link href="/users" data-testid="blank-link" target="_blank"> Open users in a new tab </Link>
    </p>

    <p>
      <Link href="/users" data-testid="download-link" download="users.html"> Download users </Link>
    </p>

    <p>
      <Link
        href="/link-behavior"
        :data="{
          tag: ['a', 'b'],
          page: 2,
          active: true,
          skip: null,
          missing: undefined,
        }"
        data-testid="query-data-link"
      >
        Query data
      </Link>
    </p>
  </div>
</template>
