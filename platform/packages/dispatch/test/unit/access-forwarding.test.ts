import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { JWTPayload } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { ProjectAccessVerifier, projectAccessVerifier } from '../../src/access.ts';
import type { Env } from '../../src/env.ts';
import app from '../../src/index.ts';

const teamDomain = 'https://company.cloudflareaccess.com';
// Every protected project's slug host shares the installation's wildcard Access application.
const protection = {
  teamDomain,
  audiences: [{ hostname: '*.void.app', audience: 'wildcard-audience' }],
};
let jwk: Record<string, unknown>;
let sign: (claims?: JWTPayload) => Promise<string>;
let token: string;

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  jwk = { ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'access-forwarding', use: 'sig' };
  sign = (claims = {}) =>
    new SignJWT({ type: 'app', email: 'alice@company.com', name: 'Alice Émile', ...claims })
      .setSubject('alice-id')
      .setIssuer(teamDomain)
      .setAudience('wildcard-audience')
      .setIssuedAt()
      .setExpirationTime('10m')
      .setProtectedHeader({ alg: 'RS256', kid: 'access-forwarding' })
      .sign(privateKey);
  token = await sign();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Two projects on one installation. Each tenant Worker records the requests dispatch sends it. */
function createInstallation(options: { protectedProjects: boolean }) {
  vi.stubGlobal('caches', { default: { match: async () => undefined, put: async () => {} } });
  const received: Record<'a' | 'b', Array<Request>> = { a: [], b: [] };
  const routes = {
    a: { workerName: 'worker-a', projectId: 'project-a', version: 'deployment-a' },
    b: { workerName: 'worker-b', projectId: 'project-b', version: 'deployment-b' },
  };
  const env = {
    ROUTING: {
      get: async (key: string) => {
        const route = routes[key as 'a' | 'b'];
        return route
          ? JSON.stringify({
              ...route,
              ...(options.protectedProjects ? { zeroTrust: protection } : {}),
            })
          : null;
      },
    },
    DISPATCH: {
      get: (workerName: string) => ({
        fetch: async (request: Request) => {
          received[workerName === 'worker-a' ? 'a' : 'b'].push(request);
          return new Response('ok');
        },
      }),
    },
    ANALYTICS: { writeDataPoint() {} },
  } as unknown as Env;
  const verifier = new ProjectAccessVerifier(async () => Response.json({ keys: [jwk] }));
  vi.spyOn(projectAccessVerifier, 'verify').mockImplementation(verifier.verify.bind(verifier));
  const send = (project: 'a' | 'b', headers: HeadersInit) =>
    app.fetch(new Request(`https://${project}.void.app/dashboard`, { headers }), env, {
      waitUntil() {},
    } as unknown as ExecutionContext);
  return { received, send };
}

function identityHeaders(request: Request): Record<string, string> {
  return Object.fromEntries(
    [...request.headers].filter(([name]) => name.startsWith('void-access-')),
  );
}

const ALICE = {
  'void-access-audience': 'wildcard-audience',
  'void-access-email': 'alice@company.com',
  'void-access-sub': 'alice-id',
  'void-access-name': encodeURIComponent('Alice Émile'),
};

describe('dispatch passes the verified Access identity to the project', () => {
  it('sets the identity and the project it was verified for', async () => {
    const { received, send } = createInstallation({ protectedProjects: true });

    const response = await send('a', {
      'Cf-Access-Jwt-Assertion': token,
      Cookie: `theme=dark; CF_Authorization=${token}`,
    });

    expect(response.status).toBe(200);
    expect(identityHeaders(received.a[0])).toEqual({
      ...ALICE,
      'void-access-project': 'project-a',
    });
  });

  it('names the project whose hostname was verified', async () => {
    const { received, send } = createInstallation({ protectedProjects: true });

    await send('b', { 'Cf-Access-Jwt-Assertion': token });

    expect(received.b[0].headers.get('Void-Access-Project')).toBe('project-b');
  });

  it('sets the identity for a cloudflared client that sends its token in Cf-Access-Token', async () => {
    const { received, send } = createInstallation({ protectedProjects: true });

    // Access accepts the CLI token and forwards the request with its assertion, without cookies.
    await send('a', { 'Cf-Access-Token': token, 'Cf-Access-Jwt-Assertion': token });

    expect(identityHeaders(received.a[0])).toEqual({
      ...ALICE,
      'void-access-project': 'project-a',
    });
  });

  it('omits the name when the verified token carries none', async () => {
    const { received, send } = createInstallation({ protectedProjects: true });

    await send('a', { 'Cf-Access-Jwt-Assertion': await sign({ name: undefined }) });

    expect(received.a[0].headers.has('Void-Access-Name')).toBe(false);
    expect(received.a[0].headers.get('Void-Access-Email')).toBe('alice@company.com');
  });

  it('replaces identity headers a client sent to a protected project', async () => {
    const { received, send } = createInstallation({ protectedProjects: true });

    await send('a', {
      'Cf-Access-Jwt-Assertion': token,
      'Void-Access-Email': 'mallory@company.com',
      'Void-Access-Name': 'Mallory',
      'Void-Access-Project': 'project-b',
      'Void-Access-Role': 'admin',
    });

    expect(identityHeaders(received.a[0])).toEqual({
      ...ALICE,
      'void-access-project': 'project-a',
    });
  });

  it('deletes every identity header a client sent to an unprotected project', async () => {
    const { received, send } = createInstallation({ protectedProjects: false });

    await send('a', {
      'Void-Access-Email': 'mallory@company.com',
      'Void-Access-Sub': 'mallory-id',
      'Void-Access-Name': 'Mallory',
      'Void-Access-Project': 'project-a',
    });

    expect(received.a).toHaveLength(1);
    expect(identityHeaders(received.a[0])).toEqual({});
  });

  it('sends nothing to the project when the token does not verify', async () => {
    const { received, send } = createInstallation({ protectedProjects: true });

    const response = await send('a', {
      'Cf-Access-Jwt-Assertion': 'not-a-token',
      'Void-Access-Email': 'mallory@company.com',
    });

    expect(response.status).toBe(403);
    expect(received.a).toHaveLength(0);
  });
});
