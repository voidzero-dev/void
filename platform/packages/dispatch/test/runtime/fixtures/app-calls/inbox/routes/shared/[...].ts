import { defineHandler } from 'void';
import { visit } from '../../lib/seen.ts';

// A granted trailing catch-all, which the router runs for `/shared` too. POST only, so the root
// catch-all (GET only) can't take the call in its place.
export const allowApps = ['dashboard'];

export const POST = defineHandler((c) => c.json({ ...visit(c.req.raw), route: 'shared' }));
