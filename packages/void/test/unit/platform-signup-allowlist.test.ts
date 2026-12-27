import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createPlatformDeploymentManifest,
  createPlatformInstallationManifest,
  recordInstallationResource,
} from '@void/platform';
import type { PlatformSignupAllowlistEntry } from '@void/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { log } from '../../src/cli/output.ts';
import { parsePlatformArgs } from '../../src/cli/platform-argv.ts';
import { runPlatformCommand } from '../../src/cli/platform-cmd.ts';
import { convertSignupAllowlistUsernames } from '../../src/cli/platform-install-provisioning.ts';
import {
  getActivePlatformConnection,
  savePlatformConnection,
  writeInstallationManifest,
} from '../../src/cli/platform-registry.ts';

vi.mock('../../src/cli/platform-auth.ts', () => ({
  platformOperatorCredentialLabel: () => ({ source: 'environment' }),
  resolvePlatformCloudflareCredential: async () => ({
    source: 'environment',
    token: 'cloudflare-token',
  }),
}));

const ACCOUNT_ID = 'account';
const ROUTING_KV = 'routing';
const ALLOWLIST_KEY = `${ROUTING_KV}/signup:allowlist`;
// GitHub accounts the fake API knows. Any other username is a 404, like a deleted account.
const GITHUB_IDS = new Map([
  ['octocat', 583_231],
  ['hubot', 480_938],
]);

let kv: Map<string, string>;
let directory: string;

/** A fake of the GitHub users API and Cloudflare's KV value API, the two services the code calls. */
async function fakeServices(input: string | URL | Request, init?: RequestInit) {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === 'api.github.com') {
    const login = decodeURIComponent(url.pathname.replace('/users/', '')).toLowerCase();
    const id = GITHUB_IDS.get(login);
    return id === undefined
      ? Response.json({ message: 'Not Found' }, { status: 404 })
      : Response.json({ id, login });
  }
  const value = /\/storage\/kv\/namespaces\/([^/]+)\/values\/(.+)$/.exec(url.pathname);
  if (value) {
    const key = `${decodeURIComponent(value[1])}/${decodeURIComponent(value[2])}`;
    if (init?.method === 'PUT') {
      kv.set(key, String(init.body));
      return Response.json({ success: true, errors: [], messages: [], result: null });
    }
    const saved = kv.get(key);
    return saved === undefined ? new Response('', { status: 404 }) : new Response(saved);
  }
  if (url.pathname === '/.well-known/void-platform') {
    return new Response('unavailable', { status: 503 });
  }
  throw new Error(`Unexpected request ${init?.method ?? 'GET'} ${url.href}`);
}

function kvClient() {
  return {
    getKvValue: async (_account: string, namespace: string, key: string) =>
      kv.get(`${namespace}/${key}`) ?? null,
    putKvValue: async (_account: string, namespace: string, key: string, value: string) => {
      kv.set(`${namespace}/${key}`, value);
    },
  };
}

function savedAllowlist(): Array<PlatformSignupAllowlistEntry> {
  return JSON.parse(kv.get(ALLOWLIST_KEY) ?? '[]') as Array<PlatformSignupAllowlistEntry>;
}

beforeEach(async () => {
  kv = new Map();
  directory = await mkdtemp(join(tmpdir(), 'void-signup-allowlist-'));
  vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', directory);
  vi.stubGlobal('fetch', vi.fn(fakeServices));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await rm(directory, { force: true, recursive: true });
});

describe('signup allowlist conversion at upgrade', () => {
  it('grants the GitHub account behind each username and keeps usernames GitHub cannot resolve', async () => {
    kv.set(
      ALLOWLIST_KEY,
      JSON.stringify([
        { type: 'github', pattern: 'OctoCat', note: 'Design team' },
        { type: 'github', pattern: 'hubot' },
        { type: 'github', pattern: 'deleted-user' },
        { type: 'email', pattern: '*@example.com' },
      ]),
    );

    await expect(
      convertSignupAllowlistUsernames(kvClient(), ACCOUNT_ID, ROUTING_KV),
    ).resolves.toEqual({ converted: 2, unresolved: ['deleted-user'] });

    expect(savedAllowlist()).toEqual([
      { type: 'identity', connectionId: 'github', subject: '583231', note: 'Design team' },
      { type: 'identity', connectionId: 'github', subject: '480938', note: 'GitHub @hubot' },
      { type: 'github', pattern: 'deleted-user' },
      { type: 'email', pattern: '*@example.com' },
    ]);
  });

  it('defers conversion if an admin edits the allowlist during a GitHub lookup', async () => {
    const username = { type: 'github', pattern: 'octocat' };
    const email = { type: 'email', pattern: 'teammate@example.com' };
    kv.set(ALLOWLIST_KEY, JSON.stringify([username, { type: 'github', pattern: 'hubot' }]));
    vi.mocked(fetch).mockImplementationOnce(async (input, init) => {
      // The admin adds an email and removes hubot before the first lookup finishes.
      kv.set(ALLOWLIST_KEY, JSON.stringify([username, email]));
      return fakeServices(input, init);
    });

    const client = kvClient();
    const put = vi.spyOn(client, 'putKvValue');
    await expect(convertSignupAllowlistUsernames(client, ACCOUNT_ID, ROUTING_KV)).resolves.toEqual({
      converted: 0,
      unresolved: ['octocat'],
    });
    expect(put).not.toHaveBeenCalled();
    expect(savedAllowlist()).toEqual([username, email]);

    await convertSignupAllowlistUsernames(client, ACCOUNT_ID, ROUTING_KV);
    expect(savedAllowlist()).toEqual([
      { type: 'identity', connectionId: 'github', subject: '583231', note: 'GitHub @octocat' },
      email,
    ]);
  });

  it('does not grant an account twice and leaves an allowlist without usernames untouched', async () => {
    kv.set(
      ALLOWLIST_KEY,
      JSON.stringify([
        { type: 'identity', connectionId: 'github', subject: '583231' },
        { type: 'github', pattern: 'octocat' },
      ]),
    );
    await convertSignupAllowlistUsernames(kvClient(), ACCOUNT_ID, ROUTING_KV);
    expect(savedAllowlist()).toEqual([
      { type: 'identity', connectionId: 'github', subject: '583231' },
    ]);

    const put = vi.fn();
    await expect(
      convertSignupAllowlistUsernames({ ...kvClient(), putKvValue: put }, ACCOUNT_ID, ROUTING_KV),
    ).resolves.toEqual({ converted: 0, unresolved: [] });
    expect(put).not.toHaveBeenCalled();
  });
});

describe('void platform status --check', () => {
  function saveInstallation() {
    const manifest = createPlatformInstallationManifest({
      account: { id: ACCOUNT_ID, name: 'Account' },
      createdAt: '2026-12-01T00:00:00.000Z',
      deployment: createPlatformDeploymentManifest({
        application: { baseDomain: 'apps.example.com', zoneName: 'example.com' },
        displayName: 'Example',
        installationSlug: 'example',
      }),
      id: 'example-a1b2c3d4',
      ownershipNonce: '0123456789abcdef0123456789abcdef',
      platformVersion: '1.0.0',
    });
    writeInstallationManifest(
      recordInstallationResource(
        { ...manifest, status: 'installed' },
        {
          key: 'routing-kv',
          id: ROUTING_KV,
          kind: 'kv-namespace',
          name: manifest.deployment.resources.routingKv,
          configHash: 'hash',
          ownership: 'created',
          state: 'ready',
        },
        manifest.updatedAt,
      ),
    );
    return manifest;
  }

  it('warns about signup grants that still name GitHub usernames and how to fix them', async () => {
    const manifest = saveInstallation();
    const connection = savePlatformConnection({
      kind: 'installed',
      accountId: ACCOUNT_ID,
      apiUrl: 'https://api.example.com',
      applicationDomain: 'apps.example.com',
      proxyUrl: 'https://proxy.example.com',
      displayName: 'Example',
      installationId: manifest.id,
    });
    const other = savePlatformConnection({
      ...connection,
      apiUrl: 'https://other.example.com',
      displayName: 'Other',
      installationId: 'other-a1b2c3d4',
    });
    kv.set(
      ALLOWLIST_KEY,
      JSON.stringify([
        { type: 'identity', connectionId: 'github', subject: '583231' },
        { type: 'github', pattern: 'deleted-user' },
      ]),
    );
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});

    await expect(
      runPlatformCommand('.', parsePlatformArgs(['status', connection.apiUrl, '--check'])),
    ).rejects.toThrow('Discovery failed');

    expect(warn).toHaveBeenCalledOnce();
    const [message] = warn.mock.calls[0];
    expect(message).toContain('still grants GitHub usernames: deleted-user.');
    expect(message).toContain(`void platform upgrade ${manifest.id}`);
    expect(message).toContain(
      `void platform signup allow identity github <id> --connection ${connection.apiUrl}`,
    );
    expect(message).toContain(
      `void platform signup disallow github <login> --connection ${connection.apiUrl}`,
    );
    expect(getActivePlatformConnection()).toEqual(other);
  });

  it('reports a clean allowlist, and reads nothing from Cloudflare without --check', async () => {
    const manifest = saveInstallation();
    kv.set(
      ALLOWLIST_KEY,
      JSON.stringify([{ type: 'identity', connectionId: 'github', subject: '583231' }]),
    );
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(log, 'info').mockImplementation(() => {});

    await runPlatformCommand('.', parsePlatformArgs(['status', manifest.id, '--check']));
    expect(warn).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(
      'Signup allowlist: every GitHub grant names an account, not a username.',
    );

    vi.mocked(fetch).mockClear();
    await runPlatformCommand('.', parsePlatformArgs(['status', manifest.id]));
    expect(
      vi.mocked(fetch).mock.calls.some(([input]) => String(input).includes('/storage/kv/')),
    ).toBe(false);
  });
});
