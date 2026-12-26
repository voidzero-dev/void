import { defineMiddleware } from 'void';

// An old address the app moved, by hand, to a room for people.
export default defineMiddleware((c, next) =>
  c.req.path === '/computers/legacy' ? c.rewrite('/planning/roadmap') : next(),
);
