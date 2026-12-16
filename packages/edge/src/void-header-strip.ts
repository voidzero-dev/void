/**
 * The edge helpers that dispatch, the API, the proxy and the SDK runtime share (record 0103).
 * Internal to Void, like `@void/edge/platform-headers`: apps read headers as usual.
 */
import { VOID_HEADER_SPECS } from './void-header-specs.ts';
import { VOID_HEADER_PREFIX } from './void-headers.ts';
import type { VoidCredentialSpec, VoidHeaderSpec } from './void-headers.ts';

export type { VoidCredentialSpec };

/**
 * The `__VOID_ACCESS_IDENTITY` value a platform provisions once its dispatch runs `stripAtVoidEdge`
 * (record 0103). An older platform provisions `'1'`, and a Worker outside a platform has none.
 */
export const ACCESS_IDENTITY_DISPATCH_STRIPS = '2';

/** Every name a header has had or will have, lowercased. */
function namesOf(spec: VoidHeaderSpec): Array<string> {
  return [spec.name, ...(spec.legacy ?? []), ...(spec.next ? [spec.next] : [])].map((name) =>
    name.toLowerCase(),
  );
}

function assertedNames(direction: 'request' | 'response'): ReadonlySet<string> {
  return new Set(
    VOID_HEADER_SPECS.flatMap((spec) =>
      spec.level === 'asserted' && (spec.direction === direction || spec.direction === 'both')
        ? namesOf(spec)
        : [],
    ),
  );
}

const ASSERTED_NAMES = { request: assertedNames('request'), response: assertedNames('response') };

const CREDENTIAL_NAMES: ReadonlySet<string> = new Set(
  VOID_HEADER_SPECS.flatMap((spec) => (spec.level === 'credential' ? namesOf(spec) : [])),
);

/**
 * Whether only a Void hop may set this header: any `Void-*` name, or a name an asserted header has
 * had, such as `X-Void-Original-URL` on requests or `X-Void-No-Match` on responses.
 */
export function isAssertedVoidHeader(name: string, direction: 'request' | 'response'): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith(VOID_HEADER_PREFIX.asserted) || ASSERTED_NAMES[direction].has(lower);
}

/** Whether a header carries a Void secret: any `X-Void-Auth-*` name, or a registered credential. */
export function isVoidCredentialHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith(VOID_HEADER_PREFIX.credential) || CREDENTIAL_NAMES.has(lower);
}

/** Whether `stripAtVoidEdge` deletes this header in this direction. */
export function isStrippedAtVoidEdge(name: string, direction: 'request' | 'response'): boolean {
  return (
    isAssertedVoidHeader(name, direction) ||
    (direction === 'request' && isVoidCredentialHeader(name))
  );
}

/**
 * Deletes what a hop must not pass on: every asserted header from a request entering Void or a
 * response leaving it, and every credential from a request. A client can't forge what a Void hop
 * states, an app's own `Void-*` headers don't leave the platform, and app code never sees a secret.
 * A hop takes the credentials it reads with `takeVoidCredentials` first. `headers` must be
 * writable. Returns whether it deleted anything.
 */
export function stripAtVoidEdge(headers: Headers, direction: 'request' | 'response'): boolean {
  // Collected first: deleting while iterating Headers skips entries.
  const names = [...headers.keys()].filter((name) => isStrippedAtVoidEdge(name, direction));
  for (const name of names) {
    headers.delete(name);
  }
  return names.length > 0;
}

/** A header's value under its name, else under the first older name it was sent with. */
export function readVoidHeader(headers: Headers, spec: VoidHeaderSpec): string | null {
  for (const name of [spec.name, ...(spec.legacy ?? [])]) {
    const value = headers.get(name);
    if (value !== null) {
      return value;
    }
  }
  return null;
}

/**
 * Whether a request presents `expected` in this credential, compared in constant time. An unset or
 * empty `expected` never matches. For a hop that only reads; a hop that forwards the request uses
 * `takeVoidCredentials`.
 */
export function checkVoidCredential(
  headers: Headers,
  spec: VoidCredentialSpec,
  expected: string | undefined,
): boolean {
  const presented = readVoidHeader(headers, spec);
  // Lengths are not secret, so they are compared first.
  if (!expected || presented === null || presented.length !== expected.length) {
    return false;
  }
  let difference = 0;
  for (let index = 0; index < expected.length; index++) {
    difference |= presented.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return difference === 0;
}

/** A credential and the secret it must carry, or `undefined` when this hop has none set. */
export type VoidCredentialCheck = readonly [spec: VoidCredentialSpec, expected: string | undefined];

/**
 * Checks each credential with `checkVoidCredential`, then deletes every name each has had, and
 * returns the credentials the request proved. All are checked before any is deleted, because
 * credentials share a wire name (`x-void-internal`) until record 0103 renames them.
 * `headers` must be writable.
 */
export function takeVoidCredentials(
  headers: Headers,
  checks: ReadonlyArray<VoidCredentialCheck>,
): ReadonlySet<VoidCredentialSpec> {
  const proven = new Set(
    checks.flatMap(([spec, expected]) =>
      checkVoidCredential(headers, spec, expected) ? [spec] : [],
    ),
  );
  for (const [spec] of checks) {
    for (const name of namesOf(spec)) {
      headers.delete(name);
    }
  }
  return proven;
}
