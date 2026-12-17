import { sha256Hex } from '@void/deploy-core/async';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import {
  putDurableSnapshotModule,
  putDurableSnapshotObject,
} from '../../src/provisioning/durable-snapshot.ts';
import { r2WorkerModule } from '../../src/worker-upload.ts';
const value = new TextEncoder().encode('immutable release');
function fixture() {
  let stored: Uint8Array | undefined;
  const put = vi.fn(async (_key: string, bytes: Uint8Array) => {
    if (stored) {
      return null;
    }
    stored = bytes;
    return {};
  });
  const get = vi.fn(async () =>
    stored ? { body: new Blob([new Uint8Array(stored)]).stream() } : null,
  );
  return {
    bucket: { put, get } as unknown as Pick<R2Bucket, 'put' | 'get'>,
    put,
    get,
    set: (bytes: Uint8Array) => {
      stored = bytes;
    },
  };
}
afterEach(() => vi.useRealTimers());

it('accepts a landed write whose acknowledgement was lost without writing it again', async () => {
  const f = fixture();
  f.put.mockImplementationOnce(async () => {
    f.set(value);
    throw Error('put: internal error (10001)');
  });
  await putDurableSnapshotObject(f.bucket, 'release/module.js', value);
  expect(f.put).toHaveBeenCalledOnce();
  expect(f.get).toHaveBeenCalledOnce();
  expect(f.put.mock.calls[0]).toEqual([
    'release/module.js',
    value,
    { onlyIf: { etagDoesNotMatch: '*' } },
  ]);
});

it('retries a failed write only after confirming that the object is absent', async () => {
  const digest = await sha256Hex(value);
  vi.useFakeTimers();
  const f = fixture();
  f.put.mockRejectedValueOnce(Error('put: internal error (10001)'));
  const result = putDurableSnapshotObject(f.bucket, 'release/module.js', value, digest);
  await vi.advanceTimersByTimeAsync(200);
  await result;
  expect(f.put).toHaveBeenCalledTimes(2);
  expect(f.get).toHaveBeenCalledOnce();
});

it('rejects changed existing bytes and never overwrites them', async () => {
  const f = fixture();
  f.set(new TextEncoder().encode('other release'));
  await expect(putDurableSnapshotObject(f.bucket, 'release/module.js', value)).rejects.toThrow(
    'snapshot changed',
  );
  expect(f.put).toHaveBeenCalledOnce();
});

it('does not retry when inspection fails after an ambiguous write', async () => {
  const f = fixture();
  f.put.mockRejectedValueOnce(Error('put failed'));
  f.get.mockRejectedValueOnce(Error('read failed'));
  await expect(putDurableSnapshotObject(f.bucket, 'release/module.js', value)).rejects.toThrow(
    'read failed',
  );
  expect(f.put).toHaveBeenCalledOnce();
});

it('bounds persistent failures after three inspected attempts', async () => {
  const digest = await sha256Hex(value);
  vi.useFakeTimers();
  const f = fixture();
  f.put.mockRejectedValue(Error('put failed'));
  const result = expect(
    putDurableSnapshotObject(f.bucket, 'release/module.js', value, digest),
  ).rejects.toThrow('Could not store');
  await vi.advanceTimersByTimeAsync(600);
  await result;
  expect(f.put).toHaveBeenCalledTimes(3);
  expect(f.get).toHaveBeenCalledTimes(3);
});

it('stops without retrying when a streamed module fails its integrity check', async () => {
  const digest = await sha256Hex(value);
  const source = {
    get: async () => ({ body: new Blob(['changed']).stream() }),
  } as unknown as Pick<R2Bucket, 'get'>;
  const module = r2WorkerModule(
    source,
    {
      name: 'index.js',
      key: 'input/0',
      type: 'application/javascript+module',
      size: value.byteLength,
      sha256: digest,
    },
    { missing: 'module missing', changed: 'module changed' },
  );
  const put = vi.fn(async (_key: string, body: ReadableStream<Uint8Array>) => {
    await new Response(body).arrayBuffer();
    return {};
  });
  const get = vi.fn();
  await expect(
    putDurableSnapshotModule(
      { put, get } as unknown as Pick<R2Bucket, 'put' | 'get'>,
      'release/index.js',
      module,
      digest,
    ),
  ).rejects.toThrow('module changed');
  expect(put).toHaveBeenCalledOnce();
  expect(get).not.toHaveBeenCalled();
});

it('accepts an identical existing object after its conditional write is rejected', async () => {
  const f = fixture();
  f.set(value);
  await putDurableSnapshotObject(f.bucket, 'release/module.js', value);
  expect(f.put).toHaveBeenCalledOnce();
  expect(f.get).toHaveBeenCalledOnce();
});

it('stops waiting for a module write when the snapshot is aborted, and ends its body', async () => {
  const digest = await sha256Hex(value);
  const module = {
    name: 'index.js',
    type: 'application/javascript+module',
    size: value.byteLength + 1,
    sha256: digest,
    // A source that never finishes, like a stalled storage read.
    open: async () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(value);
        },
      }),
  };
  let bodyError: unknown;
  const put = vi.fn(async (_key: string, body: ReadableStream<Uint8Array>) => {
    try {
      await new Response(body).arrayBuffer();
    } catch (error) {
      bodyError = error;
    }
    // R2 does not take a signal: this write never answers.
    return new Promise<never>(() => {});
  });
  const get = vi.fn();
  const controller = new AbortController();
  const timeout = new Error('snapshot deadline');
  const result = putDurableSnapshotModule(
    { put, get },
    'release/index.js',
    module,
    digest,
    controller.signal,
  );
  await vi.waitFor(() => expect(put).toHaveBeenCalledOnce());
  controller.abort(timeout);
  await expect(result).rejects.toBe(timeout);
  await vi.waitFor(() => expect(bodyError).toBe(timeout));
  expect(get).not.toHaveBeenCalled();
});

it('does not start a write after the snapshot is aborted', async () => {
  const f = fixture();
  const timeout = new Error('snapshot deadline');
  await expect(
    putDurableSnapshotObject(
      f.bucket,
      'release/module.js',
      value,
      undefined,
      AbortSignal.abort(timeout),
    ),
  ).rejects.toBe(timeout);
  expect(f.put).not.toHaveBeenCalled();
});

it.each(['during the read', 'before GET returns'])(
  'cancels the verification body when the snapshot is aborted %s',
  async (when) => {
    const pull = vi.fn();
    let respond!: () => void;
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
    const get = vi.fn(
      () =>
        new Promise((resolve) => {
          respond = () => resolve({ body });
        }),
    );
    const bucket = {
      put: async () => null,
      get,
    } as unknown as Pick<R2Bucket, 'put' | 'get'>;
    const controller = new AbortController();
    const timeout = new Error('snapshot deadline');
    const result = putDurableSnapshotObject(bucket, 'existing', value, 'digest', controller.signal);
    await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
    if (when === 'during the read') {
      respond();
      await vi.waitFor(() => expect(pull).toHaveBeenCalledOnce());
    }
    controller.abort(timeout);
    await expect(result).rejects.toBe(timeout);
    respond();
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith(timeout));
    expect(body.locked).toBe(false);
  },
);

it('ends the upload body even while the source is still opening', async () => {
  let respond!: (stream: ReadableStream<Uint8Array>) => void;
  const open = vi.fn(
    () =>
      new Promise<ReadableStream<Uint8Array>>((resolve) => {
        respond = resolve;
      }),
  );
  const module = { name: 'app.js', type: 'text/javascript', size: 1, open };
  const put = vi.fn(async (_key: string, body: ReadableStream<Uint8Array>) => {
    await new Response(body).arrayBuffer();
    return {};
  });
  const controller = new AbortController();
  const timeout = new Error('snapshot deadline');
  const result = putDurableSnapshotModule(
    { put, get: vi.fn() } as unknown as R2Bucket,
    'release/app.js',
    module,
    'digest',
    controller.signal,
  );
  await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
  controller.abort(timeout);
  await expect(result).rejects.toBe(timeout);
  await vi.waitFor(() =>
    expect(put.mock.settledResults[0]).toMatchObject({ type: 'rejected', value: timeout }),
  );
  const cancel = vi.fn();
  respond(new ReadableStream({ cancel }));
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith(timeout));
});
