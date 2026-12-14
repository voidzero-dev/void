import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';
import app from '../../src/index.ts';
import { domains } from '../../src/schema.ts';
import { operatorFetch } from './ai-logging-helpers.ts';
import {
  cfSuccess,
  clearTables,
  createOperatorToken,
  createTestProject,
  createTestUser,
  mockCfApi,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;
let operatorToken: string;
/** TXT records published at each name, as the resolver returns them. */
let txtRecords: Map<string, Array<string>>;
let dnsLookups: Array<string>;
let createdHostnames: Array<string>;

beforeAll(async () => {
  env = await setupEnv();
});

afterAll(async () => {
  await teardownEnv();
});

beforeEach(async () => {
  await clearTables(env.db);
  const admin = await createTestUser(env.db, 'domains-admin', 'github', undefined, 'free', 'admin');
  operatorToken = await createOperatorToken(env.db, admin);
  txtRecords = new Map();
  dnsLookups = [];
  createdHostnames = [];
  mockCfApi({
    createCustomHostname: async (_url, init) => {
      const { hostname } = JSON.parse(String(init?.body)) as { hostname: string };
      createdHostnames.push(hostname);
      return cfSuccess({
        id: `ch-${hostname}`,
        hostname,
        status: 'pending',
        ssl: { status: 'pending_validation', method: 'http', type: 'dv' },
      });
    },
  });
  const cloudflare = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== 'cloudflare-dns.com') {
      return cloudflare(input, init);
    }
    const name = url.searchParams.get('name') ?? '';
    dnsLookups.push(name);
    const answers = txtRecords.get(name) ?? [];
    return Response.json({
      Status: answers.length > 0 ? 0 : 3,
      Answer: answers.map((data) => ({ type: 16, data })),
    });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function addDomain(projectId: string, jwt: string, hostname: string) {
  return app.fetch(
    new Request(`http://localhost/projects/${projectId}/domains`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostname }),
    }),
    env,
  );
}

type Challenge = { verification: { type: 'txt'; name: string; value: string }; message: string };

describe('custom domains in verified zones', () => {
  it('needs nothing extra on an installation that has not set verified zones', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'wiki');

    expect((await addDomain(project.id, user.jwt, 'wiki.corp.example')).status).toBe(200);
    expect(createdHostnames).toEqual(['wiki.corp.example']);
    expect(dnsLookups).toEqual([]);
  });

  it('creates a hostname in a verified zone only after its TXT record is published', async () => {
    const zones = await operatorFetch(env, operatorToken, '/custom-domains/verified-zones', {
      zones: 'Corp.Example, corp.example other.example',
    });
    expect(await zones.json()).toMatchObject({
      target: { verifiedZones: ['corp.example', 'other.example'] },
    });
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'wiki');

    // The zone apex is covered too.
    for (const hostname of ['wiki.corp.example', 'corp.example']) {
      const refused = await addDomain(project.id, user.jwt, hostname);
      expect(refused.status, hostname).toBe(409);
      const { verification, message } = await refused.json<Challenge>();
      expect(verification).toMatchObject({ type: 'txt', name: `_void-challenge.${hostname}` });
      expect(message).toContain(verification.value);
    }
    expect(createdHostnames).toEqual([]);

    // Asking again keeps the same token, so a record published meanwhile still counts.
    const { verification } = await (
      await addDomain(project.id, user.jwt, 'wiki.corp.example')
    ).json<Challenge>();
    txtRecords.set(verification.name, [`"${verification.value}"`]);
    expect((await addDomain(project.id, user.jwt, 'wiki.corp.example')).status).toBe(200);
    expect(createdHostnames).toEqual(['wiki.corp.example']);

    // Hostnames outside the listed zones are not looked up.
    dnsLookups = [];
    expect((await addDomain(project.id, user.jwt, 'wiki.example.net')).status).toBe(200);
    expect(dnsLookups).toEqual([]);
  });

  it("does not accept another project's record", async () => {
    await operatorFetch(env, operatorToken, '/custom-domains/verified-zones', {
      zones: 'corp.example',
    });
    const user = await createTestUser(env.db);
    const first = await createTestProject(env.db, user.id, 'first-app');
    const second = await createTestProject(env.db, user.id, 'second-app');
    const { verification } = await (
      await addDomain(first.id, user.jwt, 'app.corp.example')
    ).json<Challenge>();
    txtRecords.set(verification.name, [`"${verification.value}"`]);

    const refused = await addDomain(second.id, user.jwt, 'app.corp.example');
    expect(refused.status).toBe(409);
    expect((await refused.json<Challenge>()).verification.value).not.toBe(verification.value);
    expect(createdHostnames).toEqual([]);
  });

  it('lets a platform administrator approve a hostname without the record', async () => {
    await operatorFetch(env, operatorToken, '/custom-domains/verified-zones', {
      zones: 'corp.example',
    });
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'wiki');

    const preview = await operatorFetch(
      env,
      operatorToken,
      `/projects/${project.id}/custom-domains/approve`,
      { hostname: 'Wiki.Corp.Example', dryRun: true },
    );
    expect(await preview.json()).toMatchObject({
      dryRun: true,
      target: { projectId: project.id, hostname: 'wiki.corp.example' },
    });
    expect((await addDomain(project.id, user.jwt, 'wiki.corp.example')).status).toBe(409);

    const approved = await operatorFetch(
      env,
      operatorToken,
      `/projects/${project.id}/custom-domains/approve`,
      { hostname: 'wiki.corp.example' },
    );
    expect(approved.status).toBe(200);
    expect((await addDomain(project.id, user.jwt, 'wiki.corp.example')).status).toBe(200);
    expect(createdHostnames).toEqual(['wiki.corp.example']);
  });

  it('never re-checks a domain added before its zone was listed', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'wiki');
    await env.db.insert(domains).values({
      id: 'dom_existing',
      project_id: project.id,
      hostname: 'wiki.corp.example',
      cf_hostname_id: 'ch-existing',
    });
    await operatorFetch(env, operatorToken, '/custom-domains/verified-zones', {
      zones: 'corp.example',
    });

    const status = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/domains/dom_existing`, {
        headers: { Authorization: `Bearer ${user.jwt}` },
      }),
      env,
    );
    expect(status.status).toBe(200);
    expect(dnsLookups).toEqual([]);
  });

  it('turns verification off with none', async () => {
    await operatorFetch(env, operatorToken, '/custom-domains/verified-zones', {
      zones: 'corp.example',
    });
    await operatorFetch(env, operatorToken, '/custom-domains/verified-zones', { zones: 'none' });
    const shown = await operatorFetch(env, operatorToken, '/custom-domains/verified-zones');
    expect(await shown.json()).toEqual({ verifiedZones: [] });

    const invalid = await operatorFetch(env, operatorToken, '/custom-domains/verified-zones', {
      zones: 'corp.example, not a zone!',
    });
    expect(invalid.status).toBe(400);
  });
});
