import { number, object, string } from 'valibot';
import { defineHandler } from 'void';
import { kv } from 'void/kv';

const params = object({ key: string() });
const entry = object({ text: string(), n: number() });

type Entry = { text: string; n: number };

export const GET = defineHandler.withValidator({ params })(async (c, { params }) => {
  const value = await kv.get<Entry>(params.key);
  if (value === null) {
    return c.json({ key: params.key, found: false }, 404);
  }
  return { key: params.key, found: true, value };
});

export const PUT = defineHandler.withValidator({ params, body: entry })(async (
  _c,
  { params, body },
) => {
  await kv.put(params.key, body);
  return { key: params.key, stored: true };
});

export const DELETE = defineHandler.withValidator({ params })(async (_c, { params }) => {
  await kv.delete(params.key);
  return { key: params.key, deleted: true };
});
