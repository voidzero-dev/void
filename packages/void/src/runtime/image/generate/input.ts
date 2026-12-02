import { isValidElement } from 'hono/jsx';
import type { JSXNode } from 'hono/jsx';
import { HtmlEscapedCallbackPhase, resolveCallback } from 'hono/utils/html';
import { raw } from '../../html.ts';
import type { HtmlEscapedString } from '../../html.ts';
import type { ImageInput } from './types.ts';

const ignore = () => {};
const resolvedTemplates = new WeakMap<object, Promise<HtmlEscapedString>>();

/** Observe already-started work without evaluating components or changing the caller's JSX tree. */
export function prepareImageInput(input: ImageInput): ImageInput {
  return prepareValue(input, new WeakMap()) as ImageInput;
}

function prepareValue(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  if (seen.has(value)) {
    return seen.get(value);
  }
  seen.set(value, value);

  let result: unknown = value;
  if (value instanceof Promise) {
    if (Object.hasOwn(value, 'toString')) {
      // Hono CSS values are promises with their own string representation and stylesheet metadata.
      value.catch(ignore);
      return value;
    }
    const pending = value.then((resolved: unknown) => prepareValue(resolved, seen));
    pending.catch(ignore);
    result = pending;
  } else if (Array.isArray(value)) {
    const items = value.map((item: unknown) => prepareValue(item, seen));
    if (items.some((item, index) => item !== value[index])) {
      result = items;
    }
  } else if (isValidElement(value)) {
    const children = prepareValue(value.children, seen);
    let props = value.props;
    for (const [key, prop] of Object.entries(value.props)) {
      if (key !== 'children') {
        // Attribute callbacks (for example hono/css) use the enclosing document's render context.
        if (prop instanceof Promise) {
          prop.catch(ignore);
        }
        continue;
      }
      const prepared = prepareValue(prop, seen);
      if (prepared !== prop) {
        if (props === value.props) {
          props = { ...value.props };
        }
        props[key] = prepared;
      }
    }
    if (props !== value.props || children !== value.children) {
      result = Object.create(value, { props: { value: props }, children: { value: children } });
    }
  } else if ((value as Partial<HtmlEscapedString>).isEscaped === true) {
    const markup = value as HtmlEscapedString;
    if (markup.callbacks?.length) {
      let prepared = resolvedTemplates.get(value);
      if (!prepared) {
        prepared = resolveCallback(markup, HtmlEscapedCallbackPhase.Stringify, false, {}).then(
          (html) => raw(html),
        );
        prepared.catch(ignore);
        resolvedTemplates.set(value, prepared);
      }
      result = prepared;
    }
  }
  seen.set(value, result);
  return result;
}

/** Renders Hono JSX or escaped HTML, including resolved `Suspense` content, to a string. */
export async function imageInputToString(input: HtmlEscapedString | JSXNode): Promise<string> {
  const markup = input as HtmlEscapedString;
  return String(await resolveCallback(markup, HtmlEscapedCallbackPhase.Stringify, false, {}));
}
