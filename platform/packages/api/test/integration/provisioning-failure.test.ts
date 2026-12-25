import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vite-plus/test';
import app from '../../src/index.ts';
import {
  clearTables,
  createTestProject,
  createTestUser,
  mockCfApi,
  setupEnv,
  skipOrphanSweepDelay,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});

afterAll(async () => {
  await teardownEnv();
});

beforeEach(async () => {
  skipOrphanSweepDelay();
  await clearTables(env.db);
});

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([
  ['Cloudflare refuses another resource', { d1: ['DB'], kv: ['CACHE'] }, 'KV is down'],
  ['Hyperdrive was never set up', { d1: ['DB'], hyperdrive: ['HYPERDRIVE'] }, 'not provisioned'],
])(
  'has stopped creating resources when a deploy fails because %s',
  async (_case, bindings, why) => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'shop');
    const events: Array<string> = [];
    const cloudflare = mockCfApi();
    const respond = cloudflare.getMockImplementation() as typeof fetch;
    cloudflare.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(input instanceof Request ? input.url : String(input));
      if (init?.method === 'POST' && pathname.endsWith('/storage/kv/namespaces')) {
        return Response.json(
          { success: false, errors: [{ code: 1, message: 'KV is down' }] },
          { status: 400 },
        );
      }
      if (init?.method === 'POST' && pathname.endsWith('/d1/database')) {
        await sleep(1500);
        events.push('database created');
      }
      return respond(input, init);
    });

    const response = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/deploy`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          manifest: { assetManifestVersion: 2, version: 3, bindings },
          assetManifest: {},
          workerFiles: { 'index.js': btoa("export default { fetch: () => new Response('ok') }") },
        }),
      }),
      env,
    );
    expect(await response.text()).toContain(why);
    events.push('deploy returned');

    await sleep(1700);
    expect(events).toEqual(['database created', 'deploy returned']);
  },
);
