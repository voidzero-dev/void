import { defineHandler } from 'void';
import { visit } from '../../lib/seen.ts';

// No `allowApps`. The router runs this for `/files` too, not the granted root catch-all.
export const GET = defineHandler((c) => c.json(visit(c.req.raw)));
