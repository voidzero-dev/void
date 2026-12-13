import { createEffect, onCleanup } from 'solid-js';
import type { Accessor } from 'solid-js';
import { addClientHead, clientHeadOrder } from 'void/pages-client';
import type { ClientHead, ClientHeadEntry } from 'void/pages-client';

/**
 * Add a title, meta tags or links to the current page's head while this component is mounted.
 * Pass an accessor to update it. A deeper or later-mounted call wins over the ones it covers.
 * Nothing happens during SSR or before hydration.
 */
export function useHead(head: ClientHead | Accessor<ClientHead>): void {
  // Taken when the component runs, which is parents before children.
  const order = clientHeadOrder();
  let entry: ClientHeadEntry | null = null;
  // Compare contents, so a new object with the same values does not touch the head.
  let previous: string | undefined;
  createEffect(() => {
    const key = JSON.stringify(typeof head === 'function' ? head() : head);
    if (key === previous) {
      return;
    }
    previous = key;
    const next = JSON.parse(key) as ClientHead;
    if (entry) {
      entry.update(next);
    } else {
      entry = addClientHead(next, order);
    }
  });
  onCleanup(() => {
    entry?.dispose();
    entry = null;
  });
}
