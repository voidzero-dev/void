/**
 * The callee's own check of an app call (record 0105), and the one that decides: the handler Hono
 * matched must be a route file whose `allowApps` names the caller. It runs as the routed app's
 * first middleware, before Better Auth, routing rules, app middleware or any handler, on every
 * hop that delivers calls: platform dispatch, the native `VoidAppCall` entrypoint and `void dev`.
 * It records its decision on the call's scope, from which the runtime's entry answers a refusal
 * with `Void-App-Error: refused`, as dispatch does. Only the route table of an app with `callers`
 * mounts it.
 */
import { isWebSocketUpgrade } from '@void/edge/app-call';
import type { MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';
import { isVoidInternalPath } from '../routing/internal-path.ts';
import { answeringRouteHandler } from '../routing/pages.ts';
import { exemptFromRoutingRules } from '../routing/rule-exemption.ts';
import { readAppCallScope } from './state.ts';

const grants = new WeakMap<object, ReadonlyArray<string>>();
const socketGrants = new WeakMap<object, ReadonlyArray<string>>();

/** Marks a route file's handler with the `callers` names its `allowApps` grants. */
export function grantAppCalls<T extends object>(handler: T, apps: ReadonlyArray<string>): T {
  grants.set(handler, apps);
  return handler;
}

/** Marks a WebSocket route's handler with the `callers` names that may open it. */
export function grantAppSockets<T extends object>(handler: T, apps: ReadonlyArray<string>): T {
  socketGrants.set(handler, apps);
  return handler;
}

/**
 * Refuses an app call unless the handler that answers it is a route file whose `allowApps` names
 * the caller. Better Auth, Void's own endpoints, pages, and a request only middleware or the
 * not-found handler would answer are refused too: none of them is such a route file. A call that
 * opens a WebSocket needs a WebSocket route's own `allowApps`, and a plain call never runs one.
 */
export const appCallRouteGate: MiddlewareHandler = async (c, next) => {
  const scope = readAppCallScope();
  const app = scope?.incoming?.app;
  if (!scope || app === undefined) {
    return next();
  }
  // A `c.rewrite()` in the handler admitted here runs the gate again, and is the callee's own choice.
  // So does a call the handler makes to its own app with `fetch` from `void/client`.
  if (scope.routeGate === 'admitted') {
    exemptFromRoutingRules();
    return next();
  }
  const handler = answeringRouteHandler(matchedRoutes, c);
  const granted = isWebSocketUpgrade(c.req.raw) ? socketGrants : grants;
  if (isVoidInternalPath(c.req.path) || !handler || !granted.get(handler)?.includes(app)) {
    // The entry answers with `Void-App-Error`, after it strips any the app set itself.
    scope.routeGate = 'refused';
    return c.body(null, 403);
  }
  scope.routeGate = 'admitted';
  // So no routing rule or fallback moves the call off the route checked here.
  exemptFromRoutingRules();
  return next();
};
