import { NONCE, secureHeaders } from 'hono/secure-headers';
import { defineMiddleware } from 'void';

// The policy from the CSP docs, sent for one page so the browser tests can check that
// nothing Void or the framework renders breaks it, including tags nonced with useNonce().
const csp = secureHeaders({
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'", NONCE],
    styleSrc: ["'self'", NONCE],
    connectSrc: ["'self'"],
    styleSrcAttr: ["'unsafe-inline'"],
    imgSrc: ["'self'", 'data:'],
    objectSrc: ["'none'"],
    baseUri: ["'none'"],
  },
});

export default defineMiddleware(async (c, next) => {
  if (c.req.path === '/csp-nonce') {
    return csp(c, next);
  }
  await next();
});
