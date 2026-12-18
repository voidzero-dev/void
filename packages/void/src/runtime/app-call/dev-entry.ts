/**
 * On `void dev`, another app's dev server delivers its calls with `Void-Caller-Project`, and this
 * dev server checks them against its own `callers` (record 0105). Only the dev worker entry of an
 * app with `callers` passes this to the runtime's entry, so no production build contains it.
 */
import type { AppCallGate } from '@void/deploy-core';
import { VoidHeader } from '@void/edge';
import { admitAppCall } from './admit.ts';
import type { AppCallScope } from './state.ts';

/** The call another dev server sent with `request`, or its refusal. */
export function enterDevAppCall(
  request: Request,
  callers: AppCallGate['callers'],
): AppCallScope | Response {
  const caller = request.headers.get(VoidHeader.CallerProject.name);
  if (caller === null) {
    return { incoming: null, outgoing: null };
  }
  const admitted = admitAppCall(callers, caller, request, '');
  return admitted instanceof Response ? admitted : { incoming: admitted, outgoing: null };
}
