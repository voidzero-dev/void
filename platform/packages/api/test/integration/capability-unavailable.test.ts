import { afterAll, beforeAll, beforeEach, expect, it } from 'vite-plus/test';
import app from '../../src/index.ts';
import {
  clearTables,
  createTestProject,
  createTestUser,
  setupEnv,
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
  await clearTables(env.db);
});

it('names a disabled capability in words, not by its key', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'domains-disabled');

  const response = await app.fetch(
    new Request(`http://localhost/projects/${project.id}/domains`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostname: 'wiki.corp.example' }),
    }),
    {
      ...env,
      PLATFORM_CAPABILITIES: JSON.stringify({
        ai: true,
        customDomains: false,
        email: false,
        githubActions: false,
        githubOAuth: true,
        googleOAuth: false,
        managedBuilds: false,
        sandbox: false,
      }),
    },
  );

  expect(response.status).toBe(501);
  expect(await response.json()).toEqual({
    error: 'capability_unavailable',
    capability: 'customDomains',
    message: 'This Void platform does not enable custom domains.',
  });
});

it('says who can turn a feature on, and how, on an installed platform', async () => {
  const user = await createTestUser(env.db);
  const project = await createTestProject(env.db, user.id, 'domains-installed');

  const response = await app.fetch(
    new Request(`http://localhost/projects/${project.id}/domains`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostname: 'wiki.corp.example' }),
    }),
    {
      ...env,
      PLATFORM_INSTALLATION_ID: 'team-a1b2c3d4',
      PLATFORM_DISPLAY_NAME: 'Example',
      AUTH_REDIRECT_URI: 'https://void.example.com/auth/callback',
      PLATFORM_CAPABILITIES: JSON.stringify({
        ai: true,
        customDomains: false,
        email: false,
        githubActions: false,
        githubOAuth: true,
        googleOAuth: false,
        managedBuilds: false,
        sandbox: false,
      }),
    },
  );

  expect(response.status).toBe(501);
  expect(await response.json()).toMatchObject({
    error: 'capability_unavailable',
    message:
      'Custom domains are off on Example. A platform administrator can turn them on with `void platform feature custom-domains on`.',
  });
});
