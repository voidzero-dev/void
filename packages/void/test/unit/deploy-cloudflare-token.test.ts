import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CloudflareCommandResult, CloudflareOperation } from '@void/deploy-cloudflare';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  planCloudflareTokenProbes,
  readCloudflareEnvApiToken,
  verifyCloudflareTokenPermissions,
} from '../../src/cli/deploy-cloudflare-token.ts';
import type { CloudflareTokenProbe } from '../../src/cli/deploy-cloudflare-token.ts';
import type { DesiredResourceSet } from '../../src/cli/provision.ts';

const D1_ID = '52b3bbc7-c473-4b26-9486-1345f5de61c4';
const KV_ID = '7c07b54c9f2a4d1e8b3f6a0c153aa11a';

let dir: string | undefined;
afterEach(() => {
  if (dir) {
    rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

function writeConfig(config: Record<string, unknown>): string {
  dir = mkdtempSync(join(tmpdir(), 'void-token-probe-'));
  const configPath = join(dir, 'wrangler.jsonc');
  writeFileSync(configPath, JSON.stringify({ account_id: 'acc', name: 'app', ...config }));
  return configPath;
}

const desired = (overrides: Partial<DesiredResourceSet> = {}): DesiredResourceSet => ({
  kvNamespaces: [],
  queues: [],
  ...overrides,
});

const ok: CloudflareCommandResult = { status: 0, stdout: '[]', stderr: '' };

function verify(
  probes: ReadonlyArray<CloudflareTokenProbe>,
  respond: (operation: CloudflareOperation) => CloudflareCommandResult,
  extra: { fetchImpl?: typeof fetch; workersBuilds?: boolean } = {},
) {
  return verifyCloudflareTokenPermissions({
    probes,
    accountId: 'acc',
    apiBaseUrl: 'https://api.cloudflare.com/client/v4',
    token: 'token',
    runWrangler: (operation) => respond(operation),
    fetchImpl: extra.fetchImpl,
    workersBuilds: extra.workersBuilds ?? false,
  });
}

describe('planCloudflareTokenProbes', () => {
  it('runs no probe for an app without D1, KV, R2, Hyperdrive or Queues', () => {
    const configPath = writeConfig({});
    expect(
      planCloudflareTokenProbes({
        desired: desired(),
        configPath,
        provision: false,
        appliesD1Migrations: false,
      }),
    ).toEqual([]);
  });

  it('probes D1 when the deploy applies migrations or creates the database', () => {
    const recorded = writeConfig({
      d1_databases: [{ binding: 'DB', database_name: 'app-db', database_id: D1_ID }],
    });
    const d1 = desired({ d1: { binding: 'DB', name: 'app-db' } });
    const plan = (configPath: string, appliesD1Migrations: boolean) =>
      planCloudflareTokenProbes({
        desired: d1,
        configPath,
        provision: false,
        appliesD1Migrations,
      }).map((probe) => probe.kind);
    expect(plan(recorded, false)).toEqual([]);
    expect(plan(recorded, true)).toEqual(['d1']);
    expect(plan(writeConfig({}), false)).toEqual(['d1']);
  });

  it('probes KV, R2 and Hyperdrive only when they must be provisioned', () => {
    const resources = desired({
      kvNamespaces: [{ binding: 'KV', title: 'app-kv' }],
      r2: { binding: 'STORAGE', bucketName: 'app-storage' },
      hyperdrive: { binding: 'HYPERDRIVE', name: 'app-db', connectionString: 'postgres://x' },
    });
    const recorded = writeConfig({
      kv_namespaces: [{ binding: 'KV', id: KV_ID }],
      r2_buckets: [{ binding: 'STORAGE', bucket_name: 'app-storage' }],
      hyperdrive: [{ binding: 'HYPERDRIVE', id: 'a'.repeat(32) }],
    });
    const plan = (provision: boolean) =>
      planCloudflareTokenProbes({
        desired: resources,
        configPath: recorded,
        provision,
        appliesD1Migrations: false,
      }).map((probe) => probe.kind);
    expect(plan(false)).toEqual([]);
    expect(plan(true)).toEqual(['kv', 'r2', 'hyperdrive']);
  });

  it('always probes Queues, which every deploy reads by name', () => {
    expect(
      planCloudflareTokenProbes({
        desired: desired({ queues: ['app-jobs'] }),
        configPath: writeConfig({}),
        provision: false,
        appliesD1Migrations: false,
      }),
    ).toEqual([
      expect.objectContaining({
        kind: 'queues',
        operation: expect.objectContaining({ type: 'queues.info', name: 'app-jobs' }),
      }),
    ]);
  });
});

describe('verifyCloudflareTokenPermissions', () => {
  const d1Probe: CloudflareTokenProbe = {
    kind: 'd1',
    binding: 'DB',
    operation: { type: 'd1.list' },
  };
  const queuesProbe: CloudflareTokenProbe = {
    kind: 'queues',
    binding: 'app-jobs',
    operation: { type: 'queues.info', name: 'app-jobs' },
  };

  it('names every missing permission and where to add it in Workers Builds', async () => {
    const message = await verify(
      [d1Probe, queuesProbe],
      (operation) =>
        operation.type === 'd1.list'
          ? { status: 1, stdout: '', stderr: 'Authentication error', errorCode: 10_000 }
          : {
              status: 1,
              stdout: '',
              stderr: 'Cloudflare did not return the Queue list. (HTTP 403)',
            },
      { workersBuilds: true },
    );
    expect(message).toContain('the Cloudflare API token is missing permissions this app needs:');
    expect(message).toContain('• D1: Edit (D1, for DB)');
    expect(message).toContain('• Queues: Edit (Queues, for app-jobs)');
    expect(message).toContain('Workers Builds API token in My Profile > API Tokens');
    expect(message).toContain('Settings > Build > API token');
    expect(message).toContain('Nothing was built or deployed.');
  });

  it('accepts a read that finds no resource', async () => {
    const r2Probe: CloudflareTokenProbe = {
      kind: 'r2',
      binding: 'STORAGE',
      operation: { type: 'r2.bucket.info', name: 'app-storage' },
    };
    await expect(
      verify([r2Probe], () => ({ status: 1, stdout: '', stderr: 'missing', errorCode: 10_006 })),
    ).resolves.toBeNull();
    await expect(verify([d1Probe], () => ok)).resolves.toBeNull();
  });

  it('reports another failure without claiming a missing permission', async () => {
    const message = await verify([d1Probe], () => ({
      status: 1,
      stdout: '',
      stderr: 'socket hang up',
    }));
    expect(message).toContain('could not confirm that the Cloudflare API token can use');
    expect(message).not.toContain('D1: Edit');
  });

  it('reads Hyperdrive over the API with the deploy token', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 403 }));
    const message = await verify(
      [{ kind: 'hyperdrive', binding: 'HYPERDRIVE', operation: null }],
      () => ok,
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.cloudflare.com/client/v4/accounts/acc/hyperdrive/configs?page=1&per_page=1',
      expect.objectContaining({ headers: { Authorization: 'Bearer token' } }),
    );
    expect(message).toContain('• Hyperdrive: Edit (Hyperdrive, for HYPERDRIVE)');
    expect(message).toContain('Add them to the token in My Profile > API Tokens');
  });

  it('names the Hyperdrive permission when the API answers 401', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { success: false, errors: [{ code: 10_000, message: 'Authentication error' }] },
        { status: 401 },
      ),
    );
    const message = await verify(
      [{ kind: 'hyperdrive', binding: 'HYPERDRIVE', operation: null }],
      () => ok,
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    expect(message).toContain('• Hyperdrive: Edit (Hyperdrive, for HYPERDRIVE)');
    expect(message).not.toContain('could not confirm');
  });

  it('shows a product error as Cloudflare reported it', async () => {
    const message = await verify(
      [
        {
          kind: 'r2',
          binding: 'STORAGE',
          operation: { type: 'r2.bucket.info', name: 'app-storage' },
        },
      ],
      () => ({
        status: 1,
        stdout: '',
        stderr: 'Please enable R2 through the Cloudflare Dashboard.',
        errorCode: 10_042,
      }),
    );
    expect(message).toContain('Please enable R2 through the Cloudflare Dashboard.');
    expect(message).toContain('Fix any problem Cloudflare reported above');
    expect(message).not.toContain('Workers R2 Storage: Edit');
  });

  it('reads the deploy token from the environment only', () => {
    expect(readCloudflareEnvApiToken({})).toBeUndefined();
    expect(readCloudflareEnvApiToken({ CF_API_TOKEN: ' token ' })).toBe('token');
    expect(readCloudflareEnvApiToken({ CLOUDFLARE_API_TOKEN: 'a', CF_API_TOKEN: 'b' })).toBe('a');
  });
});
