import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

/** The immutable Sandbox SDK 1.0.3 helper layer in `cloudflare/sandbox`. */
export const SANDBOX_HELPER_LAYER =
  'f7a1c91dcb86ff275307a455c11809413cf7c07d7dfc09f6222c87ed5a3b7ab3';
const HELPER_PATH = 'usr/local/bin/sandbox-shim';

/** Verifies the layer against its pinned digest and returns the helper binary. */
export function extractSandboxHelper(layer, digest = SANDBOX_HELPER_LAYER) {
  const hash = createHash('sha256').update(layer).digest('hex');
  if (hash !== digest) {
    throw new Error(`Sandbox helper layer digest mismatch: expected ${digest}, got ${hash}.`);
  }
  const tar = gunzipSync(layer);
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    const name = header.subarray(0, 100).toString('utf8').split('\0')[0];
    const size = Number.parseInt(
      header.subarray(124, 136).toString('utf8').replaceAll('\0', '').trim(),
      8,
    );
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > tar.length) {
      break;
    }
    if (name === HELPER_PATH) {
      return tar.subarray(offset + 512, offset + 512 + size);
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error('Sandbox helper is missing from the verified layer.');
}

/**
 * Downloads the layer once per digest into `cacheDirectory`, then verifies and
 * extracts it. Container starts never fetch it; it ships inside the controller.
 */
export async function loadSandboxHelper(cacheDirectory) {
  const cached = join(cacheDirectory, `${SANDBOX_HELPER_LAYER}.tgz`);
  if (!existsSync(cached)) {
    const signal = AbortSignal.timeout(60_000);
    const auth = await fetch(
      'https://auth.docker.io/token?service=registry.docker.io&scope=repository:cloudflare/sandbox:pull',
      { signal },
    );
    if (!auth.ok) {
      throw new Error(`Sandbox helper download authorization failed (HTTP ${auth.status}).`);
    }
    const { token } = await auth.json();
    const response = await fetch(
      `https://registry-1.docker.io/v2/cloudflare/sandbox/blobs/sha256:${SANDBOX_HELPER_LAYER}`,
      { headers: { Authorization: `Bearer ${token}` }, signal },
    );
    if (!response.ok) {
      throw new Error(`Sandbox helper download failed (HTTP ${response.status}).`);
    }
    const layer = Buffer.from(await response.arrayBuffer());
    // Verify before caching, so a bad download is never reused.
    extractSandboxHelper(layer);
    mkdirSync(cacheDirectory, { recursive: true });
    writeFileSync(cached, layer);
  }
  return extractSandboxHelper(readFileSync(cached));
}
