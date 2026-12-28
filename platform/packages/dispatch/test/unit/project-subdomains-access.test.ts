import { ACCESS_ASSERTION_PLACEHOLDER, VoidHeader } from '@void/edge';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { ProjectAccessVerifier, projectAccessVerifier } from '../../src/access.ts';
import type { Env } from '../../src/env.ts';
import app from '../../src/index.ts';

const teamDomain = 'https://company.cloudflareaccess.com';
const ROUTER_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
/** As the API publishes it: the shared application, and each project's own for its names. */
const protection = (project: string, names = true) => ({
  teamDomain,
  audiences: [
    { hostname: '*.void.app', audience: 'shared-audience' },
    ...(names ? [{ hostname: `*.${project}.void.app`, audience: `${project}-audience` }] : []),
  ],
});
const route = (project: string, extra: object = {}) => ({
  workerName: `worker-${project}`,
  projectId: `project-${project}`,
  version: 'release',
  subdomains: true,
  callsApps: true,
  zeroTrust: protection(project),
  ...extra,
});
const OWN = 'example-previews.dev';
const owned = route('owned', {
  subdomains: undefined,
  projectDomain: { hostname: OWN, subdomains: true, redirectsOldSubdomains: true },
  zeroTrust: {
    teamDomain,
    audiences: [
      ...protection('owned').audiences,
      { hostname: OWN, audience: 'owned-audience' },
      { hostname: `*.${OWN}`, audience: 'owned-audience' },
    ],
  },
});
const moved = {
  redirectRules: [
    {
      source: '/*',
      host: 'moved.void.app',
      destination: 'https://example-app.dev/:splat',
      status: 307,
    },
  ],
};
const routes: Record<string, object> = {
  owned,
  [`domain:${OWN}`]: owned,
  moved: route('moved', moved),
  'domain:example-app.dev': route('moved', { ...moved, zeroTrust: undefined }),
  teams: route('teams'),
  other: route('other'),
  // The states of a change that stopped halfway.
  missing: route('missing', { zeroTrust: protection('missing', false) }),
  unsettled: route('unsettled', { zeroTrust: { teamDomain: '', audiences: [] } }),
  off: route('off', { subdomains: undefined }),
};

let jwk: Record<string, unknown>;
let sign: (audience: string) => Promise<string>;

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  jwk = { ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'subdomains', use: 'sig' };
  sign = (audience) =>
    new SignJWT({ type: 'app', email: 'alice@company.com', name: 'Alice' })
      .setSubject('alice-id')
      .setIssuer(teamDomain)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('10m')
      .setProtectedHeader({ alg: 'RS256', kid: 'subdomains' })
      .sign(privateKey);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function createInstallation() {
  vi.stubGlobal('caches', { default: { match: async () => undefined, put: async () => {} } });
  const received: Array<Request> = [];
  const env = {
    ROUTING: {
      get: async (key: string) =>
        key === '__void:person-grant-key:v1'
          ? 'a'.repeat(43)
          : key in routes
            ? JSON.stringify(routes[key])
            : null,
    },
    DISPATCH: {
      get: () => ({
        fetch: async (request: Request) => {
          received.push(request);
          return new Response('ok');
        },
      }),
    },
    ANALYTICS: { writeDataPoint() {} },
  } as unknown as Env;
  const verifier = new ProjectAccessVerifier(async () => Response.json({ keys: [jwk] }));
  vi.spyOn(projectAccessVerifier, 'verify').mockImplementation(verifier.verify.bind(verifier));
  const visit = (hostname: string, headers: HeadersInit = {}) =>
    app.fetch(new Request(`https://${hostname}/team`, { headers }), env, {
      waitUntil() {},
    } as unknown as ExecutionContext);
  return { received, visit };
}

describe('the names of a protected project', () => {
  it('get what the project gets on its own address', async () => {
    const { received, visit } = createInstallation();
    const headers = async (audience: string) => {
      const token = await sign(audience);
      return {
        'Cf-Access-Jwt-Assertion': token,
        'Cf-Access-Token': token,
        Cookie: `CF_Authorization=${token}; theme=dark`,
        'Void-Access-Email': 'mallory@company.com',
      };
    };

    await visit('teams.void.app', await headers('shared-audience'));
    await visit('red.teams.void.app', await headers('teams-audience'));

    const [own, name] = received.map((request) => Object.fromEntries(request.headers));
    expect(name).toMatchObject({
      'cf-access-jwt-assertion': ACCESS_ASSERTION_PLACEHOLDER,
      cookie: 'theme=dark',
      'void-access-email': 'alice@company.com',
      'void-access-project': 'project-teams',
      'void-access-audience': 'teams-audience',
    });
    expect(name).not.toHaveProperty('cf-access-token');
    // Only the audience and the signed grant for callApp() differ.
    const grant = VoidHeader.PersonAuth.name.toLowerCase();
    expect(Object.keys(name)).toEqual(Object.keys(own));
    expect({ ...name, 'void-access-audience': '', [grant]: '' }).toEqual({
      ...own,
      'void-access-audience': '',
      [grant]: '',
    });
  });

  it('pass a WebSocket on only with a sign-in', async () => {
    const { received, visit } = createInstallation();

    expect((await visit('red.teams.void.app', { Upgrade: 'websocket' })).status).toBe(403);
    expect(received).toEqual([]);

    await visit('red.teams.void.app', {
      Upgrade: 'websocket',
      'Cf-Access-Jwt-Assertion': await sign('teams-audience'),
    });
    expect(received[0].headers.get('upgrade')).toBe('websocket');
  });

  it.each([
    ['no token', 'red.teams.void.app', null],
    ["another project's names", 'red.teams.void.app', 'other-audience'],
    ["the platform's shared application", 'red.teams.void.app', 'shared-audience'],
    ['a project whose application lacks the names', 'red.missing.void.app', 'missing-audience'],
    ['the same with the shared application', 'red.missing.void.app', 'shared-audience'],
    ['a project whose protection is not settled', 'red.unsettled.void.app', 'unsettled-audience'],
  ])('refuse %s with the 403 page and its policy', async (_name, hostname, audience) => {
    const { received, visit } = createInstallation();

    const response = await visit(
      hostname,
      audience ? { 'Cf-Access-Jwt-Assertion': await sign(audience) } : {},
    );

    expect(response.status).toBe(403);
    expect(response.headers.get('Content-Security-Policy')).toBe(ROUTER_POLICY);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(received).toEqual([]);
  });

  it("don't open the project's own address, or another project's, with their token", async () => {
    const { received, visit } = createInstallation();
    const headers = { 'Cf-Access-Jwt-Assertion': await sign('teams-audience') };

    expect((await visit('teams.void.app', headers)).status).toBe(403);
    expect((await visit('other.void.app', headers)).status).toBe(403);
    expect((await visit('red.other.void.app', headers)).status).toBe(403);
    expect(received).toEqual([]);
  });

  it('answer 404 without the setting, whoever asks', async () => {
    const { visit } = createInstallation();

    const response = await visit('red.off.void.app', {
      'Cf-Access-Jwt-Assertion': await sign('off-audience'),
    });

    expect(response.status).toBe(404);
  });
});

describe('a protected project with a project domain', () => {
  it('checks the sign-in on the domain and on its names', async () => {
    const { received, visit } = createInstallation();
    const token = { 'Cf-Access-Jwt-Assertion': await sign('owned-audience') };

    for (const hostname of [OWN, `x7k2.${OWN}`]) {
      expect((await visit(hostname)).status).toBe(403);
      expect((await visit(hostname, token)).status).toBe(200);
    }
    expect(received.map((request) => request.headers.get('Void-Access-Email'))).toEqual([
      'alice@company.com',
      'alice@company.com',
    ]);
  });

  it('redirects an old subdomain only after the sign-in there', async () => {
    const { received, visit } = createInstallation();
    const signedOut = await visit('x7k2.owned.void.app');
    expect(signedOut.status).toBe(403);
    expect(signedOut.headers.get('Location')).toBeNull();

    const response = await visit('x7k2.owned.void.app', {
      'Cf-Access-Jwt-Assertion': await sign('owned-audience'),
    });

    expect(response.status).toBe(307);
    expect(response.headers.get('Location')).toBe(`https://x7k2.${OWN}/team`);
    expect(received).toEqual([]);
  });
});

describe('a redirect from the platform address of a project', () => {
  it('comes after the sign-in of a protected project', async () => {
    const { received, visit } = createInstallation();
    expect((await visit('moved.void.app')).status).toBe(403);

    const response = await visit('moved.void.app', {
      'Cf-Access-Jwt-Assertion': await sign('shared-audience'),
    });

    expect(response.status).toBe(307);
    expect(response.headers.get('Location')).toBe('https://example-app.dev/team');
    expect(received).toEqual([]);
  });

  it('leaves the address it leads to with the app', async () => {
    const { received, visit } = createInstallation();

    expect((await visit('example-app.dev')).status).toBe(200);
    expect(received).toHaveLength(1);
  });
});
