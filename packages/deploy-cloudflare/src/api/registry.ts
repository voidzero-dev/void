/**
 * Push an OCI image to Cloudflare's container registry without Docker, and prepare it to run.
 *
 *   POST /accounts/{account}/containers/registries/registry.cloudflare.com/credentials
 *     → short-lived Basic credentials
 *   per blob: HEAD /v2/{repository}/blobs/{digest} → skip, or
 *             POST /v2/{repository}/blobs/uploads/ (202 + Location) → PUT ?digest= (201)
 *   PUT /v2/{repository}/manifests/{reference} (201)
 *   POST /accounts/{account}/containers/image-preparations until `ready`
 *
 * The registry checks each blob against its digest, so a push of the right bytes cannot store
 * wrong ones. Fetch-only: it runs in Node and in Workers.
 */
import { sleep } from '@void/deploy-core/async';
import { CLOUDFLARE_CLI_USER_AGENT, apiPath } from './client.ts';
import type { CloudflareApi } from './client.ts';

export const CLOUDFLARE_REGISTRY = 'registry.cloudflare.com';

export const OCI_MANIFEST_MEDIA_TYPES: ReadonlyArray<string> = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
];

export const OCI_INDEX_MEDIA_TYPES: ReadonlyArray<string> = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
];

/** Short-lived push and pull credentials for this account's Cloudflare registry. */
export async function readCloudflareRegistryCredentials(
  api: CloudflareApi,
  accountId: string,
  init: Readonly<{ registry?: string; expirationMinutes?: number; signal?: AbortSignal }> = {},
): Promise<{ username: string; password: string }> {
  const credentials = await api.request<{ username?: unknown; password?: unknown }>(
    'POST',
    apiPath`/accounts/${accountId}/containers/registries/${init.registry ?? CLOUDFLARE_REGISTRY}/credentials`,
    {
      json: { expiration_minutes: init.expirationMinutes ?? 15, permissions: ['push', 'pull'] },
      ...(init.signal ? { signal: init.signal } : {}),
    },
  );
  if (typeof credentials?.username !== 'string' || typeof credentials.password !== 'string') {
    throw new Error('Cloudflare answered the registry credentials request without a password.');
  }
  return { username: credentials.username, password: credentials.password };
}

/** The same credentials as a Basic `Authorization` header, for the fetch push. */
export async function cloudflareRegistryCredentials(
  api: CloudflareApi,
  accountId: string,
  init: Readonly<{ expirationMinutes?: number; signal?: AbortSignal }> = {},
): Promise<string> {
  const { username, password } = await readCloudflareRegistryCredentials(api, accountId, init);
  return `Basic ${btoa(`${username}:${password}`)}`;
}

/** A registry refused a request. `status` is its HTTP status. */
export class OciRegistryError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'OciRegistryError';
    this.status = status;
  }
}

/** One registry repository to push to, such as `registry.cloudflare.com/<account>/<name>`. */
export type OciRepository = Readonly<{
  /** Defaults to `registry.cloudflare.com`. */
  registry?: string;
  /** The repository path, `<account>/<name>` on Cloudflare's registry. */
  repository: string;
  /** The `Authorization` header, such as `cloudflareRegistryCredentials`' Basic header. */
  authorization: string;
  /** Defaults to the global `fetch`, read at call time. */
  fetch?: typeof fetch;
  /** The signal of each small request (HEAD, upload start, manifest); e.g. a deadline. */
  requestSignal?: () => AbortSignal | undefined;
}>;

export type OciBlob = Readonly<{
  /** `sha256:<hex>`. */
  digest: string;
  size: number;
  /** The blob's bytes. `signal` covers the read and the write. */
  open(
    signal: AbortSignal | undefined,
  ): Promise<ReadableStream<Uint8Array> | Uint8Array<ArrayBuffer>>;
}>;

export type OciManifest = Readonly<{
  bytes: Uint8Array<ArrayBuffer>;
  mediaType: string;
  /** `sha256:<hex>` of `bytes`; the registry must store this digest. */
  digest: string;
}>;

/** Node's fetch needs `duplex` for a stream body; the DOM `RequestInit` type lacks it. */
type StreamingRequestInit = RequestInit & { duplex: 'half' };

/** Workers send a stream of unknown length chunked; a FixedLengthStream sends Content-Length. */
function sizedBody(body: ReadableStream<Uint8Array>, size: number): ReadableStream<Uint8Array> {
  // Node, where native deploys run, has no FixedLengthStream and sends the stream as is.
  return typeof FixedLengthStream === 'function'
    ? body.pipeThrough(new FixedLengthStream(size))
    : body;
}

function repositoryUrl(target: OciRepository): string {
  return `https://${target.registry ?? CLOUDFLARE_REGISTRY}/v2/${target.repository}`;
}

type OciRequestInit = Omit<StreamingRequestInit, 'headers' | 'duplex'> &
  Readonly<{ headers?: Record<string, string>; duplex?: 'half' }>;

async function send(
  target: OciRepository,
  url: string | URL,
  init: OciRequestInit,
): Promise<Response> {
  const fetcher = target.fetch ?? globalThis.fetch;
  const signal = init.signal ?? target.requestSignal?.();
  // An upload Location may name another host, such as presigned storage. The registry
  // credentials go only to the registry; the other host authorizes the request by its URL.
  const toRegistry = new URL(url).origin === new URL(repositoryUrl(target)).origin;
  const response = await fetcher(url, {
    ...init,
    headers: {
      ...(toRegistry ? { Authorization: target.authorization } : {}),
      ...init.headers,
      'User-Agent': CLOUDFLARE_CLI_USER_AGENT,
    },
    ...(signal ? { signal } : {}),
  });
  // Only statuses and headers are read; release the connection. It can already be closed.
  void response.body?.cancel().catch(() => {});
  return response;
}

/** Whether the repository holds the manifest at `reference` (a tag or a digest). */
export async function ociManifestExists(
  target: OciRepository,
  reference: string,
): Promise<boolean> {
  const response = await send(target, `${repositoryUrl(target)}/manifests/${reference}`, {
    method: 'HEAD',
    headers: { Accept: [...OCI_MANIFEST_MEDIA_TYPES, ...OCI_INDEX_MEDIA_TYPES].join(', ') },
  });
  return response.ok;
}

/** Whether the repository holds the blob. */
export async function ociBlobExists(target: OciRepository, digest: string): Promise<boolean> {
  const response = await send(target, `${repositoryUrl(target)}/blobs/${digest}`, {
    method: 'HEAD',
  });
  return response.ok;
}

/** Upload one blob in a single PUT. */
export async function pushOciBlob(
  target: OciRepository,
  blob: OciBlob,
  signal?: AbortSignal,
): Promise<void> {
  const start = await send(target, `${repositoryUrl(target)}/blobs/uploads/`, { method: 'POST' });
  const location = start.headers.get('location');
  if (start.status !== 202 || !location) {
    throw new OciRegistryError(
      `The container registry refused an upload (HTTP ${start.status}).`,
      start.status,
    );
  }
  const url = new URL(location, `https://${target.registry ?? CLOUDFLARE_REGISTRY}`);
  url.searchParams.set('digest', blob.digest);
  const body = await blob.open(signal);
  const init: OciRequestInit = {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(blob.size) },
    body: body instanceof Uint8Array ? body : sizedBody(body, blob.size),
    // Node's fetch needs this for a stream body; Workers ignores it.
    duplex: 'half',
    ...(signal ? { signal } : {}),
  };
  const put = await send(target, url, init);
  if (put.status !== 201) {
    throw new OciRegistryError(
      `The container registry refused a layer (HTTP ${put.status}).`,
      put.status,
    );
  }
}

/** Store the manifest at `reference` and check the registry stored the expected digest. */
export async function putOciManifest(
  target: OciRepository,
  reference: string,
  manifest: OciManifest,
): Promise<void> {
  const put = await send(target, `${repositoryUrl(target)}/manifests/${reference}`, {
    method: 'PUT',
    headers: { 'Content-Type': manifest.mediaType },
    body: manifest.bytes,
  });
  if (put.status !== 201) {
    throw new OciRegistryError(
      `The container registry refused the manifest (HTTP ${put.status}).`,
      put.status,
    );
  }
  const stored = put.headers.get('docker-content-digest');
  if (stored !== null && stored !== manifest.digest) {
    throw new OciRegistryError('The container registry stored another manifest digest.', 201);
  }
}

export type OciPush = Readonly<{
  target: OciRepository;
  manifest: OciManifest;
  /** The config blob and the layers. Blobs the repository already holds are skipped. */
  blobs: ReadonlyArray<OciBlob>;
  /** The tag or digest to store the manifest at. Defaults to the manifest digest. */
  reference?: string;
  /**
   * Called before each blob; returns the signal for its read and write. A throw stops the
   * push, e.g. at a deadline, and the blobs already pushed stay for the next push.
   */
  startBlob?: (blob: OciBlob) => AbortSignal | undefined;
}>;

/** Push an image: each missing blob, then the manifest. Returns the manifest digest. */
export async function pushOciImage(push: OciPush): Promise<string> {
  for (const blob of push.blobs) {
    const signal = push.startBlob?.(blob);
    if (await ociBlobExists(push.target, blob.digest)) {
      continue;
    }
    await pushOciBlob(push.target, blob, signal);
  }
  await putOciManifest(push.target, push.reference ?? push.manifest.digest, push.manifest);
  return push.manifest.digest;
}

/** Why Cloudflare did not prepare an image. */
export class CloudflareImagePreparationError extends Error {
  /** `pending`: still preparing at the deadline. `mismatch`: another image came back. */
  readonly reason: 'pending' | 'failed' | 'mismatch';
  constructor(reason: 'pending' | 'failed' | 'mismatch', message: string) {
    super(message);
    this.name = 'CloudflareImagePreparationError';
    this.reason = reason;
  }
}

export type CloudflareImagePreparationInit = Readonly<{
  /** Stop polling at this time (epoch ms). Defaults to 15 minutes from now. */
  deadline?: number;
  pollMs?: number;
  now?: () => number;
  /** The signal of each request; defaults to the client's own deadline. */
  requestSignal?: () => AbortSignal | undefined;
}>;

/**
 * Ask Cloudflare to prepare an image in this account's registry for running, and wait until it
 * is ready. Cloudflare answers each request with the image's state.
 */
export async function prepareContainerImage(
  api: CloudflareApi,
  accountId: string,
  image: string,
  init: CloudflareImagePreparationInit = {},
): Promise<void> {
  const now = init.now ?? Date.now;
  const deadline = init.deadline ?? now() + 15 * 60_000;
  const pollMs = init.pollMs ?? 2000;
  for (;;) {
    const signal = init.requestSignal?.();
    const prepared = await api.request<{ image?: unknown; status?: unknown }>(
      'POST',
      apiPath`/accounts/${accountId}/containers/image-preparations`,
      { json: { image }, ...(signal ? { signal } : {}) },
    );
    if (prepared?.image !== image) {
      throw new CloudflareImagePreparationError(
        'mismatch',
        'Cloudflare prepared another image than the one asked.',
      );
    }
    if (prepared.status === 'ready') {
      return;
    }
    if (prepared.status !== 'pending') {
      throw new CloudflareImagePreparationError(
        'failed',
        `Cloudflare image preparation ended "${String(prepared.status)}".`,
      );
    }
    if (deadline - now() <= pollMs) {
      throw new CloudflareImagePreparationError(
        'pending',
        'Cloudflare is still preparing the container image.',
      );
    }
    await sleep(pollMs);
  }
}
