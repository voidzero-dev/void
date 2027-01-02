import type { DeployManifest } from './index.ts';

export const DEPLOY_ARTIFACT_VERSION = 1 as const;

/** Content-addressed metadata for one static asset in a deployment artifact. */
export type DeployAssetManifestEntry = {
  blake3: string;
  md5: string;
  size: number;
  /** @deprecated v1 alias of `blake3`. */
  hash: string;
  /** Whether the file's name changes with its content. Platforms without `filesFirst` ignore it. */
  fingerprinted?: boolean;
  /** A `! Cache-Control` line in `_headers` takes away the year that a fingerprinted file gets. */
  revalidated?: true;
};

/** Target-neutral output of packaging a Void application for deployment. */
export type DeployArtifact = Readonly<{
  artifactVersion: typeof DEPLOY_ARTIFACT_VERSION;
  manifest: Readonly<DeployManifest>;
  assetManifest: Readonly<Record<string, Readonly<DeployAssetManifestEntry>>>;
  /** Worker module bytes keyed by relative path, base64-encoded for transport. */
  workerFiles?: Readonly<Record<string, string>>;
}>;

export type DeploySourceMetadata = {
  source: string | null;
  commit: string | null;
  repositoryUrl: string | null;
  commitUrl: string | null;
  gitRef: string | null;
};

/** One Worker module uploaded to R2 before the deployment is finalized. */
export type DeployWorkerModule = {
  /** Module path relative to the Worker output, the same key `workerFiles` uses. */
  name: string;
  /** Byte length of the module. */
  size: number;
  /** SHA-256 of the module bytes as 64 lowercase hex characters. */
  sha256: string;
};

/** A Worker module declared to the module store, which signs its MD5 into the upload. */
export type DeployWorkerStoreModule = DeployWorkerModule & {
  /** MD5 of the module bytes as 32 lowercase hex characters. */
  md5: string;
};

/**
 * The deployment's original sources: the files its Worker source maps list, with their text.
 * The platform keeps them in the module store for security scans and later checks such as
 * build verification. They are never part of the Worker.
 */
export type DeployOriginalSources = { size: number; sha256: string };

/**
 * Most entries one `POST /projects/:id/deploy/upload-urls` or
 * `worker-upload-urls` request may name. The CLI sends a larger asset upload
 * as several requests of at most this many assets.
 */
export const DEPLOY_UPLOAD_URLS_BATCH_LIMIT = 5000;

/**
 * Most assets one deployment may list: the static assets Cloudflare accepts
 * per Worker version on Workers for Platforms.
 * https://developers.cloudflare.com/workers/platform/limits/#static-assets
 */
export const DEPLOY_ASSET_LIMIT = 100_000;

/**
 * Size the CLI fills an asset segment up to. A segment is the plain concatenation of its assets;
 * an asset larger than this is a segment on its own.
 */
export const ASSET_SEGMENT_TARGET_BYTES: number = 8 * 1024 * 1024;

/**
 * Most assets one segment may hold, so a segment of many small files is not
 * all of a request body: 8 MiB of 64-byte files would list about 131k assets,
 * about 6 MB of JSON, over the platform's 4 MiB upload URL request limit.
 */
export const ASSET_SEGMENT_MAX_ASSETS = 4096;

/**
 * Most segments one `POST /projects/:id/deploy/asset-segment-urls` request may
 * name: four full segments, about 1 MB of JSON, which also matches the bytes
 * the CLI reads ahead before uploading.
 */
export const ASSET_SEGMENT_URLS_BATCH_LIMIT = 4;

/**
 * One asset segment the CLI is about to upload: its bytes are its assets in this order, each
 * starting where the previous one ends. `sha256` names the R2 object and `md5` is signed into the
 * PUT.
 */
export type DeployAssetSegment = {
  sha256: string;
  md5: string;
  size: number;
  assets: Array<{ hash: string; size: number }>;
};

/**
 * Request body of `POST /projects/:id/deploy/asset-segment-urls`, sent only to platforms that
 * advertise `assetSegments` in discovery.
 */
export type DeployAssetSegmentUrlsRequest = { segments: Array<DeployAssetSegment> };

/**
 * Answer to an asset segment request, in request order: one conditional PUT
 * (`If-None-Match: *`) for each segment the platform does not hold yet, and `null` for one it
 * stores. R2 answers 412 when another deploy stored one since. Two segments may hold the same
 * bytes as different assets, so the answer follows the request rather than naming segments.
 */
export type DeployAssetSegmentUrlsResponse = { uploads: Array<DeployWorkerUploadUrl | null> };

/**
 * Request body of `POST /projects/:id/deploy/worker-upload-urls`. With
 * `store: true`, sent only to platforms that advertise `workerModuleStore`,
 * every module carries its MD5 and the platform answers with a
 * `DeployWorkerStoreUploadResponse`.
 */
export type DeployWorkerUploadRequest =
  | { modules: Array<DeployWorkerModule>; store?: undefined }
  | {
      modules: Array<DeployWorkerStoreModule>;
      store: true;
      originalSources?: DeployOriginalSources & { md5: string };
    };

/** One presigned R2 PUT and the headers it must be sent with. */
export type DeployWorkerUploadUrl = { url: string; headers: Record<string, string> };

/** Upload URLs for each requested module, in request order. */
export type DeployWorkerUploadResponse = {
  id: string;
  urls: Array<DeployWorkerUploadUrl>;
};

/**
 * Answer to a `store: true` upload request. `uploads` is keyed by SHA-256 and
 * holds one PUT for each distinct module the store does not hold yet; modules
 * that share bytes share an entry, and stored modules have none. Each PUT is
 * conditional (`If-None-Match: *`), so R2 answers 412 when the module is
 * already stored.
 */
export type DeployWorkerStoreUploadResponse = {
  id: string;
  uploads: Record<string, DeployWorkerUploadUrl>;
};

/**
 * Worker modules already uploaded through `worker-upload-urls`, named by its
 * upload `id`. `store: true` says the modules went to the module store.
 */
export type DeployWorkerInput = {
  id: string;
  modules: Array<DeployWorkerModule>;
  store?: true;
  originalSources?: DeployOriginalSources;
};

/**
 * JSON payload accepted by the managed deployment API. Worker modules travel
 * either inline as `workerFiles` or uploaded beforehand as `workerInput`,
 * never both.
 */
export type DeployUploadPayload = {
  manifest: DeployManifest;
  assetManifest: Record<string, DeployAssetManifestEntry>;
  workerFiles?: Record<string, string>;
  workerInput?: DeployWorkerInput;
} & DeploySourceMetadata & {
    preflight: 'true' | null;
  };

/** Asset declaration accepted by the direct-upload URL endpoint. */
export type DeployAssetUploadRequest = {
  blake3: string;
  md5: string;
  size: number;
  contentType: string;
};

/** Build one target-neutral artifact before either target adds provider state. */
export function createDeployArtifact(input: {
  manifest: DeployManifest;
  assetManifest: Record<string, DeployAssetManifestEntry>;
  workerFiles?: Record<string, string>;
}): DeployArtifact {
  return {
    artifactVersion: DEPLOY_ARTIFACT_VERSION,
    manifest: input.manifest,
    assetManifest: input.assetManifest,
    ...(input.workerFiles && Object.keys(input.workerFiles).length > 0
      ? { workerFiles: input.workerFiles }
      : {}),
  };
}

/**
 * Convert the canonical artifact into the stable hosted-platform wire shape.
 * Pass `workerInput` when the Worker modules were uploaded beforehand; the
 * artifact must then carry no inline `workerFiles`.
 */
export function createDeployUploadPayload(
  artifact: DeployArtifact,
  metadata: DeploySourceMetadata & { preflight: 'true' | null },
  workerInput?: DeployWorkerInput,
): DeployUploadPayload {
  if (workerInput && artifact.workerFiles) {
    throw new Error('A deployment sends its Worker modules inline or as uploads, not both.');
  }
  return {
    manifest: { ...artifact.manifest, bindings: { ...artifact.manifest.bindings } },
    assetManifest: { ...artifact.assetManifest },
    ...(artifact.workerFiles ? { workerFiles: { ...artifact.workerFiles } } : {}),
    ...(workerInput
      ? {
          workerInput: {
            id: workerInput.id,
            modules: workerInput.modules.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
            ...(workerInput.store && { store: true as const }),
            ...(workerInput.originalSources && {
              originalSources: {
                size: workerInput.originalSources.size,
                sha256: workerInput.originalSources.sha256,
              },
            }),
          },
        }
      : {}),
    ...metadata,
  };
}
