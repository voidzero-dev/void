import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import {
  ASSET_SEGMENT_MAX_ASSETS,
  ASSET_SEGMENT_TARGET_BYTES,
  ASSET_SEGMENT_URLS_BATCH_LIMIT,
} from '@void/deploy-core';
import { getContentType } from '@void/edge';
import type { SpinnerResult } from '@voidzero-dev/vite-plus-prompts';
import type { PlatformClient } from './client.ts';
import type { DeployProgress } from './deploy-progress.ts';
import { uploadAssetsToR2 } from './direct-r2-upload.ts';
import type { DirectR2PutItem } from './direct-r2-upload.ts';
import type { CliLogger } from './log-file.ts';
import { Buffer } from './node-buffer.ts';
import { formatCount } from './output.ts';
import type { AssetManifestEntry, AssetSource } from './package.ts';
import type { DeployAssetSegment } from './types.ts';

/** One distinct asset the platform needs, read from `source` only when it is sent. */
export type NeededAsset = Readonly<{
  path: string;
  source: AssetSource;
  blake3: string;
  md5: string;
  size: number;
}>;

/** Assets packed into one segment, in the order their bytes follow each other. */
export type AssetSegmentPlan = { size: number; assets: Array<NeededAsset> };

/**
 * Most segment bytes the CLI reads before uploading them: four full segments. With
 * `R2_PUT_MAX_BYTES_IN_FLIGHT` (16 MiB) two PUTs run while the next two wait, and memory stays
 * bounded whatever the build size. A segment holding one larger asset is a wave on its own.
 */
export const ASSET_SEGMENT_WAVE_BYTES: number = 32 * 1024 * 1024;

type AssetUploadContext = {
  s: SpinnerResult;
  cliLog: CliLogger | undefined;
  progress: DeployProgress | undefined;
};

/**
 * Upload the assets preflight reported as `needed`, reading each from disk as it is sent. A
 * platform that stores segments gets bundles; an older one gets one PUT per asset.
 */
export async function uploadNeededAssets(
  client: PlatformClient,
  projectId: string,
  {
    assetManifest,
    assetPaths,
    needed,
  }: {
    assetManifest: Record<string, AssetManifestEntry>;
    assetPaths: ReadonlyMap<string, AssetSource>;
    needed: ReadonlyArray<string>;
  },
  context: AssetUploadContext,
): Promise<void> {
  const assets = neededAssets(assetManifest, assetPaths, needed);
  if (await client.supportsAssetSegments()) {
    await uploadAssetSegments(client, projectId, assets, needed.length, context);
  } else {
    await uploadAssetObjects(client, projectId, assets, needed.length, context);
  }
}

/**
 * The needed assets, one per BLAKE3 hash, in path order. `assetManifest` still lists every path,
 * so identical files (prerendered twins, duplicated images) are uploaded once. Sorting before
 * picking each hash's path keeps the choice, and so the segments, the same for the same needed
 * set whatever order preflight answered in.
 */
function neededAssets(
  assetManifest: Record<string, AssetManifestEntry>,
  assetPaths: ReadonlyMap<string, AssetSource>,
  needed: ReadonlyArray<string>,
): Array<NeededAsset> {
  const seen = new Set<string>();
  const assets: Array<NeededAsset> = [];
  for (const path of [...needed].sort(comparePaths)) {
    const entry = assetManifest[path];
    const source = assetPaths.get(path);
    if (!entry || source === undefined) {
      throw new Error(`internal: preflight returned ${path} but assetManifest has no entry`);
    }
    if (seen.has(entry.blake3)) {
      continue;
    }
    seen.add(entry.blake3);
    assets.push({ path, source, blake3: entry.blake3, md5: entry.md5, size: entry.size });
  }
  return assets;
}

/** Code-unit order, so packing does not depend on the user's locale. */
function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Pack `assets` into segments of up to `ASSET_SEGMENT_TARGET_BYTES` and `ASSET_SEGMENT_MAX_ASSETS`,
 * in path order, filling each before starting the next. An asset larger than the target is a segment on its own and does not
 * cut short the segment being filled. The same assets always pack into the same segments, so a
 * deploy retried after a failure finds its segments already stored.
 */
export function planAssetSegments(assets: ReadonlyArray<NeededAsset>): Array<AssetSegmentPlan> {
  const segments: Array<AssetSegmentPlan> = [];
  let filling: AssetSegmentPlan | undefined;
  for (const asset of [...assets].sort((a, b) => comparePaths(a.path, b.path))) {
    if (asset.size > ASSET_SEGMENT_TARGET_BYTES) {
      segments.push({ size: asset.size, assets: [asset] });
      continue;
    }
    if (
      !filling ||
      filling.size + asset.size > ASSET_SEGMENT_TARGET_BYTES ||
      filling.assets.length === ASSET_SEGMENT_MAX_ASSETS
    ) {
      filling = { size: 0, assets: [] };
      segments.push(filling);
    }
    filling.assets.push(asset);
    filling.size += asset.size;
  }
  return segments;
}

/**
 * Group segments into waves of at most `ASSET_SEGMENT_WAVE_BYTES` and one URL request each. A
 * segment larger than the wave budget goes alone.
 */
function assetSegmentWaves(
  segments: ReadonlyArray<AssetSegmentPlan>,
): Array<Array<AssetSegmentPlan>> {
  const waves: Array<Array<AssetSegmentPlan>> = [];
  let wave: Array<AssetSegmentPlan> = [];
  let bytes = 0;
  for (const segment of segments) {
    if (
      wave.length > 0 &&
      (bytes + segment.size > ASSET_SEGMENT_WAVE_BYTES ||
        wave.length === ASSET_SEGMENT_URLS_BATCH_LIMIT)
    ) {
      waves.push(wave);
      wave = [];
      bytes = 0;
    }
    wave.push(segment);
    bytes += segment.size;
  }
  if (wave.length > 0) {
    waves.push(wave);
  }
  return waves;
}

async function uploadAssetSegments(
  client: PlatformClient,
  projectId: string,
  assets: ReadonlyArray<NeededAsset>,
  neededCount: number,
  { s, cliLog, progress }: AssetUploadContext,
): Promise<void> {
  const segments = planAssetSegments(assets);
  let totalBytes = 0;
  let largestSegmentBytes = 0;
  for (const segment of segments) {
    totalBytes += segment.size;
    largestSegmentBytes = Math.max(largestSegmentBytes, segment.size);
  }
  cliLog?.info('asset_segments_planned', {
    assetCount: assets.length,
    dedupedFrom: neededCount,
    segmentCount: segments.length,
    totalBytes,
    largestSegmentBytes,
  });
  progress?.startUploadBatch(totalBytes);
  s.message(
    `Uploading ${formatCount(assets.length, 'asset')} in ${formatCount(segments.length, 'bundle')}...`,
  );

  let uploadedCount = 0;
  for (const wave of assetSegmentWaves(segments)) {
    const read = await Promise.all(wave.map(readAssetSegment));
    const uploads = await client.requestAssetSegmentUrls(
      projectId,
      read.map(({ segment }) => segment),
    );
    const items: Array<DirectR2PutItem> = [];
    for (const [index, { plan, segment, bytes }] of read.entries()) {
      // Stored segments get no URL. A conditional PUT answered 412 was stored since.
      const upload = uploads[index];
      if (!upload) {
        continue;
      }
      items.push({
        path: `the asset bundle starting with ${plan.assets[0].path}`,
        hash: segment.sha256,
        size: segment.size,
        body: () => bytes,
        url: upload.url,
        headers: upload.headers,
        existingIsUploaded: true,
      });
    }
    uploadedCount += items.length;
    await uploadAssetsToR2(items, cliLog, undefined, (item) => progress?.uploaded(item.size));
  }
  cliLog?.info('asset_segments_uploaded', {
    segmentCount: segments.length,
    uploadedCount,
    storedCount: segments.length - uploadedCount,
  });
}

/** Read a segment's assets from disk into one buffer and name it by its SHA-256. */
async function readAssetSegment(
  plan: AssetSegmentPlan,
): Promise<{ plan: AssetSegmentPlan; segment: DeployAssetSegment; bytes: Buffer }> {
  const bytes = Buffer.allocUnsafe(plan.size);
  let offset = 0;
  for (const asset of plan.assets) {
    await readAssetFile(asset, bytes.subarray(offset, offset + asset.size));
    offset += asset.size;
  }
  return {
    plan,
    bytes,
    segment: {
      sha256: createHash('sha256').update(bytes).digest('hex'),
      md5: createHash('md5').update(bytes).digest('hex'),
      size: plan.size,
      assets: plan.assets.map((asset) => ({ hash: asset.blake3, size: asset.size })),
    },
  };
}

/** One presigned PUT per asset, for platforms that predate asset segments. */
async function uploadAssetObjects(
  client: PlatformClient,
  projectId: string,
  assets: ReadonlyArray<NeededAsset>,
  neededCount: number,
  { s, cliLog, progress }: AssetUploadContext,
): Promise<void> {
  s.message(`Requesting upload URLs for ${formatCount(neededCount, 'asset')}...`);
  cliLog?.info('presign_request_start', { assetCount: assets.length, dedupedFrom: neededCount });
  const presignStartedAt = Date.now();
  const urls = await client.requestUploadUrls(
    projectId,
    assets.map((asset) => ({
      blake3: asset.blake3,
      md5: asset.md5,
      size: asset.size,
      // Signed into the presigned PUT; dispatch serves with the same table.
      contentType: getContentType(asset.path),
    })),
  );
  cliLog?.info('presign_request_end', {
    urlsReceived: Object.keys(urls).length,
    durationMs: Date.now() - presignStartedAt,
  });

  let totalBytes = 0;
  const items: Array<DirectR2PutItem> = [];
  for (const asset of assets) {
    const presigned = urls[asset.blake3];
    if (!presigned) {
      throw new Error(
        `Platform did not return an upload URL for ${asset.path} (blake3=${asset.blake3}). ` +
          `This indicates a server-side bug or a stale client.`,
      );
    }
    totalBytes += asset.size;
    items.push({
      path: asset.path,
      hash: asset.blake3,
      size: asset.size,
      body: () => readAssetFile(asset),
      url: presigned.url,
      headers: presigned.headers,
    });
  }
  // Before the message, so it never shows the previous batch's bytes.
  progress?.startUploadBatch(totalBytes);
  s.message(`Uploading ${formatCount(items.length, 'asset')} to R2...`);
  await uploadAssetsToR2(items, cliLog, undefined, (item) => progress?.uploaded(item.size));
}

/**
 * Read `asset` into `target` and check it still has the size and MD5 it was hashed with. The
 * deploy hashed every file before preflight; uploading bytes that changed since would publish a
 * file that does not match its manifest entry, which the platform would only catch later and less
 * clearly.
 */
export async function readAssetFile(
  asset: NeededAsset,
  target: Buffer = Buffer.allocUnsafe(asset.size),
): Promise<Buffer> {
  if (typeof asset.source !== 'string') {
    asset.source.copy(target);
    return target;
  }
  let handle: FileHandle;
  try {
    handle = await open(asset.source, 'r');
  } catch (err) {
    throw (err as NodeJS.ErrnoException).code === 'ENOENT' ? assetChangedError(asset.path) : err;
  }
  try {
    if ((await handle.stat()).size !== asset.size) {
      throw assetChangedError(asset.path);
    }
    let offset = 0;
    while (offset < asset.size) {
      const { bytesRead } = await handle.read(target, offset, asset.size - offset, offset);
      if (bytesRead === 0) {
        throw assetChangedError(asset.path);
      }
      offset += bytesRead;
    }
  } finally {
    await handle.close();
  }
  if (createHash('md5').update(target).digest('hex') !== asset.md5) {
    throw assetChangedError(asset.path);
  }
  return target;
}

function assetChangedError(path: string): Error {
  return new Error(
    `deploy: The asset ${path} changed on disk during the deploy, so it no longer matches the hash taken before the upload. ` +
      'Wait until nothing is writing to the build output, then run `void deploy` again.',
  );
}
