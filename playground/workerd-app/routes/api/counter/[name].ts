import { object, string } from 'valibot';
import { defineHandler } from 'void';
import { Counter } from '../../../durable-objects/counter.ts';

const params = object({ name: string() });

export const GET = defineHandler.withValidator({ params })(async (_c, { params }) => {
  return { name: params.name, count: await Counter.get(params.name).read() };
});

export const POST = defineHandler.withValidator({ params })(async (_c, { params }) => {
  return { name: params.name, count: await Counter.get(params.name).increment(1) };
});
