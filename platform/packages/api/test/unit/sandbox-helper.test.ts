import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { downloadSandboxHelper, isVerifiedSandboxHelper } from '../../src/sandbox-helper.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A gzipped tar holding one file, as a registry layer does. */
async function layer(name: string, contents: Uint8Array): Promise<ArrayBuffer> {
  const header = new Uint8Array(512);
  const encoder = new TextEncoder();
  header.set(encoder.encode(name));
  header.set(encoder.encode(contents.length.toString(8).padStart(11, '0')), 124);
  const body = new Uint8Array(Math.ceil(contents.length / 512) * 512);
  body.set(contents);
  const tar = new Blob([header, body, new Uint8Array(1024)]);
  return new Response(tar.stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
}

describe('Sandbox helper verification', () => {
  it('rejects a binary that is not the pinned helper', async () => {
    expect(await isVerifiedSandboxHelper(new TextEncoder().encode('test sandbox helper'))).toBe(
      false,
    );
    expect(await isVerifiedSandboxHelper(new Uint8Array(0))).toBe(false);
  });

  it('rejects a downloaded layer that is not the pinned one', async () => {
    const blob = await layer('usr/local/bin/sandbox-shim', new TextEncoder().encode('helper'));
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      String(input).startsWith('https://auth.docker.io/')
        ? Response.json({ token: 't' })
        : new Response(blob),
    );
    await expect(downloadSandboxHelper()).rejects.toThrow('Sandbox helper integrity check failed.');
  });
});
