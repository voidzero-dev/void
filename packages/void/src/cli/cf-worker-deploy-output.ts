import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { getWorkerAssetsDir, readBuildOutput } from '@cloudflare/build-output-utils';
import { dirname, join, resolve } from 'pathslash';
import { toNativeCloudflareConfig } from '../plugin-cloudflare-config.ts';
import { workerAssetFiles } from '../shared/worker-assets.ts';
import { stageContainerImages, stageNativeBuildOutput } from './cf-build-output.ts';
import type { CfBuildOutput } from './cf-build-output.ts';
import { codeUpdateStrategy, record } from './cf-config-migrate.ts';
import { normalizeContainerImagePaths } from './deploy-binding-snapshot.ts';
import { readGeneratedWranglerConfigFile } from './generated-wrangler-config.ts';
import type { ComplianceRegion } from './provision.ts';

/** Stage the single Worker selected for deploy, including its original module manifest. */
export async function prepareNativeWorkerDeploy(
  root: string,
  configPath: string,
  accountId: string,
  complianceRegion?: ComplianceRegion,
): Promise<{
  output: CfBuildOutput;
  configPath: string;
  verifyFrameworkWrapper: () => Promise<void>;
}> {
  const raw = readGeneratedWranglerConfigFile(configPath);
  if (Array.isArray(raw.containers)) {
    raw.containers = raw.containers.map((container) =>
      normalizeContainerImagePaths(container, dirname(configPath)),
    );
  }
  // Older plugins can emit the same flag more than once. Keep both snapshots normalized.
  if (Array.isArray(raw.compatibility_flags)) {
    raw.compatibility_flags = [...new Set(raw.compatibility_flags)];
  }
  const expected = toNativeCloudflareConfig(raw, root);
  const built = await readBuildOutput(root);
  const worker = built.workers.default;
  if (raw.assets !== undefined && !(worker.assetsDir && statSync(worker.assetsDir).isDirectory())) {
    throw new Error('Cloudflare Build Output is missing its assets directory. Rebuild the app.');
  }
  const directory = record(raw.assets)?.directory;
  if (
    typeof directory === 'string' &&
    worker.assetsDir &&
    workerAssetFiles(worker.assetsDir).next().done
  ) {
    const client = resolve(dirname(configPath), directory);
    if (existsSync(client) && !workerAssetFiles(client).next().done) {
      throw new Error(
        'Cloudflare Build Output has an empty assets directory but the client build contains files. Rebuild the app.',
      );
    }
  }
  if (worker.config.compatibilityFlags) {
    worker.config.compatibilityFlags = [...new Set(worker.config.compatibilityFlags)];
  }
  const { manifest, ...settings } = worker.config;
  const { entrypoint: _entrypoint, ...expectedSettings } = expected.worker;
  if (
    !manifest ||
    manifest.mainModule !== raw.main ||
    built.rootConfig.buildContext.isPreview ||
    raw.account_id !== accountId ||
    built.rootConfig.settings?.accountId !== accountId ||
    built.rootConfig.settings?.complianceRegion !== expected.complianceRegion ||
    (raw.compliance_region !== undefined &&
      complianceRegion !== undefined &&
      raw.compliance_region !== complianceRegion) ||
    built.containers.length > 0
  ) {
    throw new Error(
      'Cloudflare Build Output does not match the deployment target or generated Worker configuration. Rebuild the app.',
    );
  }
  // The build defers Docker and omits container references from its DO exports.
  // Verify the native settings before restoring those references in the upload copy.
  if (expected.containers?.length && expectedSettings.exports) {
    expectedSettings.exports = structuredClone(expectedSettings.exports);
    for (const declaration of Object.values(expectedSettings.exports)) {
      if ('container' in declaration) {
        delete declaration.container;
      }
    }
  }
  if (!isDeepStrictEqual(settings, expectedSettings)) {
    const field = [...new Set([...Object.keys(settings), ...Object.keys(expectedSettings)])].find(
      (key) => !isDeepStrictEqual(record(settings)?.[key], record(expectedSettings)?.[key]),
    );
    throw new Error(
      `Cloudflare Build Output differs from the generated Worker configuration (${field}). Apply deployment settings in void.config.ts and rebuild.`,
    );
  }
  if (expected.containers?.length) {
    worker.config.exports = expected.worker.exports;
  }
  const output = await stageNativeBuildOutput(
    { ...built, workers: { default: worker } },
    root,
    accountId,
  );
  const images: Array<{ dispose(): Promise<void> }> = [];
  const dispose = async () => {
    await output.dispose();
    await Promise.all(images.map((image) => image.dispose()));
  };
  try {
    await stageContainerImages(expected.containers, dirname(configPath), output.directory, images);
    const snapshot = join(output.directory, 'void-deploy-config.json');
    const configText = JSON.stringify(raw);
    writeFileSync(snapshot, configText);
    const pinned = await readStagedOutput(output.directory);
    pinned.workers.default.config = worker.config;
    const verifySettings = async (allowWrapperModules = false) => {
      const current = await readStagedOutput(output.directory);
      // Void's framework wrapper can add ES modules. Keep the original entry,
      // module declarations and settings, then pin the additions for every later check.
      if (allowWrapperModules) {
        const modules = current.workers.default.config.manifest?.modules;
        for (const [name, declaration] of Object.entries(modules ?? {})) {
          if (declaration.type === 'esm' && !Object.hasOwn(manifest.modules, name)) {
            manifest.modules[name] = declaration;
          }
        }
      }
      if (!isDeepStrictEqual(current, pinned) || readFileSync(snapshot, 'utf8') !== configText) {
        throw new Error('The staged Cloudflare deployment settings changed. Rebuild the app.');
      }
    };
    return {
      output: {
        ...output,
        codeUpdateStrategy: codeUpdateStrategy(raw),
        ...(worker.assetsDir && { assetsDirectory: getWorkerAssetsDir(output.directory) }),
        verifySettings,
        dispose,
      },
      configPath: snapshot,
      verifyFrameworkWrapper: () => verifySettings(true),
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

// The order in which the filesystem lists Container directories has no deployment meaning.
async function readStagedOutput(directory: string) {
  const built = await readBuildOutput(directory);
  built.containers.sort((left, right) => left.configPath.localeCompare(right.configPath));
  return built;
}
