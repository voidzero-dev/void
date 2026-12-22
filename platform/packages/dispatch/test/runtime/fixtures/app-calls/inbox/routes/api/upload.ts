import { defineHandler } from 'void';

export const allowApps = ['dashboard'];

/** workerd's streaming hash, which the Workers types don't declare on `crypto`. */
type HashStream = WritableStream<Uint8Array> & { digest: Promise<ArrayBuffer> };
const { DigestStream } = crypto as unknown as {
  DigestStream: new (algorithm: string) => HashStream;
};

// Hashes the request body as it streams in, and says when the handler started and finished, so
// the test can tell whether a hop in front of it buffered the body.
export const POST = defineHandler(async (c) => {
  const started = Date.now();
  const digest = new DigestStream('SHA-256');
  let bytes = 0;
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  await c.req.raw.body?.pipeThrough(counter).pipeTo(digest);
  const sha256 = [...new Uint8Array(await digest.digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  return c.json({
    sha256,
    bytes,
    contentType: c.req.header('content-type') ?? null,
    started,
    finished: Date.now(),
  });
});
