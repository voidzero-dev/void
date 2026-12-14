import { defineHandler } from 'void';

// Echoes what reached app code, for the Void header boundary test.
export const GET = defineHandler((c) => {
  return c.json({
    accessEmail: c.req.header('void-access-email') ?? null,
    pages: c.req.header('x-void-pages') ?? null,
  });
});
