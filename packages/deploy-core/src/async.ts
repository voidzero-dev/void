/**
 * Deadlines, pools, retries, bounded body reads and per-isolate caches shared
 * by Void's CLI, runtime and platform Workers. Runs in Node and Workers alike,
 * so nothing here imports `node:` modules.
 *
 * @internal Not part of Void's public API; it may change in any release.
 * @module
 */
export { deadline, sleep, within } from './async/deadline.ts';
export { mapPool, retry, type PoolLimits, type RetryPolicy } from './async/pool.ts';
export {
  BodyTooLarge,
  readBytes,
  readJson,
  readText,
  type BodyReadLimits,
  type BodySource,
} from './async/body.ts';
export {
  hex,
  hmacKey,
  isolateCache,
  sha256Hex,
  type IsolateCache,
  type IsolateCacheBounds,
} from './async/cache.ts';

/** The message of a thrown value, whether or not it is an Error. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
