/**
 * The callee's own check of an app call (record 0105), and the one that decides: the handler Hono
 * matched must be a route file whose `allowApps` names the caller. It runs as the routed app's
 * first middleware, before Better Auth, routing rules, app middleware or any handler, on every
 * hop that delivers calls: platform dispatch, the native `VoidAppCall` entrypoint and `void dev`.
 * Only the route table of an app with `callers` mounts it.
 */
import type { MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';
import { isVoidInternalPath } from '../routing/internal-path.ts';
import { answeringRouteHandler } from '../routing/pages.ts';
import { exemptFromRoutingRules } from '../routing/rule-exemption.ts';
import { readAppCallScope } from './state.ts';

const grants = new WeakMap<object, ReadonlyArray<string>>();

/** Marks a route file's handler with the `callers` names its `allowApps` grants. */
export function grantAppCalls<T extends object>(handler: T, apps: ReadonlyArray<string>): T {
  grants.set(handler, apps);
  return handler;
}

/**
 * Refuses an app call unless the handler that answers it is a route file whose `allowApps` names
 * the caller. Better Auth, Void's own endpoints, pages, and a request only middleware or the
 * not-found handler would answer are refused too: none of them is such a route file. The refusal
 * is the callee's own plain 403; only dispatch answers with `Void-App-Error`.
 */
export const appCallRouteGate: MiddlewareHandler = async (c, next) => {
  const app = readAppCallScope()?.incoming?.app;
  if (app === undefined) {
    return next();
  }
  const handler = answeringRouteHandler(matchedRoutes, c);
  if (isVoidInternalPath(c.req.path) || !handler || !grants.get(handler)?.includes(app)) {
    return c.text('Forbidden', 403, { 'Cache-Control': 'no-store' });
  }
  // So a rewrite can't move the call off the route checked here.
  exemptFromRoutingRules(c.req.raw);
  return next();
};
