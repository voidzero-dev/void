import { object, optional, string } from 'valibot';
import { defineHandler } from 'void';

export const GET = defineHandler.withValidator({
  params: object({ name: string() }),
  query: object({ q: optional(string()) }),
})((_c, { params, query }) => {
  return { name: params.name, query: query.q ?? null };
});
