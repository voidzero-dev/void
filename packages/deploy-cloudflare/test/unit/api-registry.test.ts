import { describe, expect, it, vi } from 'vite-plus/test';
import {
  CloudflareImagePreparationError,
  OciRegistryError,
  cloudflareRegistryCredentials,
  createCloudflareApi,
  ociManifestExists,
  prepareContainerImage,
  pushOciImage,
} from '../../src/api/index.ts';
import type { OciRepository } from '../../src/api/index.ts';

const NO_RETRIES = { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 };
const envelope = (result: unknown) =>
  Response.json({ success: true, errors: [], messages: [], result });

function apiAnswering(answers: Array<Response>) {
  const calls: Array<{ url: string; body: unknown }> = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    return answers.shift()!;
  });
  return {
    calls,
    api: createCloudflareApi({
      auth: () => ({ Authorization: 'Bearer token' }),
      fetch,
      retry: NO_RETRIES,
    }),
  };
}

describe('cloudflareRegistryCredentials', () => {
  it('asks for 15-minute push and pull credentials and returns a Basic header', async () => {
    const { api, calls } = apiAnswering([envelope({ username: 'v1', password: 'secret' })]);
    expect(await cloudflareRegistryCredentials(api, 'acct')).toBe(`Basic ${btoa('v1:secret')}`);
    expect(calls).toEqual([
      {
        url: 'https://api.cloudflare.com/client/v4/accounts/acct/containers/registries/registry.cloudflare.com/credentials',
        body: { expiration_minutes: 15, permissions: ['push', 'pull'] },
      },
    ]);
  });
});

type RegistryCall = { method: string; url: string; auth: string | null; body: string };

function fakeRegistry(
  stored: Set<string>,
  overrides: Partial<Record<string, number>> = {},
  location = '/v2/acct/app/blobs/uploads/session-1?state=x',
) {
  const calls: Array<RegistryCall> = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const url = String(input);
    const body = init?.body ? await new Response(init.body).text() : '';
    calls.push({ method, url, auth: new Headers(init?.headers).get('Authorization'), body });
    const path = new URL(url).pathname;
    if (method === 'HEAD') {
      return new Response(null, {
        status: stored.has(path.slice(path.lastIndexOf('/') + 1)) ? 200 : 404,
      });
    }
    if (method === 'POST') {
      return new Response(null, {
        status: overrides.start ?? 202,
        headers: { Location: location },
      });
    }
    if (path.includes('/manifests/')) {
      return new Response(null, {
        status: overrides.manifest ?? 201,
        headers: { 'docker-content-digest': 'sha256:manifest' },
      });
    }
    stored.add(new URL(url).searchParams.get('digest')!);
    return new Response(null, { status: overrides.blob ?? 201 });
  });
  const target: OciRepository = {
    repository: 'acct/app',
    authorization: 'Basic creds',
    fetch,
  };
  return { calls, target, stored };
}

const manifest = {
  bytes: new TextEncoder().encode('{"schemaVersion":2}'),
  mediaType: 'application/vnd.oci.image.manifest.v1+json',
  digest: 'sha256:manifest',
};

describe('pushOciImage', () => {
  it('skips blobs the registry holds, pushes the rest in one PUT each, then the manifest', async () => {
    const { calls, target } = fakeRegistry(new Set(['sha256:config']));
    const layer = new TextEncoder().encode('layer-bytes');
    const opened = vi.fn(async () => new Blob([layer]).stream());
    const digest = await pushOciImage({
      target,
      manifest,
      reference: 'latest',
      blobs: [
        { digest: 'sha256:config', size: 2, open: async () => new Uint8Array(2) },
        { digest: 'sha256:layer', size: layer.byteLength, open: opened },
      ],
    });
    expect(digest).toBe('sha256:manifest');
    expect(opened).toHaveBeenCalledOnce();
    expect(calls.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'HEAD https://registry.cloudflare.com/v2/acct/app/blobs/sha256:config',
      'HEAD https://registry.cloudflare.com/v2/acct/app/blobs/sha256:layer',
      'POST https://registry.cloudflare.com/v2/acct/app/blobs/uploads/',
      'PUT https://registry.cloudflare.com/v2/acct/app/blobs/uploads/session-1?state=x&digest=sha256%3Alayer',
      'PUT https://registry.cloudflare.com/v2/acct/app/manifests/latest',
    ]);
    expect(calls.every((call) => call.auth === 'Basic creds')).toBe(true);
    expect(calls[3].body).toBe('layer-bytes');
    expect(calls[4].body).toBe('{"schemaVersion":2}');
  });

  it.each([
    ['another host', 'https://storage.example.com/upload/session-1?signature=s'],
    ['plain HTTP on the registry host', 'http://registry.cloudflare.com/upload/session-1'],
  ])(
    'sends the registry credentials only to the registry, not to an upload on %s',
    async (_, location) => {
      const { calls, target } = fakeRegistry(new Set(), {}, location);
      await pushOciImage({
        target,
        manifest,
        reference: 'latest',
        blobs: [{ digest: 'sha256:layer', size: 1, open: async () => new Uint8Array(1) }],
      });
      expect(
        calls.map(({ method, url, auth }) => `${method} ${new URL(url).origin} ${auth}`),
      ).toEqual([
        'HEAD https://registry.cloudflare.com Basic creds',
        'POST https://registry.cloudflare.com Basic creds',
        `PUT ${new URL(location).origin} null`,
        'PUT https://registry.cloudflare.com Basic creds',
      ]);
    },
  );

  it('reports a refused upload, layer or manifest with its status', async () => {
    const refusedLayer = fakeRegistry(new Set(), { blob: 400 });
    await expect(
      pushOciImage({
        target: refusedLayer.target,
        manifest,
        blobs: [{ digest: 'sha256:a', size: 1, open: async () => new Uint8Array(1) }],
      }),
    ).rejects.toEqual(
      new OciRegistryError('The container registry refused a layer (HTTP 400).', 400),
    );

    const otherDigest = fakeRegistry(new Set());
    await expect(
      pushOciImage({
        target: otherDigest.target,
        manifest: { ...manifest, digest: 'sha256:x' },
        blobs: [],
      }),
    ).rejects.toThrow('stored another manifest digest');
  });

  it('stops before a blob when startBlob throws, keeping what was pushed', async () => {
    const { target, stored } = fakeRegistry(new Set());
    const stop = new Error('deadline');
    await expect(
      pushOciImage({
        target,
        manifest,
        blobs: [
          { digest: 'sha256:a', size: 1, open: async () => new Uint8Array(1) },
          { digest: 'sha256:b', size: 1, open: async () => new Uint8Array(1) },
        ],
        startBlob: (blob) => {
          if (blob.digest === 'sha256:b') {
            throw stop;
          }
          return undefined;
        },
      }),
    ).rejects.toBe(stop);
    expect([...stored]).toEqual(['sha256:a']);
  });

  it('checks for a manifest by reference', async () => {
    const { target } = fakeRegistry(new Set(['sha256:manifest']));
    expect(await ociManifestExists(target, 'sha256:manifest')).toBe(true);
    expect(await ociManifestExists(target, 'sha256:other')).toBe(false);
  });
});

describe('prepareContainerImage', () => {
  const image = 'registry.cloudflare.com/acct/app@sha256:abc';

  it('polls until Cloudflare reports the image ready', async () => {
    vi.useFakeTimers();
    try {
      const { api, calls } = apiAnswering([
        envelope({ image, status: 'pending' }),
        envelope({ image, status: 'ready' }),
      ]);
      const prepared = prepareContainerImage(api, 'acct', image);
      await vi.advanceTimersByTimeAsync(2000);
      await prepared;
      expect(calls).toHaveLength(2);
      expect(calls[0]).toEqual({
        url: 'https://api.cloudflare.com/client/v4/accounts/acct/containers/image-preparations',
        body: { image },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [{ image, status: 'error' }, 'failed'],
    [{ image: 'another', status: 'ready' }, 'mismatch'],
  ] as const)('rejects %j', async (answer, reason) => {
    const { api } = apiAnswering([envelope(answer)]);
    await expect(prepareContainerImage(api, 'acct', image)).rejects.toMatchObject({ reason });
  });

  it('reports an image still pending at the deadline', async () => {
    const { api } = apiAnswering([envelope({ image, status: 'pending' })]);
    const error = await prepareContainerImage(api, 'acct', image, { deadline: Date.now() }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CloudflareImagePreparationError);
    expect(error).toMatchObject({ reason: 'pending' });
  });
});
