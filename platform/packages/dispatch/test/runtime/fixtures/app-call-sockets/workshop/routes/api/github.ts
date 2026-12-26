import { defineHandler, getCaller } from 'void';

export const allowApps = ['front-door'];
export const GET = defineHandler((c) => c.json({ caller: getCaller() }));
export const POST = GET;
