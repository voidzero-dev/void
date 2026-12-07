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
