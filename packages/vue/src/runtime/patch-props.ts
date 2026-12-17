import type { Component } from 'vue';

type PatchableComponent = Component & {
  props?: unknown;
  __voidPatched?: boolean;
};

/** Vue's array form of a props declaration. */
function isPropNameList(declared: unknown): declared is ReadonlyArray<unknown> {
  return Array.isArray(declared);
}

/**
 * Declare a page's props on its component, so Vue passes them as props instead of attributes.
 * Pages typed with `defineProps<Props>()` lose the runtime declaration of loader props when
 * they compile. The server renderer and the client router both call this before rendering.
 */
export function patchProps(component: Component, props: Readonly<Record<string, unknown>>): void {
  const target: PatchableComponent = component;
  if (target.__voidPatched) {
    return;
  }
  const keys = Object.keys(props);
  const declared = target.props;
  if (isPropNameList(declared) && declared.length > 0) {
    const missing = keys.filter((key) => !declared.includes(key));
    if (missing.length > 0) {
      target.props = [...declared, ...missing];
      target.__voidPatched = true;
    }
    return;
  }
  if (typeof declared === 'object' && declared !== null && Object.keys(declared).length > 0) {
    // defineModel() can declare runtime props even after typed loader props are stripped.
    const missing = keys.filter((key) => !Object.hasOwn(declared, key));
    if (missing.length > 0) {
      target.props = { ...Object.fromEntries(missing.map((key) => [key, null])), ...declared };
      target.__voidPatched = true;
    }
    return;
  }
  target.props = keys;
  target.__voidPatched = true;
}
