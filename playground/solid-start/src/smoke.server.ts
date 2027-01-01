import { db } from 'void/db';
import { env } from 'void/env';
import { kv } from 'void/kv';
import { users } from '../db/schema.ts';

export const getSmokeData = async () => {
  'use server';
  const rows = await db.select().from(users).limit(1);
  await kv.put('smoke', 'ok');
  return {
    d1User: rows[0]?.name ?? 'none',
    kvValue: (await kv.get<string>('smoke')) ?? 'none',
    runtime: navigator.userAgent,
    schemaDefault: env.SCHEMA_DEFAULT,
  };
};

export const getCount = async () => {
  'use server';
  return 42;
};
