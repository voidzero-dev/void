import { defineHandler } from 'void';
import { visit } from '../../../lib/seen.ts';

export const allowApps = ['dashboard'];

export const GET = defineHandler((c) => c.json(visit(c.req.raw)));
