import { defineHandler } from 'void';
import { AppCallError, callApp } from 'void/apps';

// Opens `?path=` on workshop, with this request's headers when `?pass` is set, and says why it
// couldn't. `?plain` makes an ordinary call, and `?timeout=` gives up after that many ms.
export const GET = defineHandler(async (c) => {
  const path = c.req.query('path') ?? '/';
  const timeout = c.req.query('timeout');
  try {
    return c.req.query('pass')
      ? await callApp('workshop', new Request(new URL(path, 'https://workshop.test'), c.req.raw))
      : await callApp('workshop', path, {
          headers: c.req.query('plain') ? {} : { upgrade: 'websocket' },
          ...(timeout && { signal: AbortSignal.timeout(Number(timeout)) }),
          ...(c.req.query('aborted') && { signal: AbortSignal.abort() }),
        });
  } catch (error) {
    if (error instanceof AppCallError) {
      return c.json({ appCallError: error.code }, 502);
    }
    return c.json({ threw: (error as Error).name }, 500);
  }
});
