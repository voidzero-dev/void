import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vite-plus/test';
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

// void 1.18.x branches on the sentence an older platform put in `error`. Before disconnecting,
// it reads `connection not found` to say there is nothing to disconnect.
describe('errors for CLIs older than 1.19.0', () => {
  it.each([
    ['void 1.18.0', { 'X-Void-CLI-Version': '1.18.0' }, 'connection not found'],
    ['void 1.18.1', { 'X-Void-CLI-Version': '1.18.1' }, 'connection not found'],
    ['a CLI that reads codes', { 'X-Void-CLI-Version': '1.19.0' }, 'github_connection_not_found'],
    ['an unreadable CLI version', { 'X-Void-CLI-Version': 'next' }, 'github_connection_not_found'],
    ['a caller without a CLI version', {}, 'github_connection_not_found'],
  ])('answers %s in the form it reads', async (_client, headers, error) => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id);
    const response = await app.fetch(
      new Request(`http://localhost/projects/${project.id}/github`, {
        headers: { ...headers, Authorization: `Bearer ${user.jwt}` },
      }),
      env,
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error, message: expect.any(String) });
  });
});
