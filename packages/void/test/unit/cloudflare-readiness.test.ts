import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  readCachedWorkersDevSubdomain,
  readCloudflareWorkersDevSubdomain,
  rememberCloudflareWorkersDevSubdomain,
  resolveCloudflareReadinessAccessOrigin,
  resolveOperatorWorkersDevSubdomain,
  withRecordedReadinessEnv,
} from '../../src/cli/cloudflare-readiness.ts';

const roots: Array<string> = [];
async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-readiness-'));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe('Cloudflare readiness state', () => {
  it('normalizes the operator subdomain', () => {
    expect(
      resolveOperatorWorkersDevSubdomain({
        CLOUDFLARE_WORKERS_SUBDOMAIN: 'Developer-Platform-Experience.workers.dev',
      }),
    ).toBe('developer-platform-experience');
  });

  it('rejects an invalid operator subdomain', () => {
    expect(() =>
      resolveOperatorWorkersDevSubdomain({
        CLOUDFLARE_WORKERS_SUBDOMAIN: 'https://example.com/path',
      }),
    ).toThrow('CLOUDFLARE_WORKERS_SUBDOMAIN');
  });

  it('treats an unset GitHub Actions variable as absent', () => {
    expect(
      resolveOperatorWorkersDevSubdomain({ CLOUDFLARE_WORKERS_SUBDOMAIN: '' }),
    ).toBeUndefined();
  });

  it('caches a Wrangler-reported subdomain and preserves unrelated state', async () => {
    const root = await tempRoot();
    expect(
      rememberCloudflareWorkersDevSubdomain(
        root,
        'account-a',
        'https://void-ready-abc-app.developer-platform-experience.workers.dev',
      ),
    ).toBe(true);
    expect(readCachedWorkersDevSubdomain(root, 'account-a')).toBe('developer-platform-experience');
    expect(readCachedWorkersDevSubdomain(root, 'account-b')).toBeUndefined();
    expect(JSON.parse(await readFile(join(root, '.void', 'cloudflare.json'), 'utf8'))).toEqual({
      workersDevSubdomains: { 'account-a': 'developer-platform-experience' },
    });
  });

  it('keeps cached subdomains isolated when a project switches accounts', async () => {
    const root = await tempRoot();
    rememberCloudflareWorkersDevSubdomain(root, 'account-a', 'https://app.first-team.workers.dev');
    rememberCloudflareWorkersDevSubdomain(root, 'account-b', 'https://app.second-team.workers.dev');

    expect(readCachedWorkersDevSubdomain(root, 'account-a')).toBe('first-team');
    expect(readCachedWorkersDevSubdomain(root, 'account-b')).toBe('second-team');
  });

  it('ignores URLs outside workers.dev', async () => {
    const root = await tempRoot();
    expect(rememberCloudflareWorkersDevSubdomain(root, 'account-a', 'https://example.com')).toBe(
      false,
    );
    expect(readCachedWorkersDevSubdomain(root, 'account-a')).toBeUndefined();
  });
});

describe('Cloudflare readiness Access origin', () => {
  it('normalizes the opted-in origin', () => {
    expect(
      resolveCloudflareReadinessAccessOrigin({
        CF_ACCESS_READINESS_ORIGIN: ' https://Dashboard.Internal.Example.com/ ',
      }),
    ).toBe('https://dashboard.internal.example.com');
  });

  it.each([
    'http://dashboard.example.com',
    'https://dashboard.example.com/__void/ready',
    'https://dashboard.example.com/?token=1',
    'https://dashboard.example.com/#ready',
    'https://user:pass@dashboard.example.com',
    'https://*.internal.example.com',
    'dashboard.example.com',
  ])('rejects %s', (value) => {
    expect(() =>
      resolveCloudflareReadinessAccessOrigin({ CF_ACCESS_READINESS_ORIGIN: value }),
    ).toThrow('CF_ACCESS_READINESS_ORIGIN');
  });

  it('treats an unset or empty GitHub Actions variable as absent', () => {
    expect(resolveCloudflareReadinessAccessOrigin({})).toBeUndefined();
    expect(
      resolveCloudflareReadinessAccessOrigin({ CF_ACCESS_READINESS_ORIGIN: '' }),
    ).toBeUndefined();
    expect(
      resolveCloudflareReadinessAccessOrigin({ CF_ACCESS_READINESS_ORIGIN: '  ' }),
    ).toBeUndefined();
  });
});

describe('recorded readiness input', () => {
  it('records the operator values once and keeps them after the environment changes', () => {
    const operator = {
      CLOUDFLARE_WORKERS_SUBDOMAIN: 'my-team',
      CF_ACCESS_READINESS_ORIGIN: 'https://app.example.com',
    };
    const later = {
      CLOUDFLARE_WORKERS_SUBDOMAIN: 'collector',
      CF_ACCESS_READINESS_ORIGIN: 'https://collector.example.com',
    };
    const recorded = withRecordedReadinessEnv({}, { ...operator, PATH: '/bin' });
    expect(recorded).toEqual({ readinessEnv: operator });
    expect(withRecordedReadinessEnv(recorded, later)).toEqual({ readinessEnv: operator });

    const unset = withRecordedReadinessEnv({}, {});
    expect(withRecordedReadinessEnv(unset, later)).toEqual({ readinessEnv: {} });
  });
});

describe('Cloudflare account subdomain lookup', () => {
  const cleanExit = { status: 0, stdout: '', stderr: '' };
  function lookup(
    overrides: Partial<Parameters<typeof readCloudflareWorkersDevSubdomain>[0]> = {},
  ) {
    return readCloudflareWorkersDevSubdomain({
      configPath: 'dist/wrangler.json',
      complianceRegion: 'public',
      runWrangler: async () => ({ ...cleanExit, data: { subdomain: 'team' } }),
      verifyUploader: () => true,
      ...overrides,
    });
  }

  it('reads and normalizes the subdomain through the pinned authenticated transport', async () => {
    const runWrangler = vi.fn(async () => ({ ...cleanExit, data: { subdomain: 'My-Team' } }));
    await expect(lookup({ runWrangler })).resolves.toEqual({ ok: true, subdomain: 'my-team' });
    expect(runWrangler).toHaveBeenCalledExactlyOnceWith(
      { type: 'workers.subdomain.get', configPath: 'dist/wrangler.json' },
      { capture: true },
    );
  });

  it('adds the FedRAMP High suffix to the account subdomain, as Wrangler does', async () => {
    await expect(lookup({ complianceRegion: 'fedramp_high' })).resolves.toEqual({
      ok: true,
      subdomain: 'team.fed',
    });
  });

  it('reports an uploader change without calling the transport', async () => {
    const runWrangler = vi.fn();
    await expect(lookup({ runWrangler, verifyUploader: () => false })).resolves.toEqual({
      ok: false,
      reason: 'uploader-changed',
    });
    expect(runWrangler).not.toHaveBeenCalled();
  });

  it.each([
    { ...cleanExit, status: 1, data: { subdomain: 'team' } },
    { ...cleanExit, signal: 'SIGTERM' as const, data: { subdomain: 'team' } },
    { ...cleanExit, error: 'spawn failed', data: { subdomain: 'team' } },
    cleanExit,
    { ...cleanExit, data: null },
    { ...cleanExit, data: { subdomain: '' } },
    { ...cleanExit, data: { subdomain: 42 } },
    { ...cleanExit, data: { subdomain: 'not a subdomain' } },
  ])('rejects an unsuccessful or invalid transport result: %j', async (result) => {
    await expect(lookup({ runWrangler: async () => result })).resolves.toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });

  it('reports a thrown transport failure as unavailable', async () => {
    await expect(
      lookup({
        runWrangler: async () => {
          throw new Error('fetch failed');
        },
      }),
    ).resolves.toEqual({ ok: false, reason: 'unavailable' });
  });
});
