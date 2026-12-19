import { object, string } from 'valibot';
import { defineHandler } from 'void';
import Greet from '../../../workflows/greet.ts';

const params = object({ id: string() });

export const GET = defineHandler.withValidator({ params })(async (c, { params }) => {
  // `get()` throws for an ID that no instance has.
  const instance = await Greet.get(params.id).catch(() => null);
  if (instance === null) {
    return c.json({ id: params.id, found: false }, 404);
  }
  const { status, output } = await instance.status();
  return { id: params.id, status, output: output ?? null };
});
