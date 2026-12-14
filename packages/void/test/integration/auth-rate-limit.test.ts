import { memoryAdapter } from 'better-auth/adapters/memory';
import { Hono } from 'hono';
import { describe, expect, it } from 'vite-plus/test';
import { createVoidAuthRuntime } from '../../src/runtime/auth/better-auth-shared.ts';
import { withRuntimeEnv } from '../../src/runtime/env/runtime.ts';

const env = { BETTER_AUTH_SECRET: 'local-test-secret-with-at-least-32-characters' };
const options = { dialect: 'sqlite' as const, providers: null };

function fixture() {
  const database = memoryAdapter({ user: [], session: [], account: [], verification: [] });
  const runtime = createVoidAuthRuntime('sqlite', async () => {});
  const app = new Hono();
  app.use(async (c, next) => runtime.runVoidAuthMiddleware(c, next, options, database));
  app.on(['GET', 'POST'], '/api/auth/*', (c) =>
    runtime.handleVoidAuthRequest(c, options, database),
  );
  return app;
}

function signIn(clientIp: string): Request {
  return new Request('https://app.test/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': clientIp },
    body: JSON.stringify({ email: 'nobody@example.test', password: 'wrong-password' }),
  });
}

async function statuses(app: Hono, requests: () => Request, count: number) {
  const result: Array<number> = [];
  for (let attempt = 0; attempt < count; attempt += 1) {
    const response = await app.fetch(requests(), env);
    result.push(response.status);
  }
  return result;
}

describe('auth rate limits on Void platform deployments', () => {
  it('limits repeated sign-in attempts from one client IP without request.cf', async () => {
    await withRuntimeEnv({ __PROJECT_ID: 'test-project' }, async () => {
      const app = fixture();
      const results = await statuses(app, () => signIn('203.0.113.10'), 4);
      expect(results).toEqual([401, 401, 401, 429]);

      const other = await app.fetch(signIn('203.0.113.11'), env);
      expect(other.status).toBe(401);
    });
  });
});
