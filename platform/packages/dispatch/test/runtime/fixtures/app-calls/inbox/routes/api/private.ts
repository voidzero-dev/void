import { defineHandler } from 'void';
import { visit } from '../../lib/seen.ts';

// No `allowApps`: this route takes no app calls.
export const GET = defineHandler((c) => c.json(visit(c.req.raw)));
