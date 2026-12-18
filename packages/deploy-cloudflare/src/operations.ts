import type { FlagValue, R2LocationHint } from '@void/deploy-core';

/** Typed provider operations shared by app deployment and platform installation. */
type ConfigTarget = { configPath?: string };
type WorkerTarget = ConfigTarget & { workerName?: string };

export type WorkflowScheduleCleanup = {
  workflowName: string;
  className: string;
  limits?: unknown;
  concurrency?: unknown;
  default_retention?: unknown;
};

/** What a version upload, or a deploy of one, sends. */
type CloudflareVersionUploadInput = {
  message?: string;
  secretsFilePath?: string;
  assetsDirectory?: string;
  /** Install these schedules after removed schedules have released their account slots. */
  deferWorkflowSchedules?: ReadonlyArray<string>;
  noBundle?: boolean;
  /**
   * Attach the Cloudflare CLI to this terminal so that it can ask the
   * operator. The result then has only the exit status.
   */
  interactive?: boolean;
};

export type CloudflareOperation =
  | ({ type: 'auth.whoami' | 'auth.login' | 'auth.logout' | 'auth.token' } & ConfigTarget)
  | ({
      type: 'd1.list' | 'kv.namespace.list' | 'containers.list' | 'workers.subdomain.get';
    } & ConfigTarget)
  | ({ type: 'd1.info'; name: string } & ConfigTarget)
  | ({ type: 'flagship.app.get'; appId: string } & ConfigTarget)
  | ({
      type: 'flagship.flag.set';
      appId: string;
      key: string;
      value: FlagValue;
      replaceDefinition?: boolean;
    } & ConfigTarget)
  | ({
      type: 'workflows.entitlement';
      fedramp: boolean;
      schedules: boolean;
      steps: number;
      concurrency: number;
      retentionMs: number;
    } & ConfigTarget)
  | { type: 'd1.create'; name: string; binding: string; configPath: string }
  | ({ type: 'd1.execute'; database: string; configPath: string } & (
      | { sql: string; file?: never }
      | { file: string; sql?: never }
    ))
  | { type: 'd1.import'; database: string; file: string; configPath: string }
  | { type: 'd1.migrations.list' | 'd1.migrations.apply'; database: string; configPath: string }
  | { type: 'd1.time-travel.bookmark'; database: string; configPath: string }
  | {
      type: 'd1.time-travel.restore';
      database: string;
      target: { bookmark: string } | { timestamp: string };
      configPath: string;
    }
  | { type: 'kv.namespace.create'; name: string; binding: string; configPath: string }
  | ({ type: 'r2.bucket.info'; name: string } & ConfigTarget)
  | {
      type: 'r2.bucket.create';
      name: string;
      binding: string;
      configPath: string;
      locationHint?: R2LocationHint;
    }
  | { type: 'hyperdrive.create'; name: string; binding: string; configPath: string }
  | ({ type: 'queues.info' | 'queues.create'; name: string } & ConfigTarget)
  | ({ type: 'queues.consumer.remove'; queueName: string; workerName: string } & ConfigTarget)
  | ({
      type:
        | 'email.routing.settings'
        | 'email.routing.enable'
        | 'email.routing.rules.list'
        | 'email.sending.settings'
        | 'email.sending.enable';
      domain: string;
    } & ConfigTarget)
  | ({ type: 'secret.list' | 'secret.bulk' } & WorkerTarget)
  | ({ type: 'secret.put' | 'secret.delete'; name: string } & WorkerTarget)
  | ({ type: 'deployments.status' | 'deployments.list' | 'versions.list' } & WorkerTarget)
  | ({ type: 'versions.view'; versionId: string; includeSource?: boolean } & WorkerTarget)
  | ({
      type: 'versions.deploy';
      versions: Array<{ versionId: string; percentage: number }>;
      message?: string;
      bypassDeploymentChecks?: boolean;
    } & WorkerTarget)
  | ({ type: 'versions.upload' } & CloudflareVersionUploadInput & WorkerTarget)
  | ({
      type: 'worker.deploy';
      /**
       * Create the Worker, and fail rather than touch a Worker that already exists. The result
       * then has `failure: 'worker-exists'`.
       */
      createOnly?: true;
    } & CloudflareVersionUploadInput &
      WorkerTarget)
  | ({
      /**
       * Create or update a named Workers Preview from the prebuilt output. A Preview has its own
       * URL and settings and never receives production traffic.
       */
      type: 'previews.deploy';
      previewName: string;
    } & WorkerTarget)
  | ({ type: 'previews.delete'; previewName: string } & WorkerTarget)
  | ({ type: 'triggers.deploy'; assets?: boolean } & WorkerTarget)
  | ({ type: 'triggers.clear-crons' | 'triggers.clear-domains' } & WorkerTarget)
  | ({
      type: 'triggers.clear-workflow-schedules';
      workerName: string;
      inspectOnly?: boolean;
    } & WorkflowScheduleCleanup &
      ConfigTarget)
  | ({ type: 'tail'; search?: string; versionId?: string; status?: 'error' } & WorkerTarget);

export type CloudflareUploadResult = {
  versionId: string;
  previewUrl?: string;
  workersDevUrl?: string;
};

/** Structured `previews.deploy` data, decoded by the runner from the provider's response. */
export type CloudflarePreviewUploadResult = {
  previewId: string;
  previewName: string;
  deploymentId: string;
  /** Absent when the Worker has Preview URLs turned off. */
  previewUrl?: string;
  deploymentUrl?: string;
};

export type CloudflareProviderError = {
  code?: number;
  message: string;
};
