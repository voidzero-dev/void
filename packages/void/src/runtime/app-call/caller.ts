/** `getCaller()`, which the root `void` entry exports. Loads in pages too, so imports nothing heavy. */
import type { CallerName } from '../../app-names.ts';
import { readAppCallScope } from './state.ts';

/** The app that made this request, by its name in this app's `callers`. */
export type AppCaller = { app: CallerName };

/**
 * The app that called this route with `callApp()`, by the name this app's `callers` gives it, or
 * `null` on a browser request, cron or queue. For audit and rate limits; `allowApps` already
 * decided whether the call may run.
 */
export function getCaller(): AppCaller | null {
  const incoming = readAppCallScope()?.incoming;
  return incoming ? { app: incoming.app } : null;
}
