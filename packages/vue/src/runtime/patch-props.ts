import type { Component } from 'vue';

type PatchableComponent = Component & {
  /** Vue's `props` option: prop names, or prop definitions by name. */
  props?: Array<string> | Record<string, unknown> | undefined;
  __voidPatched?: boolean;
};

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
  const declared = target.props ?? [];
  const names = Array.isArray(declared) ? declared : Object.keys(declared);
  if (names.length === 0) {
    target.props = keys;
    target.__voidPatched = true;
    return;
  }
  const missing = keys.filter((key) => !names.includes(key));
  if (missing.length === 0) {
    return;
  }
  target.props = Array.isArray(declared)
    ? [...declared, ...missing]
    : // defineModel() can declare runtime props even after typed loader props are stripped.
      { ...Object.fromEntries(missing.map((key) => [key, null])), ...declared };
  target.__voidPatched = true;
}
