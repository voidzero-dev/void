import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { savePlatformConnection } from '../../src/cli/platform-registry.ts';
import { runProjectTokenCommand } from '../../src/cli/project-token.ts';
import { withPlatformDiscovery } from '../helpers/platform-discovery.ts';

const roots: Array<string> = [];

afterEach(() => {
  delete process.env.VOID_PLATFORM_REGISTRY_DIR;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.VOID_TOKEN;
  delete process.env.VOID_API_URL;
  delete process.env.VOID_ACCESS_ORIGIN;
  delete process.env.CF_ACCESS_CLIENT_ID;
  delete process.env.CF_ACCESS_CLIENT_SECRET;
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function projectRoot() {
  const root = mkdtempSync(join(tmpdir(), 'void-project-token-'));
  roots.push(root);
  process.env.VOID_PLATFORM_REGISTRY_DIR = join(root, 'registry');
  savePlatformConnection({
    accountId: null,
    apiUrl: 'https://api.example.test',
    applicationDomain: 'apps.example.test',
    displayName: 'Test platform',
    installationId: null,
    kind: 'connected',
    proxyUrl: 'https://proxy.example.test',
  });
  mkdirSync(join(root, '.void'));
  writeFileSync(
    join(root, '.void/project.json'),
    JSON.stringify({
      platform: 'void',
      platformUrl: 'https://api.example.test',
      projectId: 'project-1',
      slug: 'app',
    }),
  );
  return root;
}

describe('project token command', () => {
  it('creates a project credential with human auth and origin-scoped Access proof', async () => {
    const root = projectRoot();
    process.env.VOID_TOKEN = 'human-token';
    process.env.VOID_API_URL = 'https://api.example.test';
    process.env.VOID_ACCESS_ORIGIN = 'https://api.example.test';
    process.env.CF_ACCESS_CLIENT_ID = 'access-id';
    process.env.CF_ACCESS_CLIENT_SECRET = 'access-secret';
    const request = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json(
        {
          id: 'credential-1',
          name: 'ci',
          createdAt: '2026-09-18T00:00:00.000Z',
          expiresAt: '2026-10-18T00:00:00.000Z',
          revokedAt: null,
          token: 'deploy-token',
        },
        { status: 201 },
      ),
    );
    vi.stubGlobal('fetch', withPlatformDiscovery(request));
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runProjectTokenCommand(root, {
      subcommand: 'token',
      action: 'create',
      credentialId: '',
      projectSlug: '',
      name: 'ci',
      expiresInDays: 30,
      scopes: [],
      json: true,
    });
    const [url, init] = request.mock.calls[0];
    expect(url).toBe('https://api.example.test/projects/project-1/tokens');
    expect(init).toBeDefined();
    expect(init!).toMatchObject({ method: 'POST', redirect: 'manual' });
    const headers = init!.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer human-token');
    expect(headers['CF-Access-Client-Id']).toBe('access-id');
    expect(headers['CF-Access-Client-Secret']).toBe('access-secret');
    expect(output).toHaveBeenCalledWith(
      JSON.stringify({
        id: 'credential-1',
        name: 'ci',
        createdAt: '2026-09-18T00:00:00.000Z',
        expiresAt: '2026-10-18T00:00:00.000Z',
        revokedAt: null,
        token: 'deploy-token',
        apiUrl: 'https://api.example.test',
      }),
    );
  });

  it('asks for the secrets scope and shows it in the token list', async () => {
    const root = projectRoot();
    process.env.VOID_TOKEN = 'human-token';
    process.env.VOID_API_URL = 'https://api.example.test';
    const credential = {
      id: 'credential-2',
      name: 'secrets-sync',
      scopes: ['secrets'],
      createdAt: '2026-09-18T00:00:00.000Z',
      expiresAt: '2999-10-18T00:00:00.000Z',
      revokedAt: null,
    };
    const request = vi.fn(async (_input: string | URL | Request, init?: RequestInit) =>
      init?.method === 'POST'
        ? Response.json({ ...credential, token: 'deploy-token' }, { status: 201 })
        : Response.json([credential]),
    );
    vi.stubGlobal('fetch', withPlatformDiscovery(request));
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    const args = {
      subcommand: 'token',
      credentialId: '',
      projectSlug: '',
      name: 'secrets-sync',
      scopes: ['secrets'],
      json: false,
    } as const;

    await runProjectTokenCommand(root, { ...args, action: 'create' });
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({
      name: 'secrets-sync',
      scopes: ['secrets'],
    });

    await runProjectTokenCommand(root, { ...args, action: 'list', scopes: [] });
    const lines = output.mock.calls.map(([line]) => String(line));
    expect(
      lines.some((line) =>
        /credential-2 +active +2999-10-18 +deploy, secrets +secrets-sync/.test(line),
      ),
    ).toBe(true);
  });

  it('revokes and fails when the platform ignores the secrets scope', async () => {
    const root = projectRoot();
    process.env.VOID_TOKEN = 'human-token';
    process.env.VOID_API_URL = 'https://api.example.test';
    const request = vi.fn(async (_input: string | URL | Request, init?: RequestInit) =>
      init?.method === 'POST'
        ? Response.json(
            {
              id: 'credential-3',
              name: 'CI deploy',
              createdAt: '2026-09-18T00:00:00.000Z',
              expiresAt: '2026-10-18T00:00:00.000Z',
              revokedAt: null,
              token: 'deploy-only-token',
            },
            { status: 201 },
          )
        : Response.json({ ok: true, id: 'credential-3' }),
    );
    vi.stubGlobal('fetch', withPlatformDiscovery(request));
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(
      runProjectTokenCommand(root, {
        subcommand: 'token',
        action: 'create',
        credentialId: '',
        projectSlug: '',
        name: '',
        scopes: ['secrets'],
        json: true,
      }),
    ).rejects.toThrow('cannot issue tokens with --allow secrets');
    expect(request.mock.calls.map(([url, init]) => [init?.method, String(url)])).toEqual([
      ['POST', 'https://api.example.test/projects/project-1/tokens'],
      ['DELETE', 'https://api.example.test/projects/project-1/tokens/credential-3'],
    ]);
    expect(JSON.stringify(output.mock.calls)).not.toContain('deploy-only-token');
  });

  it('names the credential to revoke when revoking the ignored-scope token fails', async () => {
    const root = projectRoot();
    process.env.VOID_TOKEN = 'human-token';
    process.env.VOID_API_URL = 'https://api.example.test';
    const request = vi.fn(async (_input: string | URL | Request, init?: RequestInit) =>
      init?.method === 'POST'
        ? Response.json(
            {
              id: 'credential-4',
              name: 'CI deploy',
              createdAt: '2026-09-18T00:00:00.000Z',
              expiresAt: '2026-10-18T00:00:00.000Z',
              revokedAt: null,
              token: 'deploy-only-token',
            },
            { status: 201 },
          )
        : Response.json({ error: 'unavailable' }, { status: 503 }),
    );
    vi.stubGlobal('fetch', withPlatformDiscovery(request));
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const failure = runProjectTokenCommand(root, {
      subcommand: 'token',
      action: 'create',
      credentialId: '',
      projectSlug: '',
      name: '',
      scopes: ['secrets'],
      json: true,
    });
    await expect(failure).rejects.toThrow(
      'which could not be revoked: run `void project token revoke credential-4`.',
    );
    await expect(failure).rejects.not.toThrow('deploy-only-token');
  });
});
