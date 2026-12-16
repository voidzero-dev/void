/**
 * The edge strip that dispatch and the SDK runtime share (record 0103). Internal to Void, like
 * `@void/edge/platform-headers`: apps read headers as usual.
 */
import { VOID_HEADER_SPECS } from './void-header-specs.ts';

/**
 * The `__VOID_ACCESS_IDENTITY` value a platform provisions once its dispatch runs `stripAtVoidEdge`
 * (record 0103). An older platform provisions `'1'`, and a Worker outside a platform has none.
 */
export const ACCESS_IDENTITY_DISPATCH_STRIPS = '2';

const ASSERTED_PREFIX = 'void-';

function assertedNames(direction: 'request' | 'response'): ReadonlySet<string> {
  return new Set(
    VOID_HEADER_SPECS.flatMap((spec) =>
      spec.level === 'asserted' && (spec.direction === direction || spec.direction === 'both')
        ? [spec.name, ...(spec.legacy ?? []), ...(spec.next ? [spec.next] : [])].map((name) =>
            name.toLowerCase(),
          )
        : [],
    ),
  );
}

const ASSERTED_NAMES = { request: assertedNames('request'), response: assertedNames('response') };

/**
 * Whether only a Void hop may set this header: any `Void-*` name, or a name an asserted header has
 * had, such as `X-Void-Original-URL` on requests or `X-Void-No-Match` on responses.
 */
export function isAssertedVoidHeader(name: string, direction: 'request' | 'response'): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith(ASSERTED_PREFIX) || ASSERTED_NAMES[direction].has(lower);
}

/**
 * Deletes every asserted header from a request entering Void or a response leaving it, so a client
 * can't forge what a Void hop states and an app's own `Void-*` headers don't leave the platform.
 * `headers` must be writable. Returns whether it deleted anything.
 */
export function stripAtVoidEdge(headers: Headers, direction: 'request' | 'response'): boolean {
  // Collected first: deleting while iterating Headers skips entries.
  const names = [...headers.keys()].filter((name) => isAssertedVoidHeader(name, direction));
  for (const name of names) {
    headers.delete(name);
  }
  return names.length > 0;
}
