import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  DirectR2PutError,
  R2_PUT_CONCURRENCY,
  R2_PUT_MAX_BYTES_IN_FLIGHT,
  r2ErrorCode,
  uploadAssetsToR2,
} from '../../src/cli/direct-r2-upload.ts';
import type { DirectR2PutItem } from '../../src/cli/direct-r2-upload.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';

function makeItem(
  path: string,
  hash: string,
  body = Buffer.from(`bytes-${path}`),
): DirectR2PutItem {
  return {
    path,
    hash,
    size: body.length,
    body: () => body,
    url: `https://r2/${hash}`,
    headers: { 'Content-Md5': 'aGVsbG8=', 'Content-Type': 'text/plain' },
  };
}

const cliLog = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  path: '/tmp/test.jsonl',
  close: vi.fn(),
} as const;

beforeEach(() => {
  cliLog.info.mockReset();
  cliLog.warn.mockReset();
  cliLog.error.mockReset();
  cliLog.debug.mockReset();
});

describe('uploadAssetsToR2', () => {
  it('PUTs each item once when all succeed', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
    const items = [makeItem('/a.html', 'h1'), makeItem('/b.css', 'h2'), makeItem('/c.js', 'h3')];

    await uploadAssetsToR2(items, cliLog, fetchMock);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const urls = new Set(fetchMock.mock.calls.map(([u]) => u));
    expect(urls).toEqual(new Set(['https://r2/h1', 'https://r2/h2', 'https://r2/h3']));

    // Per-asset start/end events.
    const startEvents = cliLog.info.mock.calls.filter(([msg]) => msg === 'r2_put_start');
    const endEvents = cliLog.info.mock.calls.filter(([msg]) => msg === 'r2_put_end');
    expect(startEvents).toHaveLength(3);
    expect(endEvents).toHaveLength(3);
  });

  it('passes presigned headers verbatim and uses PUT method', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));

    await uploadAssetsToR2([makeItem('/a.html', 'h1')], cliLog, fetchMock);

    const [, init] = fetchMock.mock.calls[0];
    expect(init.method).toBe('PUT');
    expect(init.headers['Content-Md5']).toBe('aGVsbG8=');
    expect(init.headers['Content-Type']).toBe('text/plain');
    expect(init.body).toBeInstanceOf(Uint8Array);
  });

  it.each([429, 503])('retries transient HTTP %s responses then succeeds', async (status) => {
    vi.useFakeTimers();
    let attempts = 0;
    const attemptTimes: Array<number> = [];
    const fetchMock = vi.fn().mockImplementation(() => {
      attemptTimes.push(Date.now());
      attempts++;
      if (attempts < 3) {
        return Promise.resolve(new Response('temporary failure', { status }));
      }
      return Promise.resolve(new Response(null, { status: 200 }));
    });

    try {
      const upload = uploadAssetsToR2([makeItem('/x.css', 'h-x')], cliLog, fetchMock).catch(
        (error: unknown) => error,
      );
      await vi.runAllTimersAsync();
      expect(await upload).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const retries = cliLog.warn.mock.calls.filter(([msg]) => msg === 'r2_put_retry');
    expect(retries).toHaveLength(2);
    expect(retries[0][1]).toMatchObject({ attempt: 1, status });
    expect(retries[1][1]).toMatchObject({ attempt: 2, status });
    if (status === 429) {
      expect(attemptTimes[1] - attemptTimes[0]).toBeGreaterThanOrEqual(1000);
      expect(attemptTimes[2] - attemptTimes[1]).toBeGreaterThanOrEqual(1000);
    }
  });

  it('throws DirectR2PutError on 4xx without retry', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('SignatureMismatch', { status: 403 }));

    await expect(
      uploadAssetsToR2([makeItem('/oops.html', 'h-oops')], cliLog, fetchMock),
    ).rejects.toMatchObject({
      name: 'DirectR2PutError',
      status: 403,
      hash: 'h-oops',
      path: '/oops.html',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  const r2ErrorXml = (code: string) =>
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>details</Message></Error>`;

  it.each([
    [403, 'SignatureDoesNotMatch'],
    [403, 'AccessDenied'],
    [403, 'InvalidAccessKeyId'],
    [401, 'Unauthorized'],
    [400, 'InvalidArgument'],
    [400, 'AuthorizationHeaderMalformed'],
  ])('names the platform R2 credentials for HTTP %s %s', async (status, code) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(r2ErrorXml(code), { status }));

    const error = await uploadAssetsToR2([makeItem('/a.js', 'h-a')], cliLog, fetchMock).catch(
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(DirectR2PutError);
    const putError = error as DirectR2PutError;
    expect(putError.code).toBe(code);
    expect(putError.status).toBe(status);
    expect(putError.body).toBe(r2ErrorXml(code));
    expect(putError.message).toContain(`R2 rejected the upload signature (${code}) for /a.js`);
    expect(putError.message).toContain('Ask the platform operator');
    expect(putError.message).toContain('VOID_PLATFORM_R2_ACCESS_KEY_ID');
    expect(putError.message).toContain('VOID_PLATFORM_R2_SECRET_ACCESS_KEY');
    expect(putError.message).toContain('void platform repair');
    expect(putError.message).toContain(
      'https://void.cloud/guide/platform/installation/credentials#r2-upload-credentials',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The raw R2 body stays in the JSONL log.
    const end = cliLog.error.mock.calls.find(([msg]) => msg === 'r2_put_end');
    expect(end?.[2]).toMatchObject({ status, body: r2ErrorXml(code) });
  });

  it.each([
    [403, r2ErrorXml('ExpiredRequest')],
    [403, r2ErrorXml('SignatureExpired')],
    [403, r2ErrorXml('RequestTimeTooSkewed')],
    [400, r2ErrorXml('BadDigest')],
    [400, r2ErrorXml('SignatureDoesNotMatch')],
    [403, 'SignatureMismatch'],
  ])('keeps the raw R2 response for HTTP %s %s', async (status, body) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(body, { status }));

    const error = (await uploadAssetsToR2([makeItem('/a.js', 'h-a')], cliLog, fetchMock).catch(
      (err: unknown) => err,
    )) as DirectR2PutError;

    expect(error.message).toBe(`R2 PUT failed for /a.js (h-a): ${status} ${body}`);
    expect(error.message).not.toContain('VOID_PLATFORM_R2');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['', undefined],
    ['SignatureMismatch', undefined],
    ['<Error><Code>AccessDenied', undefined],
    ['<Error><Code></Code></Error>', undefined],
    ['<Error><Code> AccessDenied </Code></Error>', 'AccessDenied'],
    ['<Error><Code>NoSuchBucket</Code><Message>x</Message></Error>', 'NoSuchBucket'],
  ])('reads the S3 error code from %j', (body, code) => {
    expect(r2ErrorCode(body)).toBe(code);
  });

  it.each([429, 500])(
    'throws DirectR2PutError when HTTP %s exceeds retry budget',
    async (status) => {
      vi.useFakeTimers();
      const fetchMock = vi.fn().mockImplementation(() => new Response('boom', { status }));

      try {
        const upload = expect(
          uploadAssetsToR2([makeItem('/x.html', 'h-x')], cliLog, fetchMock),
        ).rejects.toMatchObject({
          name: 'DirectR2PutError',
          status,
          hash: 'h-x',
          path: '/x.html',
        });
        await vi.runAllTimersAsync();
        await upload;
      } finally {
        vi.useRealTimers();
      }
      // 1 initial attempt + 3 retries = 4 calls.
      expect(fetchMock).toHaveBeenCalledTimes(4);
    },
  );

  it('error message identifies the asset path and hash', () => {
    const err = new DirectR2PutError(403, 'h-bad', '/foo.html', 'SignatureMismatch');
    expect(err.message).toContain('/foo.html');
    expect(err.message).toContain('h-bad');
    expect(err.message).toContain('403');
    expect(err.message).toContain('SignatureMismatch');
  });

  it('runs up to R2_PUT_CONCURRENCY small PUTs at once', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchMock = vi.fn().mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      // Yield once so concurrent requests stack up.
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      inFlight--;
      return new Response(null, { status: 200 });
    });

    const items = Array.from({ length: 80 }, (_, i) => makeItem(`/f${i}.html`, `h${i}`));
    await uploadAssetsToR2(items, cliLog, fetchMock);

    expect(fetchMock).toHaveBeenCalledTimes(80);
    expect(maxInFlight).toBe(R2_PUT_CONCURRENCY);
  });

  it('keeps the bytes of open PUTs within R2_PUT_MAX_BYTES_IN_FLIGHT', async () => {
    let bytesInFlight = 0;
    let maxBytesInFlight = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      const size = (init.body as Uint8Array).byteLength;
      bytesInFlight += size;
      inFlight++;
      maxBytesInFlight = Math.max(maxBytesInFlight, bytesInFlight);
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      bytesInFlight -= size;
      inFlight--;
      return new Response(null, { status: 200 });
    });

    const large = Math.floor(R2_PUT_MAX_BYTES_IN_FLIGHT / 3);
    const items = [
      // Larger than the whole budget: uploads on its own.
      makeItem('/huge.js', 'huge', Buffer.alloc(R2_PUT_MAX_BYTES_IN_FLIGHT + 1)),
      ...Array.from({ length: 9 }, (_, i) =>
        makeItem(`/large${i}.js`, `large${i}`, Buffer.alloc(large)),
      ),
    ];
    await uploadAssetsToR2(items, cliLog, fetchMock);

    expect(fetchMock).toHaveBeenCalledTimes(10);
    expect(maxBytesInFlight).toBe(R2_PUT_MAX_BYTES_IN_FLIGHT + 1);
    // Three of the large files fit in the budget at once.
    expect(maxInFlight).toBe(3);
  });

  it('cancels the other open PUTs when one fails', async () => {
    const siblingSignals: Array<AbortSignal | null | undefined> = [];
    const fetchMock = vi.fn().mockImplementation((url: string, init: RequestInit) => {
      if (url === 'https://r2/h-bad') {
        return Promise.resolve(new Response('SignatureMismatch', { status: 403 }));
      }
      const signal = init.signal;
      siblingSignals.push(signal);
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response(null, { status: 200 })), 200);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(signal.reason);
        });
      });
    });
    const items = [makeItem('/slow.js', 'h-slow'), makeItem('/bad.js', 'h-bad')];
    const onAfterPut = vi.fn();

    await expect(uploadAssetsToR2(items, cliLog, fetchMock, onAfterPut)).rejects.toMatchObject({
      name: 'DirectR2PutError',
      status: 403,
      path: '/bad.js',
    });

    expect(siblingSignals).toHaveLength(1);
    expect(siblingSignals[0]?.aborted).toBe(true);
    // The cancelled PUT neither retries nor reports itself uploaded.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onAfterPut).not.toHaveBeenCalled();
    expect(items[0].body).toBeDefined();
  });

  it('returns immediately when items is empty', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    await uploadAssetsToR2([], cliLog, fetchMock);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('surfaces network errors with retry exhaustion', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'));

    try {
      const upload = expect(
        uploadAssetsToR2([makeItem('/n.html', 'h-n')], cliLog, fetchMock),
      ).rejects.toMatchObject({
        name: 'DirectR2PutError',
        status: 0,
        hash: 'h-n',
        path: '/n.html',
      });
      await vi.runAllTimersAsync();
      await upload;
    } finally {
      vi.useRealTimers();
    }
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('reads each body only once its PUT fits the byte budget', async () => {
    let bytesRead = 0;
    let maxBytesRead = 0;
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      bytesRead -= (init.body as Uint8Array).byteLength;
      return new Response(null, { status: 200 });
    });
    const size = Math.floor(R2_PUT_MAX_BYTES_IN_FLIGHT / 4);
    const items = Array.from({ length: 12 }, (_, i): DirectR2PutItem => ({
      ...makeItem(`/f${i}.bin`, `h${i}`),
      size,
      body: () => {
        bytesRead += size;
        maxBytesRead = Math.max(maxBytesRead, bytesRead);
        return Buffer.alloc(size);
      },
    }));
    const seen: Array<string> = [];

    await uploadAssetsToR2(items, cliLog, fetchMock, (item) => {
      seen.push(item.path);
    });

    expect(maxBytesRead).toBe(size * 4);
    expect(seen).toHaveLength(12);
  });

  it('fails without a PUT when reading a body fails', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const item: DirectR2PutItem = {
      ...makeItem('/gone.html', 'h-gone'),
      body: () => Promise.reject(new Error('gone.html changed')),
    };

    await expect(uploadAssetsToR2([item], cliLog, fetchMock)).rejects.toThrow('gone.html changed');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not invoke onAfterPut when the PUT fails', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('SignatureMismatch', { status: 403 }));
    const item = makeItem('/oops.html', 'h-oops');
    const onAfterPut = vi.fn();

    await expect(uploadAssetsToR2([item], cliLog, fetchMock, onAfterPut)).rejects.toBeDefined();

    // Failed upload must not signal "done" via the cleanup hook — callers
    // depend on this to avoid prematurely dropping refs they may need to
    // re-presign / retry against in a future iteration.
    expect(onAfterPut).not.toHaveBeenCalled();
  });
});
