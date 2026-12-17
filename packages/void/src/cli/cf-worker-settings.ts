import { isRecord } from '@void/deploy-core';
import { getVoidUserAgent } from './cf-user-agent.ts';
import { remainingCloudflareTimeMs } from './cloudflare-operation-timeout.ts';

/**
 * Version uploads leave Worker-wide settings untouched. Publish the explicit settings that
 * `cloudflareWorkerSettingsFromSnapshot` read from a trigger snapshot.
 */
export async function publishCloudflareWorkerSettings(options: {
  apiBaseUrl: string;
  accountId: string;
  workerName: string;
  settings: Record<string, unknown>;
  headers: Record<string, string>;
}): Promise<void> {
  const endpoint = `${options.apiBaseUrl.replace(/\/$/, '')}/accounts/${encodeURIComponent(options.accountId)}/workers/scripts/${encodeURIComponent(options.workerName)}/script-settings`;
  const response = await fetch(endpoint, {
    method: 'PATCH',
    headers: {
      'User-Agent': getVoidUserAgent(),
      ...options.headers,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(options.settings),
    redirect: 'error',
    signal: AbortSignal.timeout(remainingCloudflareTimeMs(30_000)),
  });
  const body: unknown = await response.json();
  if (!response.ok || !isRecord(body) || body.success !== true) {
    throw new Error(`Cloudflare did not update Worker settings (HTTP ${response.status}).`);
  }
}
