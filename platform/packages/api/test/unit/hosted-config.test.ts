import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PLATFORM_API_SUBREQUEST_LIMIT } from '@void/platform';
import { expect, it } from 'vite-plus/test';
import { parseJsoncObject } from '../../../../../packages/void/src/cli/generated-wrangler-config.ts';

type KvBinding = { binding: string; id: string };
type WorkerConfig = { kv_namespaces?: Array<KvBinding> };
type HostedConfig = WorkerConfig & {
  vars: Record<string, string>;
  env: Record<'production' | 'staging', WorkerConfig & { vars: Record<string, string> }>;
};

async function readConfig(path: string): Promise<HostedConfig> {
  return parseJsoncObject(
    await readFile(resolve(import.meta.dirname, path), 'utf8'),
  ) as HostedConfig;
}

const config = await readConfig('../../wrangler.jsonc');
const proxyConfig = await readConfig('../../../proxy/wrangler.jsonc');

it.each([
  ['default', config.vars, 'https://api.void.cloud', 'void-cron-fires'],
  ['production', config.env.production.vars, 'https://api.void.cloud', 'void-cron-fires'],
  ['staging', config.env.staging.vars, 'https://api.staging.void.cloud', 'void-cron-fires-staging'],
])('configures OAuth and cron queues for %s', (_name, vars, origin, queue) => {
  expect(vars).toMatchObject({
    AUTH_REDIRECT_URI: `${origin}/auth/callback`,
    CRON_FIRES_QUEUE_NAME: queue,
  });
});

function routingId(worker: WorkerConfig): string | undefined {
  return worker.kv_namespaces?.find((namespace) => namespace.binding === 'ROUTING')?.id;
}

// The API publishes `ai-logging:<projectId>` and the proxy reads it, so both must
// bind the same ROUTING namespace in every environment.
it.each([
  ['default', config, proxyConfig],
  ['production', config.env.production, proxyConfig.env.production],
  ['staging', config.env.staging, proxyConfig.env.staging],
])('binds the proxy and the API to the same ROUTING namespace in %s', (_name, api, proxy) => {
  expect(routingId(api)).toBeTruthy();
  expect(routingId(proxy)).toBe(routingId(api));
});

// Hosted has `securityAudits` on: the scan scheduler and the AI binding in every environment.
it('binds the security scan scheduler and AI, in its own SQLite migration', () => {
  type Worker = { durable_objects?: { bindings?: Array<unknown> }; ai?: unknown };
  for (const worker of [config, config.env.production, config.env.staging] as Array<Worker>) {
    expect(worker.durable_objects?.bindings).toContainEqual({
      name: 'SECURITY_SCAN_SCHEDULER',
      class_name: 'SecurityScanScheduler',
    });
    expect(worker.ai).toEqual({ binding: 'AI' });
  }
  const migrations = (config as unknown as { migrations: Array<unknown> }).migrations;
  expect(migrations).toContainEqual({
    tag: 'security-audits-v1',
    new_sqlite_classes: ['SecurityScanScheduler'],
  });
});

// Insights (design doc 0107): the scheduler DO in every environment, after the security tag.
it('binds the Insights scheduler in its own named SQLite migration', () => {
  type Worker = { durable_objects?: { bindings?: Array<unknown> } };
  for (const worker of [config, config.env.production, config.env.staging] as Array<Worker>) {
    expect(worker.durable_objects?.bindings).toContainEqual({
      name: 'INSIGHTS_SCHEDULER',
      class_name: 'InsightsScheduler',
    });
  }
  const migrations = (config as unknown as { migrations: Array<{ tag: string }> }).migrations;
  expect(migrations.at(-1)).toEqual({
    tag: 'insights-v1',
    new_sqlite_classes: ['InsightsScheduler'],
  });
  expect(migrations.at(-2)?.tag).toBe('security-audits-v1');
});

// Self-hosted installs get the same limit from createPlatformWorkerConfigs.
it('lets one invocation deploy the most assets a deployment may list', () => {
  const limits = (config as unknown as { limits: { subrequests?: number } }).limits;
  expect(limits.subrequests).toBe(PLATFORM_API_SUBREQUEST_LIMIT);
});
