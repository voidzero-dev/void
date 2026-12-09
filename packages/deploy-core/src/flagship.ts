import { isRecord } from './is-record.ts';
import { FLAGSHIP_MANIFEST_VERSION } from './manifest-version.ts';

export const FLAGSHIP_BINDING = 'FLAGS';

export function isFlagshipWorkerManifest(manifest: unknown): boolean {
  return (
    isRecord(manifest) &&
    manifest.version === FLAGSHIP_MANIFEST_VERSION &&
    manifest.type !== 'static' &&
    manifest.type !== 'spa' &&
    manifest.static === undefined &&
    isRecord(manifest.bindings) &&
    manifest.bindings.flagship === true
  );
}

export function isFlagshipFlagKey(key: unknown): key is string {
  return typeof key === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(key);
}

type FlagshipJson = FlagshipValue | null;
export type FlagshipValue =
  | boolean
  | string
  | number
  | ReadonlyArray<FlagshipJson>
  | { readonly [key: string]: FlagshipJson };

function isJsonValue(value: unknown, ancestors: Set<object>): boolean {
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
    ([, field]) => 'value' in field && isJsonValue(field.value, ancestors),
  );
  ancestors.delete(value);
  return valid;
}

export function isFlagshipValue(value: unknown): value is FlagshipValue {
  try {
    return value !== null && isJsonValue(value, new Set());
  } catch {
    return false;
  }
}
