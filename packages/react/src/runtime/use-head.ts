import { useEffect, useRef, useState } from 'react';
import { addClientHead, clientHeadOrder } from 'void/pages-client';
import type { ClientHead, ClientHeadEntry } from 'void/pages-client';

/**
 * Add a title, meta tags or links to the current page's head while this component is mounted.
 * A deeper or later-mounted call wins over the ones it covers. Nothing happens during SSR or
 * before hydration.
 */
export function useHead(head: ClientHead): void {
  // Taken during the first render, which runs parents before children.
  const [order] = useState(clientHeadOrder);
  const entry = useRef<ClientHeadEntry | null>(null);
  // A new object with the same contents on each render does not touch the head.
  const key = JSON.stringify(head);

  useEffect(
    () => () => {
      entry.current?.dispose();
      entry.current = null;
    },
    [],
  );

  useEffect(() => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The key is this hook's own serialized head.
    const next = JSON.parse(key) as ClientHead;
    if (entry.current) {
      entry.current.update(next);
    } else {
      entry.current = addClientHead(next, order);
    }
  }, [key, order]);
}
