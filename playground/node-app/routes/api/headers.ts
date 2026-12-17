import { defineHandler } from 'void';

// Echoes what reached app code and sets an asserted header, for the Void header boundary test.
export const GET = defineHandler((c) => {
  c.header('void-future', 'app');
  return c.json({
    accessEmail: c.req.header('void-access-email') ?? null,
    pages: c.req.header('x-voidpages') ?? null,
  });
});
