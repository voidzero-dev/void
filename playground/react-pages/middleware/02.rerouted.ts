import { defineMiddleware } from 'void';

// The browser matches /users/rerouted to the users/[id] page, which exports `prefetch`.
// The server renders another page, so the browser tests can check `router.isPrefetched()`.
export default defineMiddleware(async (c, next) => {
  if (c.req.path === '/users/rerouted' && !c.isRewritten()) {
    return c.rewrite('/rerouted');
  }
  await next();
});
