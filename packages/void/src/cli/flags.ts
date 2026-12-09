import { readConfig } from '../config.ts';
import { getApiUrl, getToken } from './auth.ts';
import { PlatformClient } from './client.ts';
import {
  requireFlagshipAppId,
  resolveCloudflareOperationContext,
  setCloudflareFlag,
} from './cloudflare-operations.ts';
import type { FlagArgs } from './flags-args.ts';
import { printSuccess } from './output.ts';
import { readDeploymentPlatform, readProjectConfig } from './project.ts';

export async function runFlagCommand(
  root: string,
  { key, value, replaceDefinition }: FlagArgs,
): Promise<void> {
  const platform = readDeploymentPlatform(root);
  if (!platform || platform === 'none') {
    throw new Error('flags: Choose a deployment destination with `void init` first.');
  }
  if (platform === 'cloudflare') {
    const appId = requireFlagshipAppId(readConfig(root).cloudflare);
    await setCloudflareFlag(
      resolveCloudflareOperationContext(root),
      appId,
      key,
      value,
      replaceDefinition,
    );
  } else {
    const project = readProjectConfig(root);
    if (!project?.platformUrl || project.platformUrl !== getApiUrl(root)) {
      throw new Error(
        'flags: Link this project to the selected Void platform with `void project link` first.',
      );
    }
    const token = getToken(root);
    if (!token) {
      throw new Error('flags: Sign in with `void account login` first.');
    }
    await new PlatformClient(token, { apiUrl: project.platformUrl }).setFlag(
      project.projectId,
      key,
      value,
      replaceDefinition,
    );
  }
  printSuccess(`Set ${key} to ${JSON.stringify(value)}.`);
}
