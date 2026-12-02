import type { JSXNode } from 'hono/jsx';
import { HtmlEscapedCallbackPhase, resolveCallback } from 'hono/utils/html';
import type { HtmlEscapedString } from '../../html.ts';
import type { ImageInput } from './types.ts';

const ignore = () => {};

/**
 * Handles rejections of the work an input has already started, so an image that
 * fails or is never rendered cannot crash Node: promised templates, promises in
 * JSX children and props, and the pending content of Hono `Suspense` boundaries.
 * Components are never called, and reading the input still rejects with the
 * original error.
 */
export function observeImageInput(input: ImageInput): void {
  observe(input, new WeakSet());
}

function observe(value: unknown, seen: WeakSet<object>): void {
  if (typeof value !== 'object' || value === null || seen.has(value)) {
    return;
  }
  seen.add(value);
  if (value instanceof Promise) {
    value.then((resolved) => observe(resolved, seen), ignore);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      observe(item, seen);
    }
  } else if (
    'tag' in value &&
    'props' in value &&
    'children' in value &&
    Array.isArray(value.children)
  ) {
    // Checked first: Hono JSX nodes are also marked as escaped.
    observe(value.children, seen);
    for (const [key, prop] of Object.entries(value.props as object)) {
      if (key !== 'children') {
        observe(prop, seen);
      }
    }
  } else if ((value as Partial<HtmlEscapedString>).isEscaped === true) {
    // Suspense keeps its pending content in callbacks. They only await work that
    // has already started; their output goes to a throwaway buffer.
    if ((value as HtmlEscapedString).callbacks?.length) {
      resolveCallback(
        value as HtmlEscapedString,
        HtmlEscapedCallbackPhase.Stringify,
        false,
        {},
      ).then(undefined, ignore);
    }
  }
}

/** Renders Hono JSX or escaped HTML, including resolved `Suspense` content, to a string. */
export async function imageInputToString(input: HtmlEscapedString | JSXNode): Promise<string> {
  // Hono stringifies a JSX node first, as `c.html()` does.
  const markup = input as HtmlEscapedString;
  return String(await resolveCallback(markup, HtmlEscapedCallbackPhase.Stringify, false, {}));
}
