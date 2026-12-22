import { defineHandler } from 'void';
import { visit } from '../lib/seen.ts';

// A root catch-all that takes the dashboard's calls. Every path no other route file answers
// reaches it, so the gate must still refuse what Better Auth, Void and the route files beside it run.
export const allowApps = ['dashboard'];

export const GET = defineHandler((c) => c.json({ ...visit(c.req.raw), route: 'catch-all' }));
