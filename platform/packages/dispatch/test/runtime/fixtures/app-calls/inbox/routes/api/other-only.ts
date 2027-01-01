import { defineHandler } from 'void';
import { visit } from '../../lib/seen.ts';

// Names a caller, but not the dashboard.
export const allowApps = ['other'];

export const GET = defineHandler((c) => c.json(visit(c.req.raw)));
