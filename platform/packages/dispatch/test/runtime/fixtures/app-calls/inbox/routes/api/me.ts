import { defineHandler } from 'void';
import { visit } from '../../lib/seen.ts';

// The person's own visit, through Access.
export const GET = defineHandler((c) => c.json(visit(c.req.raw)));
