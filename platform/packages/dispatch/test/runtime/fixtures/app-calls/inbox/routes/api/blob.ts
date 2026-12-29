import { defineHandler } from 'void';

export const allowApps = ['dashboard'];

const CHUNK = 64 * 1024;

// `?bytes=` of binary in 64 KiB chunks, chunk `k` filled with byte `k % 251`. After the first
// chunk it waits `?pause=` milliseconds, so the test can tell whether a hop buffered the body.
export const GET = defineHandler((c) => {
  const total = Number(c.req.query('bytes'));
  const pause = Number(c.req.query('pause') ?? 0);
  let sent = 0;
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index === 1 && pause > 0) {
        await scheduler.wait(pause);
      }
      const size = Math.min(CHUNK, total - sent);
      controller.enqueue(new Uint8Array(size).fill(index % 251));
      sent += size;
      index++;
      if (sent >= total) {
        controller.close();
      }
    },
  });
  return new Response(body, {
    headers: { 'content-type': 'application/octet-stream', 'content-length': String(total) },
  });
});
