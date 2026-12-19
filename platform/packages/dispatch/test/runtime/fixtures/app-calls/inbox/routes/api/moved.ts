import { defineHandler } from 'void';

export const allowApps = ['dashboard'];

// Redirects the calling app to `?to=`.
export const GET = defineHandler(
  (c) => new Response(null, { status: 302, headers: { Location: c.req.query('to') ?? '/' } }),
);
