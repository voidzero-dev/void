import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vite-plus/test';
import { operatorFetch } from './ai-logging-helpers.ts';
import {
  clearTables,
  createOperatorToken,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;
let token: string;

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(async () => {
  await teardownEnv();
});
beforeEach(async () => {
  await clearTables(env.db);
  const admin = await createTestUser(env.db, 'rate-admin', 'github', undefined, 'free', 'admin');
  token = await createOperatorToken(env.db, admin);
});

function setRate(projectId: string, rate: unknown, dryRun = false) {
  return operatorFetch(env, token, `/projects/${projectId}/browser-rate`, { rate, dryRun });
}

async function shownRate(projectId: string) {
  const shown = await (
    await operatorFetch(env, token, `/projects/${projectId}`)
  ).json<{
    browserRate: unknown;
  }>();
  return shown.browserRate;
}

describe('operator project Browser Run rate', () => {
  test('a project follows its plan until it gets its own rate, and inherit restores the plan', async () => {
    const owner = await createTestUser(env.db, 'rate-owner', 'github', undefined, 'free');
    const project = await createTestProject(env.db, owner.id);
    const key = `browser-rate:${project.id}`;
    expect(await shownRate(project.id)).toEqual({ override: null, plan: 1, effective: 1 });

    const preview = await setRate(project.id, 300, true);
    expect(await preview.json()).toMatchObject({
      dryRun: true,
      action: 'project.browser-rate',
      after: { override: 300, plan: 1, effective: 300 },
    });
    expect(await env.ROUTING.get(key)).toBeNull();

    // The CLI sends its positional argument as text.
    expect((await setRate(project.id, '300')).status).toBe(200);
    expect(await env.ROUTING.get(key)).toBe('300');
    expect(await shownRate(project.id)).toEqual({ override: 300, plan: 1, effective: 300 });

    expect((await setRate(project.id, 0)).status).toBe(200);
    expect(await env.ROUTING.get(key)).toBe('0');

    expect((await setRate(project.id, 'inherit')).status).toBe(200);
    expect(await env.ROUTING.get(key)).toBe('1');
    expect(await shownRate(project.id)).toEqual({ override: null, plan: 1, effective: 1 });
  });

  test('rejects a rate the proxy cannot enforce', async () => {
    const owner = await createTestUser(env.db, 'rate-owner', 'github', undefined, 'pro');
    const project = await createTestProject(env.db, owner.id);

    const response = await setRate(project.id, 30);

    expect(response.status).toBe(400);
    expect(await env.ROUTING.get(`browser-rate:${project.id}`)).toBeNull();
  });
});
