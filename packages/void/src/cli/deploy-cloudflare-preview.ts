import { markCfBuildOutputAsPreview } from './cf-build-output.ts';
import { formatCloudflareChildFailure } from './cloudflare-child-report.ts';
import type { CloudflareChildReporter } from './cloudflare-child-report.ts';
import type { CloudflareOperationContext } from './cloudflare-operations.ts';
import { runCloudflarePreview } from './cloudflare-preview.ts';
import {
  createCloudflarePreviewWorkerApi,
  prepareCloudflarePreviewWorker,
} from './cloudflare-worker-preview.ts';
import type {
  CloudflarePreviewSecretApi,
  CloudflarePreviewWorkerApi,
  CloudflarePreviewWorkerTarget,
} from './cloudflare-worker-preview.ts';
import { readWranglerAuthToken } from './deploy-cloudflare-auth.ts';
import type { CloudflareBuild } from './deploy-cloudflare-build.ts';
import { createCfActivationRunner } from './deploy-cloudflare-helpers.ts';
import type { CloudflareMigration } from './deploy-cloudflare-migrate.ts';
import type { CloudflareDeploySource, CloudflarePreflight } from './deploy-cloudflare-preflight.ts';
import { log } from './deploy-helpers.ts';
import type { CloudflareDeployDeps, RunDeployOptions } from './deploy-types.ts';
import { SelfHostEnvValidationError, SelfHostSecretListError } from './env-validation.ts';
import type { SelfHostEnvContext } from './env-validation.ts';
import type { CliLogger } from './log-file.ts';

/** The secret check a Preview build runs in place of the production one. */
export function createCloudflarePreviewEnvCheck(input: {
  deps: CloudflareDeployDeps;
  source: CloudflareDeploySource;
  preflight: CloudflarePreflight;
  previewName: string;
}): (context: SelfHostEnvContext) => Promise<void> {
  const { deps, source, preflight, previewName } = input;
  const api: CloudflarePreviewWorkerApi =
    deps.previewWorkerApi ??
    createCloudflarePreviewWorkerApi({
      apiBaseUrl: preflight.apiBaseUrl,
      getToken: async () => {
        if (!preflight.assertUploaderStillPinned()) {
          throw new Error('deploy: refusing to read Cloudflare credentials.');
        }
        const read = await readWranglerAuthToken(preflight.runWrangler, source.configPath);
        if (!read.ok) {
          throw new Error(
            `deploy: could not read the Cloudflare session — ${formatCloudflareChildFailure(read.failure)}`,
          );
        }
        return read.token;
      },
    });
  return async (envContext) => {
    try {
      await prepareCloudflarePreviewWorker({
        api,
        target: { accountId: preflight.accountId, workerName: preflight.workerName },
        previewName,
        authEnabled: source.authEnabled,
        envContext,
        info: (message) => log.info(message),
      });
    } catch (error) {
      if (error instanceof SelfHostEnvValidationError) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new SelfHostSecretListError(
        message.startsWith('deploy:')
          ? message
          : `deploy: could not prepare the Worker for Previews — ${message}`,
      );
    }
  };
}

/**
 * Apply the shared Preview database's migrations, then upload the verified build as a Worker
 * Preview and report it. Production is unchanged.
 */
export async function publishCloudflareWorkerPreview(input: {
  readonly previewName: string;
  readonly rootConfigPath: string;
  readonly writeResult: RunDeployOptions['writeResult'];
  readonly exit: (code: number) => never;
  readonly cliLog: CliLogger;
  readonly reporter: CloudflareChildReporter;
  readonly preflight: CloudflarePreflight;
  readonly build: CloudflareBuild;
  readonly migration: CloudflareMigration;
}): Promise<void> {
  const { preflight, build, migration, exit } = input;
  if (preflight.usesCf && !preflight.cfUploaderIsPinned()) {
    return exit(1);
  }
  const cfOutput = preflight.usesCf ? await build.prepareBuildOutput() : null;
  if (!cfOutput && preflight.usesCf) {
    log.error('deploy: cf could not prepare the built Worker for deployment.');
    return exit(1);
  }
  if (cfOutput) {
    await markCfBuildOutputAsPreview(cfOutput.directory);
    await cfOutput.verifySettings?.();
  }
  const migrations = migration.applyMigrations ? await migration.applyMigrations() : 0;
  await runCloudflarePreview({
    runWrangler: createCfActivationRunner({
      cfOutput,
      accountId: preflight.accountId,
      apiBaseUrl: preflight.apiBaseUrl,
      workerName: preflight.workerName,
      configPath: build.generatedConfigPath,
      runWrangler: preflight.runWrangler,
      cfUploaderIsPinned: preflight.cfUploaderIsPinned,
      verifyCompatibilityRunner: preflight.assertUploaderStillPinned,
      reporter: input.reporter,
    }),
    // The deploy releases the build output it retained.
    cfOutput: null,
    workerName: preflight.workerName,
    previewName: input.previewName,
    accountId: preflight.accountId,
    configPath: input.rootConfigPath,
    uploadConfigPath: build.generatedConfigPath,
    verifyUploader: cfOutput ? preflight.cfUploaderIsPinned : preflight.assertUploaderStillPinned,
    summary: {
      migrations,
      d1MigrationsCurrent:
        migration.applyMigrations !== undefined && build.d1MigrateToken !== undefined,
    },
    writeResult: input.writeResult,
    reporter: input.reporter,
    cliLog: input.cliLog,
    exit,
  });
}

/**
 * The secrets `void secret --preview` manages. They live in the Worker's Preview base config,
 * which new Previews copy. An existing Preview keeps its own, so changes also go to `previewName`
 * when it is given.
 */
export type CloudflarePreviewSecretStore = {
  list(): Promise<Array<string>>;
  put(secrets: Readonly<Record<string, string>>): Promise<void>;
  delete(name: string): Promise<void>;
};

export function createCloudflarePreviewSecretStore(
  context: CloudflareOperationContext,
  previewName: string | undefined,
  api: CloudflarePreviewSecretApi &
    Pick<
      CloudflarePreviewWorkerApi,
      'readPreviewSecrets' | 'patchPreviewSecrets'
    > = createCloudflarePreviewWorkerApi({
    apiBaseUrl: context.apiBaseUrl,
    getToken: async () => {
      const read = await readWranglerAuthToken(context.runWrangler, context.configPath);
      if (!read.ok) {
        throw new Error(
          `secret: could not read the Cloudflare session — ${formatCloudflareChildFailure(read.failure)}`,
        );
      }
      return read.token;
    },
  }),
): CloudflarePreviewSecretStore {
  const target: CloudflarePreviewWorkerTarget = {
    accountId: context.accountId,
    workerName: context.workerName,
  };
  const updatePreview = async (secrets: Readonly<Record<string, string | null>>) => {
    if (previewName === undefined) {
      return;
    }
    if (await api.patchPreviewSecrets(target, previewName, secrets)) {
      log.info(`Updated the Preview "${previewName}".`);
    } else {
      log.warn(`The Preview "${previewName}" has no deployment; it gets the change when created.`);
    }
  };
  const missingWorker = () =>
    new Error(
      `secret: Worker "${target.workerName}" was not found in Cloudflare account ${target.accountId}. Deploy production first: void deploy --platform cloudflare`,
    );
  return {
    list: async () => {
      if (previewName === undefined) {
        return (await api.listBaseConfigSecrets(target)) ?? [];
      }
      const names = await api.readPreviewSecrets(target, previewName);
      if (!names) {
        throw new Error(
          `secret: the Preview "${previewName}" of "${target.workerName}" has no deployment.`,
        );
      }
      return [...names].sort();
    },
    put: async (secrets) => {
      if ((await api.listBaseConfigSecrets(target)) === null) {
        throw missingWorker();
      }
      await api.putBaseConfigSecrets(target, secrets);
      await updatePreview(secrets);
    },
    delete: async (name) => {
      const names = await api.listBaseConfigSecrets(target);
      const previewNames =
        previewName !== undefined && names !== null
          ? await api.readPreviewSecrets(target, previewName)
          : null;
      if (!names?.includes(name) && !previewNames?.has(name)) {
        throw new Error(`secret: ${name} is not set for Previews of "${target.workerName}".`);
      }
      if (names?.includes(name)) {
        await api.deleteBaseConfigSecret(target, name);
      }
      if (previewNames?.has(name)) {
        await updatePreview({ [name]: null });
      }
    },
  };
}
