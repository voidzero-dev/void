/**
 * On `void dev`, another app's dev server delivers its calls with `Void-Caller-Project`, and this
 * dev server checks them against its own `callers` (record 0105). Only the dev worker entry of an
 * app with `callers` passes this to the runtime's entry, so no production build contains it.
 */
import type { AppCallGate } from '@void/deploy-core';
import { VoidHeader } from '@void/edge';
import { stripAppCallRequestHeaders } from '@void/edge/app-call';
import { admitAppCall } from './admit.ts';
import type { EnteredAppCall } from './entry.ts';

/**
 * The call another dev server sent with `request`, its refusal, or `null` when it isn't one. As
 * dispatch does on a platform, the app gets the call without a client address, cookie or Access
 * header the caller sent. Dev servers on one host share its cookies, so a caller could otherwise
 * pass on a browser's session with this app.
 */
export function enterDevAppCall(
  request: Request,
  callers: AppCallGate['callers'],
): EnteredAppCall | Response | null {
  const caller = request.headers.get(VoidHeader.CallerProject.name);
  if (caller === null) {
    return null;
  }
  const admitted = admitAppCall(callers, caller, request, '');
  if (admitted instanceof Response) {
    return admitted;
  }
  const headers = new Headers(request.headers);
  stripAppCallRequestHeaders(headers);
  return {
    scope: { incoming: admitted, outgoing: null },
    request: new Request(request, { headers }),
  };
}
