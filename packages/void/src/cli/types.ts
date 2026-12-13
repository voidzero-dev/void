import type { RedirectRule } from '@void/deploy-core';

export type {
  AssetConfig,
  DeployAssetManifestEntry,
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
  DeployWorkerUploadUrl,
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
