/// <reference lib="dom" />
import { resolvePageTitle } from './head.ts';
import type { HeadConfig, HeadDescriptor } from './head.ts';

const ATTR = 'data-void-head';

type HeadElementDescriptor = {
  tag: 'link' | 'meta';
  attrs: Record<string, string>;
};

function elementDescriptorSignature(descriptor: HeadElementDescriptor): string {
  const attrs = Object.entries(descriptor.attrs).sort(([a], [b]) => a.localeCompare(b));
  return `${encodeURIComponent(descriptor.tag)}:${attrs
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&')}`;
}

function elementSignature(el: Element): string {
  const attrs: Record<string, string> = {};
  for (const attr of Array.from(el.attributes)) {
    if (attr.name !== ATTR) {
      attrs[attr.name] = attr.value;
    }
  }
  return elementDescriptorSignature({
    tag: el.tagName.toLowerCase() as HeadElementDescriptor['tag'],
    attrs,
  });
}

function createHeadElement(descriptor: HeadElementDescriptor): Element {
  const el = document.createElement(descriptor.tag);
  for (const [key, value] of Object.entries(descriptor.attrs)) {
    el.setAttribute(key, value);
  }
  el.setAttribute(ATTR, '');
  return el;
}

function collectDesiredHeadElements(head: HeadDescriptor): Array<HeadElementDescriptor> {
  const desired: Array<HeadElementDescriptor> = [];

  if (head.meta) {
    for (const entry of head.meta) {
      const attrs: Record<string, string> = {};
      if (entry.charset) {
        attrs.charset = entry.charset;
      }
      if (entry.name) {
        attrs.name = entry.name;
      }
      if (entry.property) {
        attrs.property = entry.property;
      }
      if (entry.content !== undefined) {
        attrs.content = entry.content;
      }
      desired.push({ tag: 'meta', attrs });
    }
  }

  if (head.link) {
    for (const entry of head.link) {
      desired.push(linkDescriptor(entry));
    }
  }

  return desired;
}

/** What `useHead` can add to the current page's head. */
export type ClientHead = Pick<HeadConfig, 'title' | 'titleTemplate' | 'meta' | 'link'>;

type ClientHeadRecord = { head: ClientHead; order: number };

/** The head of the page on screen, as its loader resolved it. */
let loaderHead: HeadConfig | undefined;
/** Overrides on screen, sorted by `order`. */
const overrides: Array<ClientHeadRecord> = [];
/** Overrides wait for the initial page's head, so the SSR tags are marked before a render. */
let started = false;
let nextOrder = 0;

function metaKey(entry: NonNullable<HeadDescriptor['meta']>[number]): string {
  return entry.charset
    ? 'charset'
    : entry.property
      ? `property:${entry.property}`
      : `name:${entry.name ?? ''}`;
}

type HeadLink = NonNullable<HeadDescriptor['link']>[number];

function linkDescriptor(entry: HeadLink): HeadElementDescriptor {
  const attrs: Record<string, string> = {};
  for (const [key, value] of Object.entries(entry)) {
    if (value !== null && value !== undefined) {
      attrs[key.toLowerCase()] = value;
    }
  }
  return { tag: 'link', attrs };
}

/** Read a link attribute whatever its case, as the DOM does (`hrefLang` is `hreflang`). */
function linkAttr(entry: HeadLink, name: string): string {
  for (const [key, value] of Object.entries(entry)) {
    if (key.toLowerCase() === name && value !== undefined) {
      return value.toLowerCase();
    }
  }
  return '';
}

/**
 * Which existing links an override link replaces: those with the same key. Icons share one key,
 * single-instance rels and alternates (by language, type and media) have their own, and any
 * other link only replaces an exact copy of itself, so it is added alongside the rest.
 */
function linkKey(entry: HeadLink): string {
  const tokens = entry.rel.toLowerCase().split(/\s+/).filter(Boolean);
  const rel = tokens.join(' ');
  if (
    tokens.includes('icon') &&
    tokens.every((token) => token === 'icon' || token === 'shortcut')
  ) {
    return 'icon';
  }
  if (['apple-touch-icon', 'mask-icon', 'canonical', 'manifest'].includes(rel)) {
    return rel;
  }
  if (rel === 'alternate') {
    return [rel, ...['hreflang', 'type', 'media'].map((name) => linkAttr(entry, name))].join('\n');
  }
  return elementDescriptorSignature(linkDescriptor({ ...entry, rel }));
}

/**
 * The loader's head with the overrides applied in order. The latest override's title replaces
 * the loader's, wrapped by that override's `titleTemplate`, else the loader's. An override with
 * only a `titleTemplate` wraps the resulting title from outside, the later one outermost. Meta
 * entries replace the one with the same `name` or `property`, and links replace the earlier
 * links {@link linkKey} matches.
 */
function mergeClientHead(
  base: HeadConfig | undefined,
  layers: ReadonlyArray<ClientHead>,
): HeadDescriptor | undefined {
  if (layers.length === 0) {
    return base;
  }
  let title: string | undefined;
  let template = base?.titleTemplate;
  const wrappers: Array<string> = [];
  const meta = new Map(base?.meta?.map((entry) => [metaKey(entry), entry]));
  let link = base?.link ?? [];
  for (const layer of layers) {
    if (layer.title !== undefined) {
      title = layer.title;
      template = layer.titleTemplate ?? base?.titleTemplate;
    } else if (layer.titleTemplate) {
      wrappers.push(layer.titleTemplate);
    }
    for (const entry of layer.meta ?? []) {
      meta.set(metaKey(entry), entry);
    }
    if (layer.link?.length) {
      const keys = new Set(layer.link.map(linkKey));
      link = [...link.filter((entry) => !keys.has(linkKey(entry))), ...layer.link];
    }
  }
  const { titleTemplate: _, ...head } = base ?? {};
  return {
    ...head,
    title: resolvePageTitle({ page: title, fallback: base?.title, template, wrappers }),
    ...(meta.size > 0 && { meta: [...meta.values()] }),
    ...(link.length > 0 && { link }),
  };
}

function render(): void {
  reconcileHead(
    mergeClientHead(
      loaderHead,
      overrides.map((record) => record.head),
    ),
  );
}

/**
 * Mark SSR-rendered head tags so they are cleaned up on the first SPA navigation.
 * Call once after hydration with the initial page's head descriptor.
 */
export function initClientHead(head: HeadConfig | undefined): void {
  loaderHead = head;
  started = true;
  markServerHead(head);
  if (overrides.length > 0) {
    render();
  }
}

/**
 * Apply a navigation's head. The overrides still mounted are applied on top, so it does not
 * matter whether the outgoing page's overrides are removed before or after this runs.
 */
export function applyClientHead(head: HeadConfig | undefined): void {
  loaderHead = head;
  started = true;
  render();
}

/**
 * Reserve a place in the override order. Adapters call this when a component first renders,
 * so a parent's override sits under its children's even though their effects run first.
 */
export function clientHeadOrder(): number {
  return nextOrder++;
}

/** A mounted override, from {@link addClientHead}. */
export type ClientHeadEntry = {
  /** Replace this override's head, keeping its place in the order. */
  update(head: ClientHead): void;
  /** Remove this override and restore what it covered. */
  dispose(): void;
};

/**
 * Add to the current page's head until disposed. Overrides apply in `order`, the later one
 * winning, on top of the head from the page's loader.
 */
export function addClientHead(
  head: ClientHead,
  order: number = clientHeadOrder(),
): ClientHeadEntry {
  const record: ClientHeadRecord = { head, order };
  const index = overrides.findIndex((existing) => existing.order > order);
  overrides.splice(index === -1 ? overrides.length : index, 0, record);
  if (started) {
    render();
  }
  return {
    update(next) {
      record.head = next;
      if (started && overrides.includes(record)) {
        render();
      }
    },
    dispose() {
      const at = overrides.indexOf(record);
      if (at === -1) {
        return;
      }
      overrides.splice(at, 1);
      if (started) {
        render();
      }
    },
  };
}

function markServerHead(head: HeadDescriptor | undefined): void {
  if (!head) {
    return;
  }

  if (head.meta) {
    for (const entry of head.meta) {
      const selector = entry.charset
        ? 'meta[charset]'
        : entry.property
          ? `meta[property="${entry.property}"]`
          : entry.name
            ? `meta[name="${entry.name}"]`
            : null;
      if (!selector) {
        continue;
      }
      const el = document.head.querySelector(selector);
      if (el) {
        el.setAttribute(ATTR, '');
      }
    }
  }

  if (head.link) {
    for (const entry of head.link) {
      const el = document.head.querySelector(
        `link[rel="${entry.rel}"][href="${entry.href}"]:not([${ATTR}])`,
      );
      if (el) {
        el.setAttribute(ATTR, '');
      }
    }
  }
}

/**
 * Reconcile the managed head tags and title to a descriptor.
 * Preserves existing managed tags when their final attributes are unchanged.
 */
function reconcileHead(head: HeadDescriptor | undefined): void {
  const existing = new Map<string, Array<Element>>();
  for (const el of document.head.querySelectorAll(`[${ATTR}]`)) {
    const signature = elementSignature(el);
    const elements = existing.get(signature);
    if (elements) {
      elements.push(el);
    } else {
      existing.set(signature, [el]);
    }
  }

  const desiredElements: Array<Element> = [];
  for (const descriptor of head ? collectDesiredHeadElements(head) : []) {
    const signature = elementDescriptorSignature(descriptor);
    const elements = existing.get(signature);
    const preserved = elements?.shift();
    if (elements && elements.length === 0) {
      existing.delete(signature);
    }
    desiredElements.push(preserved ?? createHeadElement(descriptor));
  }

  for (const elements of existing.values()) {
    for (const el of elements) {
      el.remove();
    }
  }

  const first = document.head.querySelector(`[${ATTR}]`);
  let previous: Element | null = null;
  for (const el of desiredElements) {
    // Compare elements only: the server's line breaks don't put an unchanged tag out of place, and
    // moving a preload or stylesheet link loads it again.
    if (el !== (previous ? previous.nextElementSibling : first)) {
      // Insert right after the previous tag. Any node that follows it, even a line break, can open
      // a framework's range, which is removed with everything in it.
      document.head.insertBefore(el, previous ? previous.nextSibling : first);
    }
    previous = el;
  }

  document.title = head?.title ?? '';
}
