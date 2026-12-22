import { defineHandler } from 'void';
import { live } from '../src/live.ts';

// The same stream without `allowApps`: it takes no app subscriptions.
export const GET = defineHandler((c) => live.connect(c));
export const POST = defineHandler((c) => live.control(c));
