import { defineHandler } from 'void';
import { log } from '../src/log';

export const GET = defineHandler((c) => c.json(log.splice(0)));
