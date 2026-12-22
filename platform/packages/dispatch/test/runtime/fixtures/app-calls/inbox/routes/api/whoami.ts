import { defineHandler } from 'void';
import { visit } from '../../lib/seen.ts';

export const allowApps = ['dashboard'];

const whoami = defineHandler((c) => {
  const response = c.json(visit(c.req.raw));
  // Headers the inbox must not be able to send back to its caller.
  response.headers.append('Set-Cookie', 'inbox-own=1; Path=/');
  const code = c.req.query('app-error');
  if (code) {
    response.headers.set('Void-App-Error', code);
  }
  return response;
});

export const GET = whoami;
export const POST = whoami;
