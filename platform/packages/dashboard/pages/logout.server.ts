import { deleteCookie, getCookie } from 'hono/cookie';
import { defineHandler } from 'void';
import { fetchApi } from '../lib/api.ts';
import { dashboardRequestOrigin } from '../lib/origin.ts';

// Signing out is a POST so another site can't do it with a link or image. A visit to the old
// GET URL goes home instead of rendering an empty page.
export const loader = defineHandler((context) => context.redirect('/'));

export const action = defineHandler(async (context) => {
  if (context.req.header('Origin') !== dashboardRequestOrigin(context)) {
    return context.text('This request could not be verified. Refresh the page and try again.', 403);
  }
  const token = getCookie(context, 'void_token');
  if (token) {
    // Revoke the sign-in on the platform, not just in this browser. Clear the cookie even if
    // that fails, so the browser no longer holds the token.
    await fetchApi(context, '/auth/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    }).catch((error: unknown) => console.error('Failed to revoke dashboard session', error));
  }
  deleteCookie(context, 'void_token', { path: '/' });
  return context.redirect('/login', 303);
});
