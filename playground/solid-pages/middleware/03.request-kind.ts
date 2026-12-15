import { defineMiddleware } from 'void';
import type { CloudContext } from 'void';

// Reports what global middleware learns about each request, for the Pages client
// tests. Behind a cookie, because asking how a page was requested keeps a full
// page load's data out of client navigations, which other tests would notice.
function requestKind(c: CloudContext): string {
  if (!c.isPageRequest()) {
    return 'none';
  }
  const kind = ['page'];
  if (c.isClientNavigation()) {
    kind.push('navigation');
  }
  if (c.isPrefetch()) {
    kind.push('prefetch');
  }
  return kind.join(' ');
}

export default defineMiddleware(async (c, next) => {
  if (!c.req.header('Cookie')?.includes('void-request-kind=1')) {
    return next();
  }
  const before = requestKind(c);
  await next();
  c.header('X-Request-Kind', before);
  c.header('X-Request-Kind-After', requestKind(c));
});
