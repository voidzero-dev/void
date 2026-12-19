import { defineHandler } from 'void';
import { kv } from 'void/kv';

export const GET = defineHandler(async () => {
  const listed = await kv.list();
  return { keys: listed.keys.map((entry) => entry.name).sort() };
});
