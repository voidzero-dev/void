import { defineHandler } from 'void';
import { callApp } from 'void/apps';
import { checkComputer } from '../src/computers';

export const GET = defineHandler(async (c) => {
  const computer = checkComputer(c.req.raw);
  if (!computer) {
    return c.text('Unknown computer', 401);
  }

  return callApp('workshop', `/computers/${computer.id}`, {
    headers: { upgrade: 'websocket' },
  });
});
