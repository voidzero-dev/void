/**
 * When a navigation keeps the page component's instance, and when it mounts a new one.
 *
 * A page's identity is its page component plus its route params. The query string and hash
 * are not part of it, so `/posts?page=2` keeps the `/posts` instance while `/posts/2` replaces
 * the `/posts/1` instance. `preserveState: true` keeps the instance across params, and
 * `preserveState: false` mounts a new one even for the same identity. A different page
 * component always mounts a new instance.
 *
 * The router keys each page it renders by this rule, and every adapter keys its page element
 * by that key, so React, Vue, Svelte and Solid agree. Layouts are not keyed: state that should
 * survive a change of params belongs in a layout.
 */
export type PageIdentitySource = Readonly<{
  component: string;
  params?: Readonly<Record<string, string>> | null | undefined;
}>;

/** The identity of a page: its component and its route params, in a stable order. */
export function pageIdentity(page: PageIdentitySource): string {
  const params = page.params ?? {};
  let identity = page.component;
  for (const name of Object.keys(params).sort()) {
    identity += `\0${name}=${params[name]}`;
  }
  return identity;
}

/** Whether `next` renders in the instance of the page `current` rendered in. */
export function keepsPageInstance(
  current: PageIdentitySource,
  next: PageIdentitySource,
  preserveState: boolean | undefined,
): boolean {
  if (current.component !== next.component || preserveState === false) {
    return false;
  }
  return preserveState === true || pageIdentity(current) === pageIdentity(next);
}
