import { defineHandler } from 'void';
import { privateRelay } from '../src/live.ts';

export const GET = defineHandler((c) => privateRelay.connect(c));
export const POST = defineHandler((c) => privateRelay.control(c));
