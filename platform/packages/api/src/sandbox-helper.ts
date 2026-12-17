/**
 * The immutable SDK 1.0.3 helper layer. The published SDK image contains only
 * this helper, not a runnable environment, so managed Node-image sandboxes
 * install it at start.
 */
export const SANDBOX_HELPER_LAYER =
  'f7a1c91dcb86ff275307a455c11809413cf7c07d7dfc09f6222c87ed5a3b7ab3';
/** SHA-256 of the helper binary in that layer. */
const SANDBOX_HELPER_SHA256 = '4c99ed1b832a302ead75aaa4942dbe6f071e2f115b98f7ed16b4a91ebd3025bd';

async function sha256Hex(bytes: BufferSource): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

/** Whether `bytes` are the pinned helper binary, as read back from storage. */
export async function isVerifiedSandboxHelper(bytes: Uint8Array<ArrayBuffer>): Promise<boolean> {
  return (await sha256Hex(bytes)) === SANDBOX_HELPER_SHA256;
}

/** Downloads the pinned layer, verifies its digest and extracts the helper binary. */
export async function downloadSandboxHelper(): Promise<Uint8Array<ArrayBuffer>> {
  const signal = AbortSignal.timeout(30_000);
  const auth = await fetch(
    'https://auth.docker.io/token?service=registry.docker.io&scope=repository:cloudflare/sandbox:pull',
    { signal },
  );
  if (!auth.ok) {
    throw new Error('Sandbox helper download authorization failed.');
  }
  const { token } = await auth.json<{ token: string }>();
  const response = await fetch(
    `https://registry-1.docker.io/v2/cloudflare/sandbox/blobs/sha256:${SANDBOX_HELPER_LAYER}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal,
    },
  );
  if (!response.ok) {
    throw new Error(`Sandbox helper download failed (HTTP ${response.status}).`);
  }
  const bytes = await response.arrayBuffer();
  if ((await sha256Hex(bytes)) !== SANDBOX_HELPER_LAYER) {
    throw new Error('Sandbox helper integrity check failed.');
  }
  const tar = new Uint8Array(
    await new Response(
      new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')),
    ).arrayBuffer(),
  );
  const decoder = new TextDecoder();
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    const name = decoder.decode(header.subarray(0, 100)).split('\0')[0];
    const size = Number.parseInt(
      decoder.decode(header.subarray(124, 136)).replaceAll('\0', '').trim(),
      8,
    );
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > tar.length) {
      break;
    }
    if (name === 'usr/local/bin/sandbox-shim') {
      const helper = tar.slice(offset + 512, offset + 512 + size);
      if (!(await isVerifiedSandboxHelper(helper))) {
        throw new Error('Sandbox helper integrity check failed.');
      }
      return helper;
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error('Sandbox helper is missing from the verified layer.');
}
