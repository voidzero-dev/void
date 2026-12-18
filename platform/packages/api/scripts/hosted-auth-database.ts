/// <reference types="node" />

import { fileURLToPath } from 'node:url';
import { parseRootWranglerConfig, readStoredResourceName } from '@void/deploy-cloudflare';
import { isRecord } from '@void/deploy-core';
import { CF_API_BASE, cfFetch } from '../src/provisioning/cloudflare-api.ts';

/** Hosted deployments use Wrangler directly, so the installer's Hyperdrive check never runs. */
export async function hostedAuthDatabaseArgs(
  env: 'production' | 'staging',
): Promise<Array<string>> {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!account || !token) {
    throw new Error(
      'Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN to verify hosted Hyperdrive caching.',
    );
  }
  const config = parseRootWranglerConfig(
    fileURLToPath(new URL('../wrangler.jsonc', import.meta.url)),
  );
  const target = isRecord(config.env) && config.env[env];
  const id = isRecord(target) && readStoredResourceName(target, 'hyperdrive', 'HYPERDRIVE', 'id');
  if (!id || !/^[a-f0-9]{32}$/.test(id)) {
    throw new Error(`Missing API HYPERDRIVE configuration for ${env}.`);
  }
  const drive = await cfFetch<{ id: string; caching?: { disabled?: boolean } }>(
    `${CF_API_BASE}/${encodeURIComponent(account)}/hyperdrive/configs/${id}`,
    token,
  );
  if (drive.id !== id || drive.caching?.disabled !== true) {
    throw new Error(`Disable query caching on the ${env} API Hyperdrive ${id} before deploying.`);
  }
  return ['--var', 'PLATFORM_AUTH_DATABASE_UNCACHED:true'];
}
