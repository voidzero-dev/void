import { defineHandler } from 'void';
import { visit } from '../../../lib/seen.ts';

// A static sibling of `[id].ts` without `allowApps`: the dynamic route's grant doesn't cover it.
export const GET = defineHandler((c) => c.json(visit(c.req.raw)));
