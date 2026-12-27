/**
 * `void/apps`: calls to another app (record 0105).
 *
 * The caller declares the apps it calls in `void.config.ts` (`apps: { inbox: { project } }`) and
 * calls them by name. On a Void platform the call goes through dispatch, which checks that the
 * callee lists this app, and carries the person on the current request when Void verified one.
 */
import type { AppCallErrorCode } from '@void/edge/app-call';
import type { AppName } from '../../app-names.ts';
import { sendAppCall } from './send.ts';

export { AppCallError, DEV_APP_CALLS } from './send.ts';
export type { DevAppCallTargets } from './send.ts';
export type { AppCallErrorCode, AppName };

/**
 * Calls `input` (a path such as `/api/notifications`, or a `Request`) on the app this app's config
 * names `name` in `apps`, and returns the callee's response, whatever its status. The call carries
 * the person on the current request when Void verified one, for the first 60 seconds of that
 * request. Otherwise it goes as this app alone, as from crons, queues and Durable Objects. Throws
 * `AppCallError` when the call was refused or couldn't be delivered.
 *
 * A redirect comes back as the response too, whatever `redirect` says, so the call never says who
 * it is for to another site.
 *
 * Without a `signal` in `init`, the call aborts if the callee's headers take over 5 seconds; a
 * response body may then stream for as long as it needs. A callee that reads an upload before it
 * answers must do so within those 5 seconds, so pass a longer `signal` for a large upload. A
 * `signal` in `init` replaces the default and covers the whole call, body included. A `Request`
 * input's own signal always aborts the call too, unlike `fetch`, which drops it for `init`'s. Pass
 * a shorter `AbortSignal.timeout()` for a call on a page's critical path.
 */
export function callApp(
  name: AppName,
  input: string | Request,
  init?: RequestInit,
): Promise<Response> {
  return sendAppCall(name, input, init, 'request');
}
