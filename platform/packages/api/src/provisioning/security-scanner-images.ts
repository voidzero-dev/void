/**
 * Copy a digest-pinned Engine A/C scanner image into the operator's own Cloudflare
 * registry and prepare it (design doc 0095 M13b, spike S1b option A). A container app
 * with the `durable_object` scheduling policy only runs images from
 * `registry.cloudflare.com/<this account>/…`, and nothing is built on the operator's
 * machine (spec §5.1), so the API Worker streams the published image across:
 *
 *   ghcr.io (anonymous pull) ──manifest by digest, sha256 checked──┐
 *        │ config blob: sha256 checked, must be linux/amd64         │
 *        │ layers: streamed, the destination registry checks digests │
 *        ▼                                                           ▼
 *   registry.cloudflare.com/<account>/<repo>  (short-lived push credentials)
 *        ▼
 *   /containers/image-preparations  → ready
 *
 * Blobs already in the destination are skipped, so a copy cut off by the time budget
 * goes on where it stopped at the next probe. Every request ends by the deadline: a layer
 * still in flight then is cut off and copied again next time, so the probe never waits
 * longer than its budget. Nothing here holds the token beyond the
 * request that uses it; registry credentials last 15 minutes.
 */
import {
  CLOUDFLARE_REGISTRY,
  CloudflareApiError,
  CloudflareImagePreparationError,
  OCI_INDEX_MEDIA_TYPES as INDEX_TYPES,
  OCI_MANIFEST_MEDIA_TYPES as MANIFEST_TYPES,
  OciRegistryError,
  cloudflareRegistryCredentials,
  ociManifestExists,
  prepareContainerImage,
  pushOciImage,
} from '@void/deploy-cloudflare/api';
import type { OciBlob, OciRepository } from '@void/deploy-cloudflare/api';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import type { SecurityScannerImagePin } from '../security/scanner-images.ts';

const ACCEPT = [...MANIFEST_TYPES, ...INDEX_TYPES].join(', ');
/** The manifest and the config blob are JSON; a few MiB at most. */
const JSON_LIMIT = 4 * 1024 * 1024;
const NOT_FINISHED =
  'The scanner image copy is not finished yet. The parts already copied are kept.';
const REQUEST_TIMEOUT_MS = 30_000;
const BLOB_TIMEOUT_MS = 10 * 60_000;
/** The shortest time a request gets, so a call made right at the deadline can still answer. */
const MIN_REQUEST_MS = 1000;

/** The deadline of one copy; each request gets what is left of it (capped). */
type Clock = Readonly<{ deadline: number; now: () => number }>;

function within(clock: Clock, capMs: number): AbortSignal {
  const left = clock.deadline - clock.now();
  return AbortSignal.timeout(Math.max(MIN_REQUEST_MS, Math.min(capMs, left)));
}

type ScannerImageStep = 'unpublished' | 'credentials' | 'source' | 'copy' | 'prepare' | 'pending';

export type ScannerImageResult = Readonly<
  { ok: true; ref: string; copied: boolean } | { ok: false; step: ScannerImageStep; detail: string }
>;

type ScannerImageTarget = Readonly<{ accountId: string; apiToken: string }>;

class ImageStepError extends Error {
  readonly step: ScannerImageStep;
  constructor(step: ScannerImageStep, message: string) {
    super(message);
    this.step = step;
  }
}

async function sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The image ref a container app runs: the copy in this account, by digest. */
export function scannerImageRef(accountId: string, repository: string, digest: string): string {
  return `${CLOUDFLARE_REGISTRY}/${accountId}/${repository}@${digest}`;
}

async function registryAuth(target: ScannerImageTarget, clock: Clock): Promise<string> {
  try {
    return await cloudflareRegistryCredentials(
      platformCloudflareApi(target.apiToken),
      target.accountId,
      { signal: within(clock, REQUEST_TIMEOUT_MS) },
    );
  } catch (error) {
    if (!(error instanceof CloudflareApiError)) {
      throw new ImageStepError(
        'credentials',
        error instanceof Error ? error.message : 'The registry credentials request failed.',
      );
    }
    throw new ImageStepError(
      'credentials',
      `The runtime token could not get registry credentials (HTTP ${error.status}). It needs Account → Containers → Edit.`,
    );
  }
}

/** The manifest or config bytes, size-capped and checked against their digest, and as JSON. */
async function readPinnedJson<T>(
  response: Response,
  digest: string,
  what: 'manifest' | 'config',
): Promise<{ bytes: Uint8Array<ArrayBuffer>; value: T }> {
  const tooLarge = 'The published image manifest or config is too large.';
  if (Number(response.headers.get('content-length') ?? '0') > JSON_LIMIT) {
    await response.body?.cancel();
    throw new ImageStepError('source', tooLarge);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > JSON_LIMIT) {
    throw new ImageStepError('source', tooLarge);
  }
  if (`sha256:${await sha256Hex(bytes)}` !== digest) {
    throw new ImageStepError('source', `The published image ${what} does not match its digest.`);
  }
  try {
    return { bytes, value: JSON.parse(new TextDecoder().decode(bytes)) as T };
  } catch {
    throw new ImageStepError('source', `The published image ${what} is not JSON.`);
  }
}

type Manifest = {
  mediaType?: string;
  config?: { digest?: unknown; size?: unknown; mediaType?: unknown };
  layers?: Array<{ digest?: unknown; size?: unknown }>;
  manifests?: unknown;
};

type BlobRef = { digest: string; size: number };

function blobOf(value: { digest?: unknown; size?: unknown } | undefined): BlobRef {
  if (
    !value ||
    typeof value.digest !== 'string' ||
    !value.digest.startsWith('sha256:') ||
    typeof value.size !== 'number' ||
    !Number.isSafeInteger(value.size) ||
    value.size < 0
  ) {
    throw new ImageStepError('source', 'The published image manifest lists a malformed blob.');
  }
  return { digest: value.digest, size: value.size };
}

type Source = { base: string; headers: Record<string, string> };

/** Anonymous pull from ghcr.io (the published images are public). */
async function openSource(pin: SecurityScannerImagePin, clock: Clock): Promise<Source> {
  const path = pin.repository.slice('ghcr.io/'.length);
  const response = await fetch(
    `https://ghcr.io/token?scope=${encodeURIComponent(`repository:${path}:pull`)}&service=ghcr.io`,
    { signal: within(clock, REQUEST_TIMEOUT_MS) },
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new ImageStepError('source', `ghcr.io refused a pull token (HTTP ${response.status}).`);
  }
  const { token } = await response.json<{ token?: unknown }>();
  if (typeof token !== 'string') {
    throw new ImageStepError('source', 'ghcr.io answered without a pull token.');
  }
  return { base: `https://ghcr.io/v2/${path}`, headers: { Authorization: `Bearer ${token}` } };
}

async function readManifest(
  source: Source,
  digest: string,
  clock: Clock,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; manifest: Manifest; mediaType: string }> {
  const response = await fetch(`${source.base}/manifests/${digest}`, {
    headers: { ...source.headers, Accept: ACCEPT },
    signal: within(clock, REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ImageStepError(
      'source',
      `The published scanner image ${digest} is not readable (HTTP ${response.status}).`,
    );
  }
  const { bytes, value: manifest } = await readPinnedJson<Manifest>(response, digest, 'manifest');
  const mediaType =
    manifest.mediaType ?? response.headers.get('content-type')?.split(';')[0]?.trim() ?? '';
  if (INDEX_TYPES.includes(mediaType) || Array.isArray(manifest.manifests)) {
    // The release script pins the single linux/amd64 manifest, never an index.
    throw new ImageStepError('source', 'The pinned scanner image is an index, not one manifest.');
  }
  if (!MANIFEST_TYPES.includes(mediaType)) {
    throw new ImageStepError('source', `The pinned scanner image has media type "${mediaType}".`);
  }
  return { bytes, manifest, mediaType };
}

async function fetchBlob(source: Source, blob: BlobRef, signal: AbortSignal): Promise<Response> {
  const response = await fetch(`${source.base}/blobs/${blob.digest}`, {
    headers: source.headers,
    signal,
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new ImageStepError(
      'source',
      `A published image layer is not readable (HTTP ${response.status}).`,
    );
  }
  return response;
}

/** Copies the pinned image unless the account registry already holds that digest. */
async function copyImage(
  target: ScannerImageTarget,
  pin: SecurityScannerImagePin & { digest: string },
  repository: string,
  clock: Clock,
): Promise<boolean> {
  const registry: OciRepository = {
    repository: `${target.accountId}/${repository}`,
    authorization: await registryAuth(target, clock),
    requestSignal: () => within(clock, REQUEST_TIMEOUT_MS),
  };
  if (await ociManifestExists(registry, pin.digest)) {
    return false;
  }
  const source = await openSource(pin, clock);
  const { bytes, manifest, mediaType } = await readManifest(source, pin.digest, clock);
  const config = blobOf(manifest.config);
  const layers = (Array.isArray(manifest.layers) ? manifest.layers : []).map(blobOf);
  if (layers.length === 0) {
    throw new ImageStepError('source', 'The published image manifest has no layers.');
  }
  // The config is small: read it, check its digest and that the image is linux/amd64
  // (Cloudflare runs amd64), then upload the same bytes.
  const { bytes: configBytes, value: platform } = await readPinnedJson<{
    os?: unknown;
    architecture?: unknown;
  }>(await fetchBlob(source, config, within(clock, REQUEST_TIMEOUT_MS)), config.digest, 'config');
  if (platform.os !== 'linux' || platform.architecture !== 'amd64') {
    throw new ImageStepError('source', 'The pinned scanner image is not linux/amd64.');
  }
  const blobs: Array<OciBlob> = [
    { ...config, open: async () => configBytes },
    ...layers.map((layer): OciBlob => ({
      ...layer,
      open: async (signal) =>
        (await fetchBlob(source, layer, signal ?? within(clock, BLOB_TIMEOUT_MS)))
          .body as ReadableStream<Uint8Array>,
    })),
  ];
  try {
    await pushOciImage({
      target: registry,
      // A tag that names the digest, so the copy is listed and can be found to delete it.
      reference: pin.digest.replace(':', '-'),
      manifest: { bytes, mediaType, digest: pin.digest },
      blobs,
      startBlob: (blob) => {
        if (blob.digest === config.digest) {
          return within(clock, REQUEST_TIMEOUT_MS);
        }
        if (clock.deadline - clock.now() <= 0) {
          throw new ImageStepError('pending', NOT_FINISHED);
        }
        // One signal for the read and the write: a layer still in flight at the deadline is
        // cut off and copied again by the next probe.
        return within(clock, BLOB_TIMEOUT_MS);
      },
    });
  } catch (error) {
    throw error instanceof OciRegistryError ? new ImageStepError('copy', error.message) : error;
  }
  return true;
}

async function prepare(target: ScannerImageTarget, ref: string, clock: Clock): Promise<void> {
  try {
    await prepareContainerImage(platformCloudflareApi(target.apiToken), target.accountId, ref, {
      deadline: clock.deadline,
      now: clock.now,
      requestSignal: () => within(clock, REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof CloudflareImagePreparationError) {
      throw error.reason === 'pending'
        ? new ImageStepError('pending', 'Cloudflare is still preparing the scanner image.')
        : new ImageStepError('prepare', error.message);
    }
    if (clock.deadline - clock.now() <= 0) {
      throw new ImageStepError('pending', 'Cloudflare is still preparing the scanner image.');
    }
    throw new ImageStepError(
      'prepare',
      `Cloudflare could not prepare the scanner image (${error instanceof Error ? error.message : 'error'}).`,
    );
  }
}

/**
 * Makes the pinned image runnable in this account: copy (when missing), then prepare.
 * Never throws; a step that fails or runs out of time is reported, and Engine B is not
 * affected.
 */
export async function ensureSecurityScannerImage(
  target: ScannerImageTarget,
  pin: SecurityScannerImagePin,
  repository: string,
  options: Readonly<{ deadline: number; now?: () => number }>,
): Promise<ScannerImageResult> {
  const now = options.now ?? Date.now;
  if (pin.digest === null) {
    return {
      ok: false,
      step: 'unpublished',
      detail: 'This platform release has no scanner image for this engine.',
    };
  }
  const digest = pin.digest;
  const clock: Clock = { deadline: options.deadline, now };
  try {
    const copied = await copyImage(target, { ...pin, digest }, repository, clock);
    const ref = scannerImageRef(target.accountId, repository, digest);
    await prepare(target, ref, clock);
    return { ok: true, ref, copied };
  } catch (error) {
    if (error instanceof ImageStepError) {
      return { ok: false, step: error.step, detail: error.message };
    }
    if (clock.deadline - clock.now() <= 0) {
      // A request cut off by the deadline: the next probe goes on from what is copied.
      return { ok: false, step: 'pending', detail: NOT_FINISHED };
    }
    return {
      ok: false,
      step: 'copy',
      detail: `The scanner image copy failed (${error instanceof Error ? error.message : 'error'}).`,
    };
  }
}
