import { parse, stringify, unflatten } from 'devalue';
import type { Context } from 'hono';
import { escapeScriptJson } from './script-json.ts';

type AppRequest = Context['req'];
let appSetups: WeakMap<AppRequest, Promise<unknown>> | undefined;

export function requestAppSetup<T>(setup: () => T, request: AppRequest): Promise<T> {
  const cache = (appSetups ??= new WeakMap());
  let pending = cache.get(request);
  if (!pending) {
    pending = Promise.resolve().then(setup);
    cache.set(request, pending);
  }
  return pending as Promise<T>;
}

/**
 * Serialize Pages data without losing supported JavaScript values. Data that
 * plain JSON round-trips exactly is written as JSON, which `decodePageData`
 * already accepts. Everything else uses the devalue envelope, which also keeps
 * deferred metadata visible to existing ISR caches: they must not cache an
 * initial payload whose deferred groups still need to stream.
 */
export function serializePageData(pageObj: unknown): string {
  const { deferred, deferredKeys } = (pageObj ?? {}) as {
    deferred?: unknown;
    deferredKeys?: unknown;
  };
  const pending = deferred !== undefined || deferredKeys !== undefined;
  if (
    !pending &&
    pageObj !== null &&
    typeof pageObj === 'object' &&
    !Object.hasOwn(pageObj, '__void') &&
    isPlainJson(pageObj, new Set())
  ) {
    return escapeScriptJson(JSON.stringify(pageObj));
  }
  return escapeScriptJson(
    `{"__void":"devalue","data":${stringify(pageObj)}${pending ? ',"deferred":true' : ''}}`,
  );
}

/**
 * Whether `JSON.parse(JSON.stringify(value))` restores `value` exactly: only
 * plain objects and arrays without `toJSON`, strings, booleans, null, and finite
 * numbers, with no shared or cyclic references, which devalue would preserve.
 */
function isPlainJson(value: unknown, seen: Set<object>): boolean {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return true;
    case 'number':
      return Number.isFinite(value) && (value !== 0 || 1 / value > 0);
    case 'object':
      break;
    default:
      return false;
  }
  if (value === null) {
    return true;
  }
  // JSON can call toJSON or silently drop a then method that devalue would reject.
  if (seen.has(value) || 'toJSON' in value || 'then' in value) {
    return false;
  }
  seen.add(value);
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto === Array.prototype) {
    const items = value as Array<unknown>;
    for (let index = 0; index < items.length; index++) {
      if (!isPlainJsonProperty(Object.getOwnPropertyDescriptor(items, index), seen)) {
        return false;
      }
    }
    return true;
  }
  if (proto !== Object.prototype || Object.getOwnPropertySymbols(value).length > 0) {
    return false;
  }
  for (const key in value) {
    if (
      key === '__proto__' ||
      !isPlainJsonProperty(Object.getOwnPropertyDescriptor(value, key), seen)
    ) {
      return false;
    }
  }
  return true;
}

function isPlainJsonProperty(
  descriptor: PropertyDescriptor | undefined,
  seen: Set<object>,
): boolean {
  // Reading a getter here would consume its value before the serializer reads it.
  return descriptor !== undefined && 'value' in descriptor && isPlainJson(descriptor.value, seen);
}

/**
 * Decode a parsed Pages payload. A payload without the devalue envelope is plain JSON:
 * `serializePageData` writes JSON-safe data that way, and caches may hold pre-devalue JSON.
 */
export function decodePageData<T = unknown>(value: unknown): T {
  if (
    value &&
    typeof value === 'object' &&
    '__void' in value &&
    value.__void === 'devalue' &&
    'data' in value
  ) {
    return unflatten(value.data as Array<unknown> | number) as T;
  }
  return value as T;
}

export function deserializePageData<T = unknown>(text: string): T {
  return decodePageData<T>(JSON.parse(text));
}

const APP_STATE_ID = '__VOID_APP_STATE__';

export function appStateScript(hooks?: { dehydrate?: () => unknown }): string {
  const state = hooks?.dehydrate ? hooks.dehydrate() : undefined;
  return state === undefined
    ? ''
    : `\n  <script type="application/json" id="${APP_STATE_ID}">${escapeScriptJson(stringify(state))}</script>`;
}

export function hydrateAppState(hooks?: { hydrate?: (state: unknown) => void }): void {
  if (typeof hooks?.hydrate === 'function') {
    const state = document.getElementById(APP_STATE_ID)?.textContent;
    if (state) {
      hooks.hydrate(parse(state));
    }
  }
}

/** Element id of the Markdown page frontmatter that islands read when they hydrate. */
export const ISLAND_FRONTMATTER_ID = '__void_frontmatter';

/**
 * Script tag that carries a Markdown page's frontmatter to its islands, so
 * `useFrontmatter()` returns the same value in the browser as on the server.
 * Empty when the page has no frontmatter.
 */
export function islandFrontmatterScript(frontmatter: Record<string, unknown> | undefined): string {
  if (!frontmatter || Object.keys(frontmatter).length === 0) {
    return '';
  }
  return `<script type="application/json" id="${ISLAND_FRONTMATTER_ID}">${serializePageData(frontmatter)}</script>`;
}
