import { number, object, string } from 'valibot';
import { defineHandler } from 'void';
import Greet from '../../../workflows/greet.ts';

const body = object({ name: string(), seconds: number() });

export const POST = defineHandler.withValidator({ body })(async (_c, { body }) => {
  const instance = await Greet.create({ params: body });
  return { id: instance.id };
});
