import { defineHandler } from 'void';
import { clearSessionToken } from '../lib/session-cookie.ts';

export const loader = defineHandler((context) => {
  clearSessionToken(context);
  return context.redirect('/login');
});
