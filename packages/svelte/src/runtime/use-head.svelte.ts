import { addClientHead, clientHeadOrder } from 'void/pages-client';
import type { ClientHead, ClientHeadEntry } from 'void/pages-client';

/**
 * Add a title, meta tags or links to the current page's head while this component is mounted.
 * Pass a getter to update it. A deeper or later-mounted call wins over the ones it covers.
 * Nothing happens during SSR or before hydration.
 */
export function useHead(head: ClientHead | (() => ClientHead)): void {
  // Taken during component setup, which runs parents before children.
  const order = clientHeadOrder();
  let entry: ClientHeadEntry | null = null;
  // Compare contents, so a new object with the same values does not touch the head.
  const key = $derived(JSON.stringify(typeof head === 'function' ? head() : head));

  $effect(() => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The key is this hook's own serialized head.
    const next = JSON.parse(key) as ClientHead;
    if (entry) {
      entry.update(next);
    } else {
      entry = addClientHead(next, order);
    }
  });
  $effect(() => () => {
    entry?.dispose();
    entry = null;
  });
}
