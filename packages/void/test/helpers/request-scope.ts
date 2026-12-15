import type { MiddlewareHandler } from 'hono';
import { openRequest } from '../../src/runtime/request-scope.ts';

/**
 * Open one request per app request, as a generated app's request middleware does, for a test
 * app that runs Void middleware without the routing runtime.
 */
export const openTestRequest: MiddlewareHandler = (c, next) =>
  openRequest({ label: `${c.req.method} ${c.req.path}` }, () => next(), true);
