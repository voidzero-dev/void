import { defineHandler } from 'void';

// Planted on purpose for the security smoke: user input goes straight into SQL.
// The deploy scan must report this file. Never copy this pattern.
export const GET = defineHandler(async (c) => {
  const email = c.req.query('email');
  return c.json(await c.env.DB.prepare("SELECT * FROM users WHERE email = '" + email + "'").all());
});
