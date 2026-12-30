import { defineHandler } from 'void';

export const GET = defineHandler((c) => {
  return c.json({ status: 'ok', app: 'workerd-app' });
});
