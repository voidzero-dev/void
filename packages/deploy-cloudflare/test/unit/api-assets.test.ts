import { describe, expect, it, vi } from 'vite-plus/test';
import {
  CloudflareAssetDigestError,
  cloudflareAssetHash,
  cloudflareAssetUploadLanes,
  createCloudflareApi,
  createCloudflareAssetSession,
  uploadCloudflareAssetBuckets,
  uploadCloudflareAssets,
} from '../../src/api/index.ts';
import type { CloudflareBlake3 } from '../../src/api/index.ts';

type Recorded = { url: string; auth: string | null; body: string };

const NO_RETRIES = { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 };

function fakeCloudflare(
  respond: (request: Recorded, index: number) => Response | Promise<Response>,
) {
  const calls: Array<Recorded> = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const recorded = {
      url: request.url,
      auth: request.headers.get('Authorization'),
      body: await request.text(),
    };
    calls.push(recorded);
    return respond(recorded, calls.length - 1);
  });
  const api = createCloudflareApi({
    auth: () => ({ Authorization: 'Bearer account-token' }),
    fetch,
    retry: NO_RETRIES,
  });
  return { api, calls };
}

const envelope = (result: unknown, status = 200) =>
  Response.json({ success: true, errors: [], messages: [], result }, { status });

/** A stand-in BLAKE3 that "hashes" to the hex of its input, so tests can read what was hashed. */
const recordingHasher: CloudflareBlake3 = () => {
  const parts: Array<Uint8Array> = [];
  return {
    update(input) {
      parts.push(input);
    },
    finalize() {
      const text = parts.map((part) => new TextDecoder().decode(part)).join('');
      return new TextEncoder().encode(text.padEnd(16, '_'));
    },
  };
};
const hexOf = (text: string) =>
  Array.from(new TextEncoder().encode(text.padEnd(16, '_').slice(0, 16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');

describe('cloudflareAssetHash', () => {
  it('hashes base64 of the bytes followed by the extension without its dot', () => {
    const bytes = new TextEncoder().encode('hi');
    expect(cloudflareAssetHash(bytes, '.js', recordingHasher)).toBe(hexOf(`${btoa('hi')}js`));
    expect(cloudflareAssetHash(bytes, 'js', recordingHasher)).toBe(hexOf(`${btoa('hi')}js`));
  });

  it('feeds base64 in chunks that concatenate to the whole encoding', () => {
    const bytes = Uint8Array.from({ length: 48 * 1024 + 5 }, (_, index) => index % 251);
    const chunks: Array<string> = [];
    cloudflareAssetHash(bytes, '', () => ({
      update: (input) => chunks.push(new TextDecoder().decode(input)),
      finalize: () => new Uint8Array(16),
    }));
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(btoa(String.fromCharCode(...bytes)));
  });
});

describe('createCloudflareAssetSession', () => {
  const manifest = { '/index.html': { hash: 'aaa', size: 3, blake3: 'extra' } as never };

  it('opens a dispatch-script session with only hash and size per file', async () => {
    const { api, calls } = fakeCloudflare(() => envelope({ jwt: 'session', buckets: [['aaa']] }));
    const session = await createCloudflareAssetSession(
      api,
      'acct',
      { dispatchNamespace: 'ns', scriptName: 'app' },
      manifest,
    );
    expect(session).toEqual({ jwt: 'session', buckets: [['aaa']] });
    expect(calls[0].url).toBe(
      'https://api.cloudflare.com/client/v4/accounts/acct/workers/dispatch/namespaces/ns/scripts/app/assets-upload-session',
    );
    expect(JSON.parse(calls[0].body)).toEqual({
      manifest: { '/index.html': { hash: 'aaa', size: 3 } },
    });
  });

  it('retries a plain-text 2xx and a 5xx, but not a 4xx', async () => {
    const answers = [
      new Response('Assets have already been uploaded.'),
      new Response('Bad Gateway', { status: 502 }),
      envelope({ jwt: 'session', buckets: [] }),
    ];
    const { api, calls } = fakeCloudflare(() => answers.shift()!);
    await expect(
      createCloudflareAssetSession(api, 'acct', { scriptName: 'app' }, manifest, {
        retryDelayMs: 0,
      }),
    ).resolves.toEqual({ jwt: 'session', buckets: [] });
    expect(calls).toHaveLength(3);
    expect(calls[0].url).toContain('/accounts/acct/workers/scripts/app/assets-upload-session');

    const refused = fakeCloudflare(() => new Response('Denied', { status: 403 }));
    await expect(
      createCloudflareAssetSession(refused.api, 'acct', { scriptName: 'app' }, manifest, {
        retryDelayMs: 0,
      }),
    ).rejects.toThrow('HTTP 403: Denied');
    expect(refused.calls).toHaveLength(1);
  });
});

describe('uploadCloudflareAssetBuckets', () => {
  const files = new Map([
    ['h1', { bytes: new TextEncoder().encode('one'), contentType: 'text/plain' }],
    ['h2', { bytes: new Blob(['two']), contentType: 'application/null' }],
  ]);
  const readAsset = async (hash: string) => files.get(hash)!;

  it('returns the session JWT when Cloudflare already holds every file', async () => {
    const { api, calls } = fakeCloudflare(() => envelope({}));
    await expect(
      uploadCloudflareAssetBuckets(api, 'acct', { jwt: 'session', buckets: [[]] }, { readAsset }),
    ).resolves.toBe('session');
    expect(calls).toHaveLength(0);
  });

  it('uploads base64 parts named by hash with the session JWT and returns the completion JWT', async () => {
    const { api, calls } = fakeCloudflare((_request, index) =>
      envelope(index === 1 ? { jwt: 'complete' } : {}),
    );
    const jwt = await uploadCloudflareAssetBuckets(
      api,
      'acct',
      { jwt: 'session', buckets: [['h1'], ['h2']] },
      { readAsset, lanes: cloudflareAssetUploadLanes(1) },
    );
    expect(jwt).toBe('complete');
    expect(calls.map((call) => call.url)).toEqual([
      'https://api.cloudflare.com/client/v4/accounts/acct/workers/assets/upload?base64=true',
      'https://api.cloudflare.com/client/v4/accounts/acct/workers/assets/upload?base64=true',
    ]);
    expect(calls.every((call) => call.auth === 'Bearer session')).toBe(true);
    expect(calls[0].body).toContain('name="h1"; filename="h1"\r\nContent-Type: text/plain');
    expect(calls[0].body).toContain(btoa('one'));
    expect(calls[1].body).toContain('Content-Type: application/null');
    expect(calls[1].body).toContain(btoa('two'));
  });

  it('retries a plain-text 2xx and a 4xx, and throttles to one lane after a 524', async () => {
    const answers = [
      new Response('Assets have already been uploaded.'),
      new Response('Unauthorized', { status: 401 }),
      new Response('A timeout occurred', { status: 524 }),
      envelope({ jwt: 'complete' }),
    ];
    const { api, calls } = fakeCloudflare(() => answers.shift()!);
    const lanes = cloudflareAssetUploadLanes(3);
    const throttle = vi.spyOn(lanes, 'throttle');
    await expect(
      uploadCloudflareAssetBuckets(
        api,
        'acct',
        { jwt: 'session', buckets: [['h1']] },
        { readAsset, lanes, retryDelayMs: 0, gatewayDelayMs: 0 },
      ),
    ).resolves.toBe('complete');
    expect(calls).toHaveLength(4);
    expect(throttle).toHaveBeenCalledOnce();
  });

  it('gives up after six tries and says when the session expired', async () => {
    const expired = `${btoa('{}')}.${btoa(JSON.stringify({ exp: 1 }))}.signature`;
    const { api, calls } = fakeCloudflare(() => new Response('Server Error', { status: 500 }));
    await expect(
      uploadCloudflareAssetBuckets(
        api,
        'acct',
        { jwt: expired, buckets: [['h1']] },
        { readAsset, retryDelayMs: 0 },
      ),
    ).rejects.toThrow('the upload session has expired');
    expect(calls).toHaveLength(6);
  });

  it('streams each bucket and errors the body at a part whose bytes differ, without retrying', async () => {
    let sent = '';
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      // Read what Cloudflare would receive, up to the point the body fails.
      const body = init?.body;
      if (!(body instanceof ReadableStream)) {
        throw new Error('Expected a streamed bucket body.');
      }
      const reader = body.getReader();
      try {
        for (let read = await reader.read(); !read.done; read = await reader.read()) {
          sent += new TextDecoder().decode(read.value);
        }
      } catch {
        throw new TypeError('The request body failed.');
      }
      return envelope({ jwt: 'complete' });
    });
    const api = createCloudflareApi({
      auth: () => ({ Authorization: 'Bearer account-token' }),
      fetch,
      retry: NO_RETRIES,
    });
    const hash = hexOf(`${btoa('one')}txt`);
    await expect(
      uploadCloudflareAssetBuckets(
        api,
        'acct',
        { jwt: 'session', buckets: [[hash, 'h2']] },
        {
          readAsset: async (requested) => ({
            bytes: new TextEncoder().encode(requested === hash ? 'one' : 'tampered'),
            contentType: 'text/plain',
            extension: requested === hash ? 'txt' : '',
          }),
          verify: recordingHasher,
          retryDelayMs: 0,
        },
      ),
    ).rejects.toEqual(new CloudflareAssetDigestError('h2'));
    expect(fetch).toHaveBeenCalledOnce();
    expect(sent).toContain(btoa('one'));
    // The tampered part never ends, so the receiver cannot accept it as a complete form.
    expect(sent.endsWith(btoa('tampered'))).toBe(true);
  });

  it('aborts sibling reads after a failed read instead of waiting for them', async () => {
    const { api } = fakeCloudflare(() => envelope({ jwt: 'complete' }));
    const failure = new Error('read failed');
    const signals = new Map<string, AbortSignal>();
    await expect(
      uploadCloudflareAssetBuckets(
        api,
        'acct',
        { jwt: 'session', buckets: [['slow', 'fail']] },
        {
          readAsset: (hash, signal) => {
            signals.set(hash, signal);
            return hash === 'fail' ? Promise.reject(failure) : new Promise<never>(() => {});
          },
        },
      ),
    ).rejects.toBe(failure);
    expect(signals.get('slow')?.reason).toBe(failure);
  });
});

describe('uploadCloudflareAssets', () => {
  it('reads each requested hash once, typed by the first path that has it', async () => {
    const answers = [envelope({ jwt: 'session', buckets: [['aaa']] }), envelope({ jwt: 'done' })];
    const { api, calls } = fakeCloudflare(() => answers.shift()!);
    const read = vi.fn(async () => new TextEncoder().encode('<p>'));
    const jwt = await uploadCloudflareAssets(api, 'acct', {
      target: { scriptName: 'app' },
      manifest: {
        '/index.html': { hash: 'aaa', size: 3 },
        '/copy.txt': { hash: 'aaa', size: 3 },
      },
      readAsset: read,
      contentType: (path) => (path.endsWith('.html') ? 'text/html' : 'text/plain'),
    });
    expect(jwt).toBe('done');
    expect(read).toHaveBeenCalledOnce();
    expect(calls[1].body).toContain('Content-Type: text/html');
  });
});
