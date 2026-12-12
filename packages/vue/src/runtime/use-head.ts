import { addClientHead, clientHeadOrder } from 'void/pages-client';
import type { ClientHead, ClientHeadEntry } from 'void/pages-client';
import { onActivated, onDeactivated, onMounted, onUnmounted, toValue, watch } from 'vue';
import type { MaybeRefOrGetter } from 'vue';

/**
 * Add a title, meta tags or links to the current page's head while this component is mounted.
 * Pass a ref or getter to update it. A deeper or later-mounted call wins over the ones it covers.
 * Nothing happens during SSR or before hydration.
 */
export function useHead(head: MaybeRefOrGetter<ClientHead>): void {
  // Taken during setup, which runs parents before children.
  const order = clientHeadOrder();
  let entry: ClientHeadEntry | null = null;
  // Compare contents, so a new object with the same values does not touch the head.
  const key = () => JSON.stringify(toValue(head));

  const add = () => {
    entry ??= addClientHead(JSON.parse(key()) as ClientHead, order);
  };
  const remove = () => {
    entry?.dispose();
    entry = null;
  };

  onMounted(add);
  // A component cached by `<KeepAlive>` leaves the page without unmounting.
  onActivated(add);
  onDeactivated(remove);
  onUnmounted(remove);
  watch(key, (next) => {
    entry?.update(JSON.parse(next) as ClientHead);
  });
}
