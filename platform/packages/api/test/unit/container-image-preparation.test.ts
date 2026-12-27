import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { prepareContainerImages } from '../../src/provisioning/containers.ts';

const image = 'registry.cloudflare.com/account/sandbox@sha256:' + 'a'.repeat(64);
const response = (status: string, returnedImage = image) =>
  Response.json({ success: true, result: { image: returnedImage, status } });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('managed Container image preparation', () => {
  it('waits for a pending custom image to become ready', async () => {
    vi.useFakeTimers();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response('pending'))
      .mockResolvedValue(response('ready'));
    vi.stubGlobal('fetch', fetch);
    const result = prepareContainerImages('account', 'token', [image]);
    await vi.advanceTimersByTimeAsync(2000);
    await result;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][0]).toBe(
      'https://api.cloudflare.com/client/v4/accounts/account/containers/image-preparations',
    );
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ image });
  });

  it.each(['error', 'unknown'])('rejects a %s result', async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(status)));
    await expect(prepareContainerImages('account', 'token', [image])).rejects.toThrow(
      'preparation failed',
    );
  });

  it('prepares several images together, each once, and stops them all when one fails', async () => {
    vi.useFakeTimers();
    const [python, browser] = ['b', 'c'].map(
      (digit) => `registry.cloudflare.com/account/sandbox@sha256:${digit.repeat(64)}`,
    );
    const asked: Array<string> = [];
    let failing = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const { image: name } = JSON.parse(init.body as string) as { image: string };
        asked.push(name);
        return response(name === failing ? 'error' : failing ? 'pending' : 'ready', name);
      }),
    );
    await prepareContainerImages('account', 'token', [
      image,
      python,
      'cloudflare/debian-trixie',
      browser,
      python,
    ]);
    expect(asked).toEqual([image, python, browser]);

    failing = python;
    asked.length = 0;
    await expect(
      prepareContainerImages('account', 'token', [image, python, browser]),
    ).rejects.toThrow(`preparation failed for ${python}`);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked).toHaveLength(3);
  });

  it('rejects preparation of a different image', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response('ready', 'another-image')));
    await expect(prepareContainerImages('account', 'token', [image])).rejects.toThrow(
      'another image',
    );
  });

  it('bounds an image that remains pending', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => response('pending')),
    );
    const result = expect(prepareContainerImages('account', 'token', [image])).rejects.toThrow(
      'timed out',
    );
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    await result;
  });

  it('cancels a request still running at the deadline and names the timeout', async () => {
    vi.useFakeTimers();
    const started = Date.now();
    // Pending until 10 s before the deadline, then a request that never answers.
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      if (Date.now() - started < 15 * 60_000 - 10_000) {
        return response('pending');
      }
      return new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
      });
    });
    vi.stubGlobal('fetch', fetch);
    const result = expect(prepareContainerImages('account', 'token', [image])).rejects.toThrow(
      'Cloudflare Container image preparation timed out',
    );
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    await result;
  });

  it('does not probe Cloudflare for its built-in base image', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await prepareContainerImages('account', 'token', ['cloudflare/debian-trixie']);
    expect(fetch).not.toHaveBeenCalled();
  });
});
