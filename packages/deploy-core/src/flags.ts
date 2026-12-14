import { isRecord } from './is-record.ts';
import { FLAGS_MANIFEST_VERSION } from './manifest-version.ts';

export const FLAGS_BINDING = 'FLAGS';

/** Flags start at v8; v3–v7 ignore the field. Later versions, such as v9 for Images, keep them. */
export function isWorkerManifestWithFlags(manifest: unknown): boolean {
  return (
    isRecord(manifest) &&
    typeof manifest.version === 'number' &&
    manifest.version >= FLAGS_MANIFEST_VERSION &&
    manifest.type !== 'static' &&
    manifest.type !== 'spa' &&
    manifest.static === undefined &&
    isRecord(manifest.bindings) &&
    manifest.bindings.flagship === true
  );
}

export function isFlagKey(key: unknown): key is string {
  return typeof key === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(key);
}

type FlagJson = FlagValue | null;
export type FlagValue =
  | boolean
  | string
  | number
  | ReadonlyArray<FlagJson>
  | { readonly [key: string]: FlagJson };

function isPlainJsonValue(value: unknown, ancestors: Set<object>): value is FlagJson {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return true;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value);
  }
  if (typeof value !== 'object' || ancestors.has(value)) {
    return false;
  }
  const array = Array.isArray(value);
  const proto: unknown = Object.getPrototypeOf(value);
  if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) {
    return false;
  }
  // Inspect descriptors so validation doesn't invoke getters or custom toJSON methods.
  const fields = Object.getOwnPropertyDescriptors(value);
  if (typeof fields.toJSON?.value === 'function' || fields.toJSON?.get) {
    return false;
  }
  const entries = Object.entries(fields).filter(([, field]) => field.enumerable);
  if (array && (entries.length !== value.length || entries.some(([key], i) => key !== String(i)))) {
    return false;
  }
  ancestors.add(value);
  const valid = entries.every(
    ([, field]) => 'value' in field && isPlainJsonValue(field.value, ancestors),
  );
  ancestors.delete(value);
  return valid;
}

export function isFlagValue(value: unknown): value is FlagValue {
  try {
    return value !== null && isPlainJsonValue(value, new Set());
  } catch {
    return false;
  }
}
