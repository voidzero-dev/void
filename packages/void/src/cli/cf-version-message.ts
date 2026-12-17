import {
  constants,
  cpSync,
  mkdtempDisposableSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import {
  cloudflareVersionMessageModule,
  cloudflareVersionMessageReference,
  workflowExports,
} from '@void/deploy-cloudflare';
import { isRecord } from '@void/deploy-core';
import { join, resolve, toSlash } from 'pathslash';

/** Prepare a private version upload. Keep the input artifact reusable for a retry or preview. */
export async function withCloudflareVersionMessage<T>(
  directory: string,
  options: { message?: string; deferWorkflowSchedules?: ReadonlyArray<string> },
  upload: (directory: string, annotation: string | undefined) => T | Promise<T>,
): Promise<T> {
  const { message } = options;
  const reference = message && cloudflareVersionMessageReference(message);
  if (!reference && !options.deferWorkflowSchedules?.length) {
    return upload(directory, message);
  }
  using temp = mkdtempDisposableSync(join(tmpdir(), 'void-cf-version-'));
  const staged = realpathSync(temp.path);
  cpSync(directory, staged, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
  });
  const { getWorkerConfigPath, getWorkerBundleDir } =
    await import('@cloudflare/build-output-utils');
  const configPath = getWorkerConfigPath(staged);
  if (toSlash(realpathSync(configPath)) !== resolve(configPath)) {
    throw new Error('The private Cloudflare Worker config cannot be changed through a symlink.');
  }
  const config: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
  if (!isRecord(config)) {
    throw new Error('The private Cloudflare Worker config was not readable.');
  }
  if (options.deferWorkflowSchedules?.length) {
    await deferWorkflowSchedules(config, options.deferWorkflowSchedules);
  }
  if (reference && message) {
    const manifest = config.manifest;
    if (!isRecord(manifest) || manifest.type !== 'complete' || !isRecord(manifest.modules)) {
      throw new Error('The Cloudflare recovery snapshot requires a complete Worker bundle.');
    }
    const bundleDir = getWorkerBundleDir(staged);
    if (toSlash(realpathSync(bundleDir)) !== resolve(bundleDir)) {
      throw new Error('The Cloudflare recovery snapshot cannot be written through a symlink.');
    }
    const name = cloudflareVersionMessageModule(reference);
    if (Object.hasOwn(manifest.modules, name)) {
      throw new Error(`Worker module ${name} conflicts with the Cloudflare recovery snapshot.`);
    }
    // An undeclared file or dangling symlink must also retain its original contents.
    writeFileSync(join(bundleDir, name), message, { flag: 'wx', mode: 0o600 });
    manifest.modules[name] = { type: 'text' };
  }
  writeFileSync(configPath, JSON.stringify(config));
  return await upload(staged, reference || message);
}

/** cf deploy uses the export declarations both for its upload and for its separate Workflow PUTs. */
async function deferWorkflowSchedules(
  config: Record<string, unknown>,
  names: ReadonlyArray<string>,
) {
  const { exportsFromOutput } = await import('./cloudflare-worker-upload.ts');
  const unsafe = isRecord(config.unsafe) ? config.unsafe : {};
  const metadata = isRecord(unsafe.metadata) ? unsafe.metadata : {};
  // Keep the version exports byte-for-byte compatible with the next staged upload.
  config.unsafe = {
    ...unsafe,
    metadata: { exports: exportsFromOutput(config.exports, []), ...metadata },
  };
  for (const declaration of Object.values(workflowExports(config.exports))) {
    if (typeof declaration.name === 'string' && names.includes(declaration.name)) {
      delete declaration.schedules;
    }
  }
}
