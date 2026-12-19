import type { RedirectRule } from '@void/deploy-core';

export type {
  AssetConfig,
  DeployAssetManifestEntry,
  DeployAssetSegment,
  DeployAssetSegmentUrlsResponse,
  DeployAssetUploadRequest,
  DeployEvent,
  DeployManifest,
  DeployOriginalSources,
  DeployTarget,
  DeployTargetAdapter,
  DeployUploadPayload,
  DeployWorkerInput,
  DeployWorkerModule,
  DeployWorkerStoreModule,
  DeployWorkerStoreUploadResponse,
  DeployWorkerUploadRequest,
  DeployWorkerUploadResponse,
  HeaderRule,
  LiveManifestMeta,
  QueueMeta,
  RedirectRule,
  SandboxManifestMeta,
  ScheduleMeta,
  WebSocketManifestMeta,
} from '@void/deploy-core';

/** CLI- and development-only routing metadata, stripped before serialization. */
export type DevRedirectRule = RedirectRule & {
  force?: boolean;
  origin?: string;
};
