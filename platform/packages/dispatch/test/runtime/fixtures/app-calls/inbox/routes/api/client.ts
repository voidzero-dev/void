import { defineHandler } from 'void';

export const allowApps = ['dashboard'];

// The host the inbox is called at, and what it would take for its client: the caller is another
// app, not one.
export const GET = defineHandler((c) =>
  c.json({
    host: new URL(c.req.url).host,
    connectingIp: c.req.header('cf-connecting-ip') ?? null,
    forwardedFor: c.req.header('x-forwarded-for') ?? null,
    realIp: c.req.header('x-real-ip') ?? null,
    cf: (c.req.raw as Request & { cf?: Record<string, unknown> }).cf ?? null,
  }),
);
