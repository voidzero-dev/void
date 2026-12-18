import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearCredentialStorageState,
  setKeyProviderFactoryForTesting,
} from '@cloudflare/workers-auth';
import { createCfAuth, createCfProfileStore } from '@cloudflare/workers-auth/cf';
import type { CloudflareAuth } from '@cloudflare/workers-auth/cf';
import { afterEach, beforeEach, onTestFinished, vi } from 'vite-plus/test';

const logger = { debug() {}, info() {}, log() {}, warn() {}, error() {} };
const authContext = {
  logger,
  userAgent: 'void-test',
  prompt: async (): Promise<never> => {
    throw new Error('Unexpected prompt');
  },
  select: async (): Promise<never> => {
    throw new Error('Unexpected prompt');
  },
  isNoDefaultValueProvidedError: () => false,
};

/** The cf auth layer for `profile`, reading the temporary home set up below. */
export function cfProfileAuth(profile = 'default'): CloudflareAuth {
  const auth = createCfAuth(authContext);
  auth.setProfile(profile);
  return auth;
}

/** Save an OAuth sign-in to a cf profile, as `cf auth login` or `cf auth create` would. */
export function saveCfSession(
  profile: string,
  session: { token: string; refreshToken?: string; expiresAt?: Date; scopes?: Array<string> },
): void {
  cfProfileAuth(profile).writeAuthCredentials({
    oauth_token: session.token,
    refresh_token: session.refreshToken ?? `${session.token}-refresh`,
    expiration_time: (session.expiresAt ?? new Date(Date.now() + 3_600_000)).toISOString(),
    scopes: session.scopes ?? ['account:read', 'user:read', 'workers:write'],
  });
}

export function bindCfProfile(profile: string, directory: string): void {
  createCfProfileStore({ logger }).bindings.activate(profile, directory);
}

/**
 * Give each test an empty cf config home, a project folder and an in-memory keyring, with no
 * Cloudflare credentials in the environment. Keys never reach the real system keychain.
 * `keychainReads` counts the key lookups, each of which spawns `security` on macOS.
 */
export function isolateCloudflareSessionHome(): {
  home: string;
  project: string;
  keychainReads: number;
} {
  const paths = { home: '', project: '', keychainReads: 0 };
  beforeEach(async () => {
    paths.home = await mkdtemp(join(tmpdir(), 'void-cf-home-'));
    paths.project = await realpath(await mkdtemp(join(tmpdir(), 'void-cf-project-')));
    for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA']) {
      vi.stubEnv(key, paths.home);
    }
    for (const key of [
      'CLOUDFLARE_API_TOKEN',
      'CF_API_TOKEN',
      'CLOUDFLARE_API_KEY',
      'CF_API_KEY',
      'CLOUDFLARE_EMAIL',
      'CF_EMAIL',
      'CLOUDFLARE_ACCOUNT_ID',
      'CF_ACCOUNT_ID',
      'CLOUDFLARE_AUTH_PROFILE',
      'CLOUDFLARE_COMPLIANCE_REGION',
      'CLOUDFLARE_API_BASE_URL',
      'CF_API_BASE_URL',
    ]) {
      vi.stubEnv(key, undefined);
    }
    // Void defaults this to true; stubbing it lets each test start without it.
    vi.stubEnv('CLOUDFLARE_AUTH_USE_KEYRING', undefined);
    clearCredentialStorageState();
    paths.keychainReads = 0;
    const keys = new Map<string, Uint8Array>();
    setKeyProviderFactoryForTesting((service, profile) => {
      const name = `${service}:${profile}`;
      return {
        getKey: () => {
          paths.keychainReads += 1;
          return keys.get(name);
        },
        setKey: (key) => {
          keys.set(name, key);
        },
        deleteKey: () => {
          keys.delete(name);
        },
        describe: () => 'synthetic key provider',
      };
    });
  });
  afterEach(async () => {
    setKeyProviderFactoryForTesting(undefined);
    clearCredentialStorageState();
    vi.unstubAllEnvs();
    await rm(paths.home, { recursive: true, force: true });
    await rm(paths.project, { recursive: true, force: true });
  });
  return paths;
}

export type CloudflareTestIdentity = {
  email?: string;
  accounts: Array<{ id: string; name: string }>;
  /** API tokens report a status; OAuth bearers and keys don't. */
  tokenStatus?: 'active' | 'disabled' | 'expired';
};

export type CloudflareTestRequest = {
  method: string;
  path: string;
  headers: Record<string, string | Array<string> | undefined>;
  body: string;
};

/**
 * A local stand-in for Cloudflare's API and OAuth endpoints, with identities keyed by bearer
 * token or Global API Key. Points Void and the cf auth library at it through their environment
 * variables. Identities are synthetic.
 */
export type CloudflareStandIn = {
  origin: string;
  requests: Array<CloudflareTestRequest>;
  /** API requests, without the OAuth endpoints. */
  apiRequests: () => Array<CloudflareTestRequest>;
};

export async function startCloudflareStandIn(
  identities: Record<string, CloudflareTestIdentity>,
  oauth: { refreshedToken?: string } = {},
): Promise<CloudflareStandIn> {
  const requests: Array<CloudflareTestRequest> = [];
  const json = (status: number, body: unknown) =>
    [status, JSON.stringify(body)] as const satisfies readonly [number, string];
  const envelope = (result: unknown) => json(200, { success: true, errors: [], result });
  const refused = (code: number, message: string) =>
    json(403, { success: false, errors: [{ code, message }], result: null });
  const route = (request: CloudflareTestRequest): readonly [number, string] => {
    if (request.path === '/oauth2/token') {
      const grant = new URLSearchParams(request.body);
      return grant.get('grant_type') === 'refresh_token' && oauth.refreshedToken
        ? json(200, {
            access_token: oauth.refreshedToken,
            expires_in: 3600,
            refresh_token: `${oauth.refreshedToken}-refresh`,
            scope: 'account:read user:read workers:write',
          })
        : json(400, { error: 'invalid_grant' });
    }
    if (request.path === '/oauth2/revoke') {
      return [200, ''];
    }
    const authorization = String(request.headers.authorization ?? '');
    const credential = authorization.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length)
      : String(request.headers['x-auth-key'] ?? '');
    const identity = identities[credential];
    if (!identity) {
      return json(401, {
        success: false,
        errors: [{ code: 10_000, message: 'Authentication error' }],
        result: null,
      });
    }
    const path = request.path.replace(/^\/client\/v4/, '').split('?')[0];
    if (path === '/user/tokens/verify') {
      return identity.tokenStatus
        ? envelope({ id: 'token-id', status: identity.tokenStatus })
        : refused(1000, 'Invalid API Token');
    }
    if (path === '/user') {
      return identity.email ? envelope({ email: identity.email }) : refused(9109, 'Unauthorized');
    }
    if (path === '/accounts') {
      return json(200, {
        success: true,
        errors: [],
        result: identity.accounts,
        result_info: { page: 1, per_page: 50, total_pages: 1 },
      });
    }
    if (path !== undefined && /^\/accounts\/[^/]+\/workers\/scripts$/.test(path)) {
      return envelope([]);
    }
    if (path === '/memberships') {
      // Account-scoped API tokens can't read memberships; cf then uses the account list.
      return identity.tokenStatus
        ? refused(9106, 'Missing X-Auth-Key, X-Auth-Email or Authorization headers')
        : json(200, {
            success: true,
            errors: [],
            result: identity.accounts.map((account) => ({ account: { id: account.id } })),
            result_info: { page: 1, per_page: 50, total_pages: 1 },
          });
    }
    return json(404, { success: false, errors: [{ code: 7003, message: 'No route' }] });
  };
  const server = createServer((incoming, response) => {
    let body = '';
    incoming.on('data', (chunk: Buffer) => (body += chunk.toString()));
    incoming.on('end', () => {
      const request = {
        method: incoming.method ?? 'GET',
        path: incoming.url ?? '/',
        headers: incoming.headers,
        body,
      };
      requests.push(request);
      const [status, payload] = route(request);
      response.writeHead(status, { 'content-type': 'application/json' }).end(payload);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubEnv('CLOUDFLARE_API_BASE_URL', `${origin}/client/v4`);
  vi.stubEnv('WRANGLER_TOKEN_URL', `${origin}/oauth2/token`);
  vi.stubEnv('WRANGLER_REVOKE_URL', `${origin}/oauth2/revoke`);
  // The token exchange first probes the auth domain for Cloudflare Access; refuse it at once.
  vi.stubEnv('WRANGLER_AUTH_DOMAIN', '127.0.0.1:9');
  onTestFinished(() => {
    server.close();
  });
  return {
    origin,
    requests,
    apiRequests: () => requests.filter((request) => request.path.startsWith('/client/v4')),
  };
}
