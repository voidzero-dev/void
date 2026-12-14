import { defineMiddleware } from 'void';
import type { RouteUrl } from 'void/routes';

// A rewrite only middleware knows. The client router cannot match these URLs, so
// navigating to one asks the server even though the page exports clientProps.
export default defineMiddleware(async (c, next) => {
  const alias = /^\/client-props-alias\/([^/]+)$/.exec(c.req.path);
  if (alias) {
    return c.rewrite(`/client-props/${alias[1]}` as RouteUrl);
  }
  await next();
});
