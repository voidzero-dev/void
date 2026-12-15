import { deserializePageData } from 'void/pages-server';

/** The admin Fate snapshot a server-rendered admin page ships to the client, still type-tagged. */
export function adminFateSnapshot(html: string): { data: unknown } {
  const match =
    /<script id="__VOID_PAGE_DATA__" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  if (!match) {
    throw new Error('The page has no page data.');
  }
  const snapshot = deserializePageData<{ shared: { adminFateSnapshot?: { data: unknown } } }>(
    match[1],
  ).shared.adminFateSnapshot;
  if (!snapshot) {
    throw new Error('The page has no admin Fate snapshot.');
  }
  return snapshot;
}

/** The first value stored under `key` in an admin page's snapshot, with type tags removed. */
export function adminPageValue(html: string, key: string): unknown {
  return findKey(untag(adminFateSnapshot(html).data), key);
}

// Fate tags every value with its type, such as ['object', [[key, value], ...]].
function untag(node: unknown): unknown {
  if (!Array.isArray(node) || typeof node[0] !== 'string') {
    return node;
  }
  const [type, value] = node as [string, unknown];
  if (type === 'object') {
    return Object.fromEntries(
      (value as Array<[string, unknown]>).map(([key, entry]) => [key, untag(entry)]),
    );
  }
  return type === 'array' ? (value as Array<unknown>).map(untag) : value;
}

function findKey(node: unknown, key: string): unknown {
  if (!node || typeof node !== 'object') {
    return undefined;
  }
  if (!Array.isArray(node) && key in node) {
    return (node as Record<string, unknown>)[key];
  }
  for (const entry of Object.values(node)) {
    const found = findKey(entry, key);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}
